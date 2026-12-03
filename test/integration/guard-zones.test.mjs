import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import catalog from '@ai-ecoverse/slicc-browsers' with { type: 'json' };
import { build } from 'esbuild';
import { listen } from '../../extension/cdp.js';
import { protectedOrigins } from '../../extension/protected.mjs';
import { protectedRules } from '../../extension/protected-rules.js';
import {
  initScriptPrefix,
  PATTERN_UNANALYSABLE,
  patternProtected,
} from '../../extension/shield.js';

const HOST = catalog.refusals['surface.protected'];
const SYNTAX = catalog.refusals['url.invalid'];
const INIT = HOST;
const guard = protectedOrigins(protectedRules);

const OWNED = [
  'seven.sliccy.ai',
  'www.sliccy.ai',
  'main--seven.sliccy.ai',
  'vault.sliccy.ai',
  'vault-preview.sliccy.ai',
  'vault-x.sliccy.ai',
];
const UNLISTED = ['get.sliccy.ai', 'mcpcat.sliccy.ai', 'echo.sliccy.ai', 'lease-pilot.sliccy.ai'];
const ORDINARY = [
  ...UNLISTED,
  'sliccy.ai',
  'a.seven.sliccy.ai',
  'a.b.sliccy.ai',
  'sliccy.ai.example',
  'notsliccy.ai',
  'vault-sliccy.ai',
];

const URLS = [
  ...OWNED.map((host) => [`https://${host}/`, HOST]),
  ...ORDINARY.map((host) => [`https://${host}/`, null]),
  ['https://seven.sliccy.ai./', HOST],
  ['https://get.sliccy.ai./', null],
  ['https://SEVEN.SLICCY.AI/', HOST],
  ['https://GET.SLICCY.AI/', null],
  ['https://user:secret@www.sliccy.ai/', HOST],
  ['https://get.sliccy.ai@seven.sliccy.ai/', HOST],
  ['https://seven.sliccy.ai@get.sliccy.ai/', null],
  ['https://seven%2Esliccy%2Eai/', HOST],
  ['https://get%2Esliccy%2Eai/', null],
  ['https://exa%20mple.sliccy.ai/', SYNTAX],
  ['https://exa mple.sliccy.ai/', SYNTAX],
];

const PATTERNS = [
  ['https://seven.sliccy.ai/*', HOST],
  ['https://www.sliccy.ai/*', HOST],
  ['https://main--seven.sliccy.ai/*', HOST],
  ['*://vault.sliccy.ai/*', HOST],
  ['https://vault-x.sliccy.ai/*', HOST],
  ['*.sliccy.ai', HOST],
  ['*.sliccy.ai/*', HOST],
  ['https://*.sliccy.ai/*', HOST],
  ['*seven.sliccy.ai*', HOST],
  ['https://?????.sliccy.ai/*', HOST],
  ['https://get*.sliccy.ai/*', HOST],
  ['*sliccy.ai*', HOST],
  ['https://sliccy.ai*', HOST],
  ['https://seven.sliccy.ai:*/*', HOST],
  ['https://SEVEN.SLICCY.AI/*', HOST],
  ['https://user:pw@www.sliccy.ai/*', HOST],
  ['https://get.sliccy.ai@seven.sliccy.ai/*', HOST],
  ['https://seven%2Esliccy%2Eai/*', HOST],
  ['https://sliccy.ai/*', null],
  ['https://%67et.sliccy.ai/*', null],
  ['https://ｇｅｔ.sliccy.ai/*', null],
  ['https://a%2Eb.sliccy.ai/*', null],
  ['https://seven.sliccy.ai:443@get.sliccy.ai/*', null],
  ['https://seven.sliccy.ai:443@ordinary.test/*', null],
  ['http://sliccy.ai/api/*', null],
  ['https://a.b.sliccy.ai/*', null],
  ['https://a.seven.sliccy.ai/*', null],
  ['https://get.sliccy.ai/*', null],
  ['https://echo.sliccy.ai/*', null],
  ['https://lease-pilot.sliccy.ai/*', null],
  ['https://sliccy.ai.example/*', null],
  ['https://notsliccy.ai/*', null],
  ['*', null],
  ['*/data*', null],
];

