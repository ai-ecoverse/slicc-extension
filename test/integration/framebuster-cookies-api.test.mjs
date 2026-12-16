import assert from 'node:assert/strict';
import { test } from 'node:test';
import { framebuster } from '../../extension/framebuster.js';
import {
  cookieRules,
  framebusterCookies,
  setCookie,
  suffixes,
} from '../../extension/framebuster-cookies.js';

const secret = 'made-up-value-7f3a';

function event() {
  const listeners = new Set();
  return {
    listeners,
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    fire: (...args) => {
      for (const listener of listeners) listener(...args);
    },
  };
}

const regular = [
  { id: '0', tabIds: [9] },
  { id: '1', tabIds: [12] },
];

function fakeChrome({ jar = [], refuse, broken, stuck, stores = regular } = {}) {
  const rules = new Map();
  const stored = [];
  const api = {
    runtime: { id: 'ext' },
    tabs: { TAB_ID_NONE: -1 },
    webRequest: { onHeadersReceived: event() },
    webNavigation: { onBeforeNavigate: event() },
    cookies: {
      onChanged: event(),
      async getAllCookieStores() {
        return stores;
      },
      async getAll({ url, domain, storeId }) {
        assert.equal(typeof storeId, 'string', 'every read names the store');
        const own = jar.filter((c) => (c.storeId ?? '0') === storeId);
        if (domain) return own.filter((c) => c.domain.replace(/^\./, '').endsWith(domain));
        const { hostname, pathname } = new URL(url);
        return own
          .filter(
            (c) =>
              (c.domain === hostname || hostname.endsWith(c.domain)) && pathname.startsWith(c.path)
          )
          .sort((a, b) => b.path.length - a.path.length);
      },
      async set(details) {
        assert.equal(typeof details.storeId, 'string', 'every write names the store');
        stored.push(details);
        return details;
      },
    },
    declarativeNetRequest: {
      async updateSessionRules({ addRules = [], removeRuleIds = [] }) {
        if (broken) throw new Error('quota');
        if (stuck && removeRuleIds.length && !addRules.length) throw new Error('stuck');
        if (refuse && addRules.some((rule) => rule.action.requestHeaders))
          throw new Error(`refused ${JSON.stringify(addRules)}`);
        for (const id of removeRuleIds) rules.delete(id);
        for (const rule of addRules) rules.set(rule.id, rule);
      },
    },
  };
  return { api, rules, stored };
}

function port(sender) {
  const posted = [];
  const messages = event();
  const gone = event();
  return {
    posted,
    port: {
      name: 'slicc-framebuster',
      sender,
      postMessage: (message) => posted.push(message),
      disconnect: () => gone.fire(),
      onMessage: messages,
      onDisconnect: gone,
    },
    send: (message) => messages.fire(message),
  };
}

const seven = {
  id: 'ext',
  url: 'https://www.sliccy.ai/7/',
  origin: 'https://www.sliccy.ai',
  tab: { id: 9 },
};

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

const cookieRule = (rule) => rule.action.requestHeaders?.[0].header === 'cookie';

function opened(options = {}) {
  const fake = fakeChrome(options);
  let id = 1;
  const connect = framebuster(fake.api, {
    ready: Promise.resolve(),
    next: () => id++,
    cookies: framebusterCookies(fake.api),
  });
  const link = port(options.sender ?? seven);
  assert.equal(connect(link.port), true);
  return { ...fake, link };
}