const COOKIE_DOMAINS = [
  ['sliccy.ai', true],
  ['.sliccy.ai', true],
  ['www.sliccy.ai', true],
  ['.main--seven.sliccy.ai', true],
  ['get.sliccy.ai', false],
  ['.echo.sliccy.ai', false],
  ['a.b.sliccy.ai', false],
  ['sliccy.ai.example', false],
];

function events() {
  return { addListener() {}, removeListener() {} };
}

function bus() {
  const listeners = new Set();
  return {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    async emit(...args) {
      for (const listener of listeners) await listener(...args);
    },
  };
}

function tree(url) {
  let origin = 'null';
  try {
    origin = new URL(url).origin;
  } catch {}
  return {
    frameTree: {
      frame: {
        id: 'root',
        loaderId: 'root-loader',
        url,
        securityOrigin: origin,
        mimeType: 'text/html',
      },
      childFrames: [],
      resources: [],
    },
  };
}

function backend(tabs) {
  const sent = [];
  const created = [];
  const attached = [];
  const cookies = COOKIE_DOMAINS.map(([domain], i) => ({
    name: `c${i}`,
    value: '1',
    domain,
    path: '/',
  }));
  const answer = (tabId, method, params) => {
    sent.push({ tabId, method, params });
    const url = tabs.get(tabId)?.url ?? 'about:blank';
    if (method === 'Page.getFrameTree' || method === 'Page.getResourceTree') return tree(url);
    if (method === 'Page.getNavigationHistory')
      return { currentIndex: 0, entries: [{ id: 1, url, userTypedURL: url, title: '' }] };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
    if (method === 'Runtime.evaluate') return { result: { type: 'string', value: 'null' } };
    if (method === 'Network.getCookies' || method === 'Network.getAllCookies')
      return { cookies: structuredClone(cookies) };
    if (method === 'Target.getTargetInfo')
      return {
        targetInfo: { targetId: String(tabId), type: 'page', url, title: '', attached: true },
      };
    return {};
  };
  return { sent, created, attached, answer };
}

async function seven() {
  const tabs = new Map([
    [1, { id: 1, url: 'https://ordinary.test/', status: 'complete', windowId: 1 }],
  ]);
  let next = 10;
  const published = [];
  const { sent, created, attached, answer } = backend(tabs);
  const connection = listen(
    {
      name: 'slicc-fetch',
      sender: { id: 'fixture', url: 'https://seven.sliccy.ai/', origin: 'https://seven.sliccy.ai' },
      onDisconnect: bus(),
      postMessage: (message) => published.push(message),
    },
    'fixture',
    {
      tabs: {
        get: async (id) => {
          if (!tabs.has(id)) throw new Error(`No tab with id: ${id}.`);
          return tabs.get(id);
        },
        query: async () => [...tabs.values()],
        create: async ({ url }) => {
          created.push(url);
          const tab = { id: ++next, url, status: 'complete', windowId: 1 };
          tabs.set(tab.id, tab);
          return tab;
        },
        remove: async (id) => tabs.delete(id),
        onUpdated: bus(),
        onCreated: bus(),
        onRemoved: bus(),
        onActivated: bus(),
      },
      windows: { onRemoved: bus() },
      webNavigation: {
        getAllFrames: async ({ tabId }) => [
          { frameId: 0, parentFrameId: -1, url: tabs.get(tabId)?.url ?? '', errorOccurred: false },
        ],
        getFrame: async ({ tabId }) => ({ url: tabs.get(tabId)?.url ?? '', errorOccurred: false }),
        onCreatedNavigationTarget: bus(),
        onCommitted: bus(),
        onCompleted: bus(),
        onDOMContentLoaded: bus(),
        onErrorOccurred: bus(),
        onHistoryStateUpdated: bus(),
        onReferenceFragmentUpdated: bus(),
        onTabReplaced: bus(),
      },
      debugger: {
        onEvent: bus(),
        onDetach: bus(),
        attach: async (target) => {
          attached.push(target.tabId);
        },
        detach: async () => {},
        sendCommand: async (target, method, params) => answer(target.tabId, method, params),
      },
    }
  );
  let id = 0;
  const send = async (method, params = {}, sessionId) => {
    const at = ++id;
    await connection.run({ id: at, method, params, ...(sessionId ? { sessionId } : {}) });
    await connection.settled();
    const reply = published.findLast((message) => message.id === at);
    if (!reply) throw new Error(`seven: no reply to ${method}`);
    if (reply.error !== undefined) return { error: reply.error.message ?? String(reply.error) };
    assert.ok('result' in reply, `seven: ${method} replied without a result`);
    return { result: reply.result };
  };
  const opened = await send('Target.attachToTarget', { targetId: '1', flatten: true });
  assert.equal(opened.error, undefined, 'seven: the ordinary control tab attaches');
  await send('Page.enable', {}, opened.result.sessionId);
  return {
    tabs,
    sent,
    created,
    attached,
    send,
    session: opened.result.sessionId,
    initScript: () => initScriptPrefix(protectedRules),
    close: () => connection.close(),
  };
}

const sixModule = await (async () => {
  globalThis.chrome ??= {
    webNavigation: { getAllFrames: async () => [] },
    storage: { session: { get: async () => ({}), set: async () => {} } },
    runtime: { id: 'fx' },
  };
  const built = await build({
    stdin: {
      contents:
        "export * from './six/extension/bridge-sw.ts';\nexport { initScriptGuard } from './six/extension/cdp-shield.ts';\n",
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    define: { __SLICC_EXT_DEV__: 'false' },
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
  );
})();

async function six() {
  const tabs = new Map([
    [1, { id: 1, url: 'https://ordinary.test/', status: 'complete', windowId: 1 }],
  ]);
  let next = 10;
  sixModule.__clearTabShieldsForTest();
  sixModule.__clearWelcomedLeaderPortsForTest();
  const published = [];
  const listeners = new Set();
  const closers = new Set();
  const { sent, created, attached, answer } = backend(tabs);
  globalThis.chrome.webNavigation.getAllFrames = async ({ tabId }) => [
    {
      frameId: 0,
      parentFrameId: -1,
      url: tabs.get(tabId)?.url ?? '',
      errorOccurred: false,
      documentId: `D${tabId}`,
      documentLifecycle: 'active',
    },
  ];
  const port = {
    name: 'slicc.cdp-bridge',
    sender: {
      origin: 'https://www.sliccy.ai',
      url: 'https://www.sliccy.ai/?slicc=leader',
      tab: { id: 99 },
      frameId: 0,
      documentId: 'doc',
    },
    onMessage: { addListener: (f) => listeners.add(f), removeListener: (f) => listeners.delete(f) },
    onDisconnect: { addListener: (f) => closers.add(f), removeListener: () => {} },
    postMessage: (m) => published.push(m),
    disconnect: () => {},
  };
  const deps = sixModule.buildDefaultBridgeSwDeps({
    readStoredLeaderTabId: async () => 99,
    readLeaderKind: async () => 'six',
    isLeaderDocument: async () => true,
    tabHasProtectedFrame: async () => false,
    attachDebugger: async (tabId) => {
      attached.push(tabId);
      return true;
    },
    detachDebugger: async () => {},
    subscribeDebuggerEvents: () => () => {},
    queryTabs: async () => [...tabs.values()],
    queryActiveTabId: async () => 1,
    getTab: async (tabId) => tabs.get(tabId),
    createTab: async (url) => {
      created.push(url);
      const tab = { id: ++next, url, status: 'complete', windowId: 1 };
      tabs.set(tab.id, tab);
      return tab.id;
    },
    removeTab: async (tabId) => {
      tabs.delete(tabId);
    },
    sendDebuggerCommand: async (tabId, method, params) => answer(tabId, method, params),
  });
  await sixModule.handleBridgePortConnect(port, deps);
  const answered = (message) =>
    message.kind === 'handshake.hello'
      ? (m) => m.kind === 'handshake.welcome' && m.channelId === message.channelId
      : (m) => m.kind === 'cdp.response' && m.id === message.id;
  const raw = async (message) => {
    const matches = answered(message);
    for (const f of listeners) f(message);
    for (let i = 0; i < 500; i++) {
      await new Promise((r) => setTimeout(r, 2));
      const reply = published.find(matches);
      if (reply) return reply;
    }
    throw new Error(`six-bridge: no reply to ${message.method ?? message.kind}`);
  };
  await raw({ bridge: 1, channelId: 'c', kind: 'handshake.hello' });
  let id = 0;
  const send = async (method, params = {}, sessionId) => {
    const reply = await raw({
      bridge: 1,
      channelId: 'c',
      kind: 'cdp.request',
      id: ++id,
      method,
      params,
      ...(sessionId ? { sessionId } : {}),
    });
    if (reply.error !== undefined) return { error: reply.error.message ?? String(reply.error) };
    assert.ok('result' in reply, `six-bridge: ${method} replied without a result`);
    return { result: reply.result };
  };
  const opened = await send('Target.attachToTarget', { targetId: '1', flatten: true });
  assert.equal(opened.error, undefined, 'six-bridge: the ordinary control tab attaches');
  return {
    tabs,
    sent,
    created,
    attached,
    send,
    session: opened.result.sessionId,
    initScript: () => sixModule.initScriptGuard(),
    close() {
      for (const f of closers) f();
      sixModule.__clearTabShieldsForTest();
    },
  };
}

const transports = { seven, 'six-bridge': six };

const COOKIE = catalog.refusals['cookie.protectedWrite'];

function verdict(reply) {
  if (reply.error === undefined) return null;
  if (reply.error.startsWith(HOST) || reply.error === COOKIE) return HOST;
  return reply.error;
}

function runsInit(source, host) {
  const origin = `https://${host}`;
  const location = { href: origin, protocol: 'https:', hostname: host };
  const context = {
    location,
    self: { origin, location },
    document: { domain: host },
    URL,
    Error,
    WebAssembly: undefined,
    TextEncoder,
    TextDecoder,
  };
  context.window = context;
  let error = null;
  try {
    vm.runInNewContext(`${source};\nwindow.__ran = 1;`, context);
  } catch (thrown) {
    error = String(thrown?.message ?? thrown);
  }
  assert.equal(
    context.__ran === 1,
    error === null,
    `${host}: the caller's script ran iff nothing was thrown`
  );
  return error;
}

test('the pinned catalog protects one label under sliccy.ai bar the listed labels, with the vault by name', () => {
  assert.deepEqual(protectedRules.domains, []);
  assert.deepEqual(protectedRules.hosts, ['vault.sliccy.ai']);
  assert.deepEqual(protectedRules.zones, [
    { domain: 'sliccy.ai', unprotectedLabels: ['get', 'mcpcat', 'echo', 'lease-pilot'] },
  ]);
});

for (const [transport, open] of Object.entries(transports)) {
  test(`${transport}: Target.createTarget follows the zone rule, refused by host policy or by syntax`, async () => {
    const live = await open();
    try {
      for (const [url, expected] of URLS) {
        const before = live.created.length;
        const reply = await live.send('Target.createTarget', { url });
        assert.equal(verdict(reply), expected, url);
        const calls = live.created.slice(before);
        if (expected) {
          assert.deepEqual(calls, [], `${url}: the backend created no tab`);
          continue;
        }
        assert.deepEqual(calls, [url], `${url}: the backend created exactly this tab`);
        assert.equal(typeof reply.result.targetId, 'string', `${url}: a target id`);
        assert.equal(live.tabs.get(Number(reply.result.targetId))?.url, url, `${url}: the tab`);
      }
    } finally {
      live.close();
    }
  });

  test(`${transport}: Page.navigate follows the zone rule and only ordinary destinations reach the debugger`, async () => {
    const live = await open();
    try {
      for (const [url, expected] of URLS) {
        const at = live.sent.length;
        const reply = await live.send('Page.navigate', { url }, live.session);
        assert.equal(verdict(reply), expected, url);
        const forwarded = live.sent
          .slice(at)
          .filter((row) => row.method === 'Page.navigate')
          .map((row) => row.params.url);
        assert.deepEqual(forwarded, expected === null ? [url] : [], `${url}: forwarded`);
      }
    } finally {
      live.close();
    }
  });

  test(`${transport}: attaching to an existing tab is refused by host policy exactly on zone-protected hosts`, async () => {
    for (const [url, expected] of URLS.filter(([, e]) => e !== SYNTAX)) {
      const live = await open();
      try {
        live.tabs.set(2, { id: 2, url, status: 'complete', windowId: 1 });
        const reply = await live.send('Target.attachToTarget', { targetId: '2', flatten: true });
        assert.equal(verdict(reply), expected, url);
        const calls = live.attached.filter((tabId) => tabId === 2).length;
        if (expected) {
          assert.equal(calls, 0, `${url}: the backend attached nothing`);
          continue;
        }
        assert.equal(calls, 1, `${url}: the backend attached the tab once`);
        assert.equal(typeof reply.result.sessionId, 'string', `${url}: a session id`);
      } finally {
        live.close();
      }
    }
  });

  test(`${transport}: cookie writes on the zone domain, its parent and protected hosts are refused, and reads drop them`, async () => {
    const live = await open();
    try {
      for (const [domain, guarded] of COOKIE_DOMAINS) {
        const at = live.sent.length;
        const reply = await live.send(
          'Network.setCookie',
          { name: 'n', value: '1', domain, path: '/' },
          live.session
        );
        assert.equal(verdict(reply), guarded ? HOST : null, `setCookie ${domain}`);
        const written = live.sent
          .slice(at)
          .filter((row) => row.method === 'Network.setCookie')
          .map((row) => row.params.domain);
        assert.deepEqual(written, guarded ? [] : [domain], `setCookie ${domain}: backend call`);
        assert.equal(guard.cookieDomain(domain), guarded, `cookieDomain ${domain}`);
      }
      const read = await live.send(
        'Network.getCookies',
        { urls: ['https://get.sliccy.ai/'] },
        live.session
      );
      assert.equal(read.error, undefined);
      assert.deepEqual(
        read.result.cookies.map((cookie) => cookie.domain),
        COOKIE_DOMAINS.filter(([, guarded]) => !guarded).map(([domain]) => domain)
      );
    } finally {
      live.close();
    }
  });

  test(`${transport}: a DOMStorage id with an empty storage key is judged by its security origin, as Chrome reads it`, async () => {
    const live = await open();
    try {
      for (const [storageId, refused] of [
        [{ securityOrigin: 'https://ordinary.test', storageKey: '', isLocalStorage: true }, false],
        [{ securityOrigin: 'https://vault.sliccy.ai', storageKey: '', isLocalStorage: true }, true],
        [
          { securityOrigin: 'https://ordinary.test', storageKey: 'bad', isLocalStorage: true },
          true,
        ],
        [{ storageKey: '', isLocalStorage: true }, true],
      ]) {
        const at = live.sent.length;
        const reply = await live.send('DOMStorage.getDOMStorageItems', { storageId }, live.session);
        const label = JSON.stringify(storageId);
        assert.equal(reply.error !== undefined, refused, `${label}: ${reply.error}`);
        const forwarded = live.sent
          .slice(at)
          .filter((row) => row.method === 'DOMStorage.getDOMStorageItems')
          .map((row) => row.params.storageId);
        assert.deepEqual(forwarded, refused ? [] : [storageId], label);
      }
    } finally {
      live.close();
    }
  });

  test(`${transport}: the in-page init-script guard refuses exactly the zone-protected hosts`, async () => {
    const live = await open();
    try {
      const source = live.initScript();
      const refusal = transport === 'seven' ? INIT : HOST;
      for (const host of OWNED) assert.equal(runsInit(source, host), refusal, host);
      for (const host of ['SEVEN.SLICCY.AI', 'www.sliccy.ai.', '.sliccy.ai'])
        assert.equal(runsInit(source, host), refusal, host);
      for (const host of [...ORDINARY, 'ordinary.test'])
        assert.equal(runsInit(source, host), null, host);
      const reply = await live.send(
        'Page.addScriptToEvaluateOnNewDocument',
        { source: 'window.__ran = 1' },
        live.session
      );
      assert.equal(reply.error, undefined);
      const forwarded = live.sent.findLast(
        (row) => row.method === 'Page.addScriptToEvaluateOnNewDocument'
      );
      assert.ok(forwarded.params.source.startsWith(source), 'the guard is prepended');
      assert.equal(runsInit(forwarded.params.source, 'www.sliccy.ai'), refusal);
      assert.equal(runsInit(forwarded.params.source, 'get.sliccy.ai'), null);
    } finally {
      live.close();
    }
  });
}

test('seven only: Fetch.enable refuses a pattern that can reach a zone-protected host and registers the apex, multi-label and canonically ordinary names', async () => {
  const live = await seven();
  try {
    for (const [urlPattern, expected] of PATTERNS) {
      const at = live.sent.length;
      const reply = await live.send('Fetch.enable', { patterns: [{ urlPattern }] }, live.session);
      assert.equal(verdict(reply), expected, urlPattern);
      assert.equal(
        patternProtected(guard, protectedRules, { urlPattern }),
        expected === HOST,
        urlPattern
      );
      const registered = live.sent
        .slice(at)
        .some(
          (row) =>
            row.method === 'Fetch.enable' &&
            row.params.patterns.some((pattern) => pattern.urlPattern === urlPattern)
        );
      assert.equal(registered, expected === null, `${urlPattern}: registered with the backend`);
    }
  } finally {
    live.close();
  }
});

test('seven only: Fetch.enable refuses a pattern beyond the analysis budget as unanalysable, not as a protected host', async () => {
  const live = await seven();
  try {
    const at = live.sent.length;
    const urlPattern = `https://ordinary.test/${'a'.repeat(5000)}`;
    const reply = await live.send('Fetch.enable', { patterns: [{ urlPattern }] }, live.session);
    assert.equal(reply.error, PATTERN_UNANALYSABLE);
    assert.equal(
      live.sent.slice(at).some((row) => row.method === 'Fetch.enable'),
      false
    );
    const plain = await live.send(
      'Fetch.enable',
      { patterns: [{ urlPattern: '*/data*' }] },
      live.session
    );
    assert.equal(plain.error, undefined, 'control: an ordinary pattern registers');
  } finally {
    live.close();
  }
});

test('the init engine keeps the pinned zones independently of Fetch pattern configuration', () => {
  const blind = { ...protectedRules, zones: [] };
  const blindGuard = protectedOrigins(blind);
  assert.equal(runsInit(initScriptPrefix(blind), 'www.sliccy.ai'), INIT);
  assert.equal(patternProtected(blindGuard, blind, { urlPattern: '*.sliccy.ai/*' }), false);
  assert.equal(runsInit(initScriptPrefix(protectedRules), 'www.sliccy.ai'), INIT);
  assert.equal(patternProtected(guard, protectedRules, { urlPattern: '*.sliccy.ai/*' }), true);
});