test('the Cookie header holds the cookies Chrome sends to that URL, longest path first, and no value reaches a port message', async () => {
  const jar = [
    { domain: 'www.example.com', path: '/', name: 'lax', value: secret },
    { domain: 'www.example.com', path: '/deep', name: 'deep', value: `${secret}-d` },
    { domain: '.example.com', path: '/', name: 'wide', value: `${secret}-w` },
  ];
  const { rules, link } = opened({ jar });
  link.send({ open: { url: 'https://www.example.com/start' } });
  await settle();
  const cookies = [...rules.values()].filter(cookieRule);
  assert.equal(cookies.length, 4, 'a navigation rule and a request rule for each cookie path');
  const header = (rule) => rule.action.requestHeaders[0].value;
  assert.ok(cookies.some((rule) => header(rule).startsWith(`deep=${secret}-d; `)));
  for (const rule of cookies) {
    assert.deepEqual(rule.condition.tabIds, [9]);
    assert.deepEqual(rule.condition.excludedRequestDomains, ['sliccy.ai']);
    assert.match(rule.condition.regexFilter, /^\^https:\/\/www\\\.example\\\.com\(/);
  }
  const navigation = cookies.filter((rule) => rule.condition.resourceTypes?.[0] === 'sub_frame');
  assert.equal(navigation.length, 2);
  for (const rule of navigation) {
    assert.deepEqual(rule.condition.initiatorDomains, ['www.sliccy.ai']);
    assert.match(rule.condition.regexFilter, /slicc-framebuster=[0-9a-f-]{36}$/);
  }
  assert.ok(link.posted.some((message) => message.src));
  assert.equal(JSON.stringify(link.posted).includes(secret), false);
  link.send({ close: true });
  await settle();
  assert.equal([...rules.values()].filter(cookieRule).length, 0, 'close removes them');
  assert.equal(JSON.stringify(link.posted).includes(secret), false);
});

test('a refused cookie rule leaves the frame open, without its value in any message', async () => {
  const jar = [{ domain: 'www.example.com', path: '/', name: 'lax', value: secret }];
  const { link } = opened({ jar, refuse: true });
  link.send({ open: { url: 'https://www.example.com/' } });
  await settle();
  assert.ok(link.posted.some((message) => message.src));
  assert.equal(
    link.posted.some((message) => message.error),
    false
  );
  assert.equal(JSON.stringify(link.posted).includes(secret), false);
});

test('scope panel gets the navigation rule only', () => {
  const origin = new URL('https://www.example.com/');
  const jar = [{ path: '/', value: 'a=b' }];
  let id = 1;
  const base = { token: 't', key: 'slicc-framebuster', initiator: 'www.sliccy.ai', origin };
  const panel = cookieRules(() => id++, { ...base, tabId: -1, panel: true }, jar);
  assert.equal(panel.length, 1);
  assert.deepEqual(panel[0].condition.resourceTypes, ['sub_frame']);
  assert.equal(cookieRules(() => id++, { ...base, tabId: 3, panel: false }, jar).length, 2);
});

test('Set-Cookie lines are read the way Chrome reads them', () => {
  const url = 'https://www.example.com/a/b/page?q=1';
  assert.deepEqual(setCookie(url, 'n=v; Secure; SameSite=Lax; HttpOnly'), {
    url: 'https://www.example.com/a/b/page',
    name: 'n',
    value: 'v',
    path: '/a/b',
    secure: true,
    sameSite: 'lax',
    httpOnly: true,
  });
  assert.equal(setCookie(url, 'n=v; Path=/; Domain=.example.com').domain, 'example.com');
  assert.equal(setCookie(url, 'n=v; Path=/x').path, '/x');
  assert.equal(setCookie(url, 'n=v; SameSite=bogus').sameSite, 'unspecified');
  assert.equal(setCookie(url, 'n=v; SameSite=None').sameSite, 'no_restriction');
  assert.equal(setCookie(url, 'n=v; Max-Age=0').expirationDate, 1);
  assert.equal(
    setCookie(url, 'n=v; Expires=Wed, 21 Oct 2015 07:28:00 GMT').expirationDate,
    1445412480
  );
  assert.equal(setCookie(url, 'n=v; Expires=soon').expirationDate, undefined);
  assert.ok(setCookie(url, 'n=v; Max-Age=60').expirationDate > Date.now() / 1000);
  assert.equal(setCookie(url, 'n=v; Partitioned; Secure'), undefined);
  assert.equal(setCookie(url, ''), undefined);
  assert.equal(setCookie(url, 'bare').name, '');
});

test('a Set-Cookie is stored only from the marked frame on its own host', async () => {
  const { api, stored, link } = opened();
  link.send({ open: { url: 'https://www.example.com/' } });
  await settle();
  const src = link.posted.find((message) => message.src).src;
  const headers = [{ name: 'Set-Cookie', value: `n=${secret}; Secure; SameSite=Lax` }];
  const fire = (details) =>
    api.webRequest.onHeadersReceived.fire({ tabId: 9, responseHeaders: headers, ...details });
  fire({ url: 'https://www.example.com/', type: 'sub_frame', frameId: 4 });
  fire({ url: src, type: 'sub_frame', frameId: 5 });
  fire({ url: 'https://www.example.com/api', type: 'xmlhttprequest', frameId: 5 });
  fire({ url: 'https://www.example.com/api', type: 'xmlhttprequest', frameId: 4 });
  fire({ url: 'https://example.org/', type: 'xmlhttprequest', frameId: 5 });
  fire({ url: 'https://www.example.com/', type: 'sub_frame', frameId: 5, tabId: 8 });
  await settle();
  assert.equal(stored.length, 2);
  assert.ok(stored.every((details) => details.url.startsWith('https://www.example.com/')));
  link.send({ close: true });
  await settle();
  fire({ url: 'https://www.example.com/api', type: 'xmlhttprequest', frameId: 5 });
  await settle();
  assert.equal(stored.length, 2, 'nothing is stored after close');
  assert.equal(JSON.stringify(link.posted).includes(secret), false);
});

test('cookie paths are collected from the host and its parent domains', () => {
  assert.deepEqual(suffixes('www.example.com'), ['www.example.com', 'example.com']);
  assert.deepEqual(suffixes('localhost'), ['localhost']);
  assert.deepEqual(suffixes('127.0.0.1'), ['127.0.0.1']);
});

test("a changed cookie of the host in the caller tab's store rebuilds the rules; a partitioned one or one in another store does not", async () => {
  const jar = [{ domain: 'www.example.com', path: '/', name: 'a', value: 'one' }];
  const { api, rules, link } = opened({ jar });
  link.send({ open: { url: 'https://www.example.com/' } });
  await settle();
  const values = () =>
    [...rules.values()].filter(cookieRule).map((rule) => rule.action.requestHeaders[0].value);
  assert.deepEqual(values(), ['a=one', 'a=one']);
  jar[0].value = 'two';
  api.cookies.onChanged.fire({ cookie: { domain: 'example.org', storeId: '0' } });
  api.cookies.onChanged.fire({
    cookie: { domain: '.example.com', storeId: '0', partitionKey: {} },
  });
  api.cookies.onChanged.fire({ cookie: { domain: '.example.com', storeId: '1' } });
  await settle();
  assert.deepEqual(values(), ['a=one', 'a=one']);
  api.cookies.onChanged.fire({ cookie: { domain: '.example.com', storeId: '0' } });
  api.cookies.onChanged.fire({ cookie: { domain: 'www.example.com', storeId: '0' } });
  await settle();
  assert.deepEqual(values(), ['a=two', 'a=two']);
});

test('the marked frame is found by its navigation too', async () => {
  const { api, stored, link } = opened();
  link.send({ open: { url: 'https://www.example.com/' } });
  await settle();
  const src = link.posted.find((message) => message.src).src;
  api.webNavigation.onBeforeNavigate.fire({ tabId: 9, frameId: 0, url: src });
  api.webNavigation.onBeforeNavigate.fire({ tabId: 8, frameId: 6, url: src });
  api.webNavigation.onBeforeNavigate.fire({ tabId: 9, frameId: 6, url: src });
  api.webNavigation.onBeforeNavigate.fire({ tabId: 9, frameId: 7, url: src });
  api.webRequest.onHeadersReceived.fire({
    tabId: 9,
    frameId: 6,
    type: 'xmlhttprequest',
    url: 'https://www.example.com/api',
    responseHeaders: [
      { name: 'set-cookie', value: 'a=b\nc=d' },
      { name: 'x', value: 'y' },
    ],
  });
  await settle();
  assert.deepEqual(
    stored.map(({ name }) => name),
    ['a', 'c']
  );
});

test('a rule that cannot be removed or added still closes, without a cookie value in the error', async () => {
  const jar = [{ domain: 'www.example.com', path: '/', name: 'lax', value: secret }];
  const stuck = opened({ jar, stuck: true });
  stuck.link.send({ open: { url: 'https://www.example.com/' } });
  await settle();
  stuck.link.send({ close: true });
  await settle();
  assert.ok(stuck.link.posted.some((message) => message.closed));
  const broken = opened({ jar, broken: true });
  broken.link.send({ open: { url: 'https://www.example.com/' } });
  await settle();
  assert.deepEqual(broken.link.posted, [{ error: 'quota' }]);
});

test("an Incognito caller reads and writes its own tab's cookie store only", async () => {
  const jar = [
    { domain: 'www.example.com', path: '/', name: 'regular', value: secret },
    { domain: 'www.example.com', path: '/', name: 'private', value: 'p', storeId: '1' },
  ];
  const sender = { ...seven, tab: { id: 12, incognito: true } };
  const { api, rules, stored, link } = opened({ jar, sender });
  link.send({ open: { url: 'https://www.example.com/' } });
  await settle();
  const values = [...rules.values()]
    .filter(cookieRule)
    .map((r) => r.action.requestHeaders[0].value);
  assert.deepEqual(values, ['private=p', 'private=p']);
  const src = link.posted.find((message) => message.src).src;
  api.webRequest.onHeadersReceived.fire({
    tabId: 12,
    frameId: 3,
    type: 'sub_frame',
    url: src,
    responseHeaders: [{ name: 'set-cookie', value: 'n=v; Secure' }],
  });
  await settle();
  assert.deepEqual(
    stored.map(({ name, storeId }) => [name, storeId]),
    [['n', '1']]
  );
});

test('scope panel reads the store of the tab that opened it', async () => {
  const jar = [
    { domain: 'www.example.com', path: '/', name: 'regular', value: 'r' },
    { domain: 'www.example.com', path: '/', name: 'private', value: 'p', storeId: '1' },
  ];
  const sender = { ...seven, tab: { id: 12, incognito: true } };
  const { rules, link } = opened({ jar, sender });
  link.send({ open: { url: 'https://www.example.com/', scope: 'panel' } });
  await settle();
  const cookies = [...rules.values()].filter(cookieRule);
  assert.deepEqual(
    cookies.map((r) => [r.condition.tabIds, r.action.requestHeaders[0].value]),
    [[[-1], 'private=p']]
  );
});

test('a caller whose cookie store is unknown gets no cookies and stores none', async () => {
  const jar = [{ domain: 'www.example.com', path: '/', name: 'regular', value: secret }];
  for (const stores of [[{ id: '0', tabIds: [9] }], [{ id: '0' }]]) {
    const sender = { ...seven, tab: { id: 12, incognito: true } };
    const { api, rules, stored, link } = opened({ jar, sender, stores });
    link.send({ open: { url: 'https://www.example.com/' } });
    await settle();
    assert.ok(
      link.posted.some((message) => message.src),
      'the frame still opens'
    );
    assert.equal([...rules.values()].filter(cookieRule).length, 0);
    const src = link.posted.find((message) => message.src).src;
    api.webRequest.onHeadersReceived.fire({
      tabId: 12,
      frameId: 3,
      type: 'sub_frame',
      url: src,
      responseHeaders: [{ name: 'set-cookie', value: 'n=v' }],
    });
    api.cookies.onChanged.fire({ cookie: { domain: 'www.example.com', storeId: '0' } });
    await settle();
    assert.deepEqual(stored, []);
    assert.equal([...rules.values()].filter(cookieRule).length, 0);
  }
  const { rules, link } = opened({ jar, sender: { ...seven, tab: undefined } });
  link.send({ open: { url: 'https://www.example.com/', scope: 'panel' } });
  await settle();
  assert.equal([...rules.values()].filter(cookieRule).length, 0);
});

test('a frame closed while its store is looked up adds no rule', async () => {
  const jar = [{ domain: 'www.example.com', path: '/', name: 'regular', value: secret }];
  const fake = fakeChrome({ jar });
  let answer;
  fake.api.cookies.getAllCookieStores = () =>
    new Promise((resolve) => {
      answer = resolve;
    });
  const jarOf = framebusterCookies(fake.api);
  const held = jarOf.open({
    token: 't',
    key: 'slicc-framebuster',
    initiator: 'www.sliccy.ai',
    tabId: 9,
    caller: 9,
    origin: new URL('https://www.example.com/'),
    panel: false,
    next: (() => {
      let id = 1;
      return () => id++;
    })(),
  });
  await held.release();
  answer(regular);
  await held.ready;
  await settle();
  assert.equal(fake.rules.size, 0);
});

test('a store lookup that fails gets no cookies', async () => {
  const jar = [{ domain: 'www.example.com', path: '/', name: 'regular', value: secret }];
  const fake = fakeChrome({ jar });
  fake.api.cookies.getAllCookieStores = () => Promise.reject(new Error('gone'));
  const held = framebusterCookies(fake.api).open({
    token: 't',
    key: 'slicc-framebuster',
    initiator: 'www.sliccy.ai',
    tabId: 9,
    caller: 9,
    origin: new URL('https://www.example.com/'),
    panel: false,
    next: () => 1,
  });
  await held.ready;
  assert.equal(fake.rules.size, 0);
});

test('an ordinary sliccy.ai frame gets no cookie rule and none of its Set-Cookie lines are stored', async () => {
  const jar = [
    { domain: 'get.sliccy.ai', path: '/', name: 'own', value: secret },
    { domain: '.sliccy.ai', path: '/', name: 'zone', value: `${secret}-z` },
    { domain: 'sliccy.ai', path: '/', name: 'apex', value: `${secret}-a` },
  ];
  for (const url of ['https://get.sliccy.ai/start', 'https://sliccy.ai/']) {
    const { api, rules, stored, link } = opened({ jar });
    link.send({ open: { url } });
    await settle();
    const src = link.posted.find((message) => message.src)?.src;
    assert.ok(src, url);
    assert.equal([...rules.values()].filter(cookieRule).length, 0, url);
    api.webNavigation.onBeforeNavigate.fire({ tabId: 9, frameId: 4, url: src });
    api.webRequest.onHeadersReceived.fire({
      tabId: 9,
      frameId: 4,
      type: 'sub_frame',
      url: src,
      responseHeaders: [{ name: 'set-cookie', value: 'n=v; Domain=sliccy.ai\nm=w' }],
    });
    api.cookies.onChanged.fire({ cookie: { domain: '.sliccy.ai', storeId: '0' } });
    await settle();
    assert.deepEqual(stored, [], url);
    assert.equal([...rules.values()].filter(cookieRule).length, 0, url);
    assert.equal(JSON.stringify(link.posted).includes(secret), false);
  }
});
