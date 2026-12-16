import assert from 'node:assert/strict';
import { test } from 'node:test';
import { launch } from './chrome.mjs';
import { install } from './client.mjs';
import { extId } from './extension-page.mjs';
import { backend } from './fixtures/cdp-675-extension-backend.mjs';

const shared = [
  '--disable-site-isolation-trials',
  '--disable-features=IsolateOrigins,site-per-process',
];
const sheet = (host, n, extra = {}) =>
  `https://${host}/labelled-sheet?${new URLSearchParams({ n, ...extra })}`;

async function frameSheets(chrome, url) {
  let targetId;
  for (let i = 0; i < 50 && !targetId; i++) {
    const { targetInfos } = await chrome.cdp.send('Target.getTargets');
    targetId = targetInfos.find((info) => info.type === 'page' && info.url === url)?.targetId;
    if (!targetId) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(targetId, 'the page opened');
  const { sessionId } = await chrome.cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const headers = [];
  const off = chrome.cdp.on(({ method, params, sessionId: from }) => {
    if (from === sessionId && method === 'CSS.styleSheetAdded') headers.push(params.header);
  });
  try {
    let frame;
    for (let i = 0; i < 100 && !frame; i++) {
      const { frameTree } = await chrome.cdp.send('Page.getFrameTree', {}, sessionId);
      frame = (frameTree.childFrames ?? []).find((child) =>
        child.frame.url.startsWith('https://vault.sliccy.ai/')
      )?.frame;
      if (!frame) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(frame, 'the page holds its protected frame');
    await chrome.cdp.send('DOM.enable', {}, sessionId);
    await chrome.cdp.send('CSS.enable', {}, sessionId);
    const own = () => headers.filter((header) => header.frameId === frame.id);
    const top = () => headers.filter((header) => header.frameId !== frame.id && !header.isInline);
    for (let i = 0; i < 100 && (own().length < 2 || top().length < 6); i++)
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(own().length >= 2, 'the protected frame shares the page process with its sheets');
    assert.ok(top().length >= 6, 'the page loaded its linked sheets');
    return { targetId, frameId: frame.id, ids: own().map((header) => header.styleSheetId) };
  } finally {
    off();
    await chrome.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
  }
}

test('seven in Chrome: an ordinary page’s style sheets from a protected origin, served directly, by redirect or with a protected source map, reach the client and read with no path or query of a protected URL, while protected cookies and its protected frame’s sheets, DOM and script stay out of reach', async (t) => {
  const chrome = await launch({ args: shared });
  t.after(() => chrome.close());
  const n = `p${Date.now()}`;
  const url = `https://ordinary.test/labelled-page?${new URLSearchParams([
    ['n', n],
    ['href', sheet('vault.sliccy.ai', `${n}direct`)],
    [
      'href',
      `https://ordinary.test/redirect?${new URLSearchParams({ to: sheet('vault.sliccy.ai', `${n}hop`) })}`,
    ],
    ['href', sheet('ordinary.test', `${n}map`, { map: 'https://vault.sliccy.ai/theme.css.map' })],
    ['href', sheet('vault.sliccy.ai', `${n}header`, { smap: '1' })],
    [
      'href',
      `https://vault.sliccy.ai/redirect?${new URLSearchParams({ to: sheet('ordinary.test', `${n}bounce`), mark: n })}`,
    ],
    [
      'href',
      `https://ordinary.test/redirect?${new URLSearchParams({ to: sheet('ordinary.test', `${n}plain`), mark: n })}`,
    ],
    ['frame', `https://vault.sliccy.ai/protected-sheet-frame?n=${n}`],
  ])}`;
  await chrome.cdp.send('Storage.setCookies', {
    cookies: [
      {
        name: 'planted',
        value: `PLANTED${n}`,
        domain: 'vault.sliccy.ai',
        path: '/',
        secure: true,
        sameSite: 'None',
      },
    ],
  });
  const seven = await chrome.visit(t, 'https://seven.sliccy.ai/');
  await seven.evaluate(install, 'seven', extId);
  await seven.evaluate(() => h.cdp.send('Browser.getVersion'));
  await chrome.cdp.send('Target.createTarget', { url });
  const owned = await frameSheets(chrome, url);
  const opened = await seven.evaluate(async (url) => {
    const targetId = await h.until(async () => {
      const { targetInfos } = await h.cdp.send('Target.getTargets');
      return targetInfos.find((info) => info.url === url)?.targetId;
    });
    const { sessionId } = await h.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const from = h.events.length;
    for (const method of ['Page.enable', 'DOM.enable', 'CSS.enable'])
      await h.attempt(method, {}, sessionId);
    const added = () =>
      h.events
        .slice(from)
        .filter((event) => event.sessionId === sessionId && event.method === 'CSS.styleSheetAdded')
        .map((event) => event.params.header);
    await h.until(() => added().filter((header) => header.isInline === false).length >= 6);
    await h.sleep(1500);
    const sheets = [];
    for (const header of added()) {
      const read = await h.attempt(
        'CSS.getStyleSheetText',
        { styleSheetId: header.styleSheetId },
        sessionId
      );
      sheets.push({ header, text: read.result?.text ?? '', error: read.error });
    }
    return { targetId, sessionId, sheets };
  }, url);
  const named = {};
  for (const name of ['direct', 'hop', 'map', 'header', 'bounce', 'plain']) {
    const found = opened.sheets.find(({ text }) => text.includes(`.labelled-${n}${name} {`));
    assert.ok(found, `${name}: ${JSON.stringify(opened.sheets)}`);
    assert.equal(found.error, undefined, name);
    named[name] = found.header;
  }
  for (const name of ['direct', 'hop', 'header'])
    assert.equal(named[name].sourceURL, 'https://vault.sliccy.ai', name);
  for (const name of ['bounce', 'plain'])
    assert.equal(named[name].sourceURL, 'https://ordinary.test', name);
  for (const name of ['map', 'header', 'bounce', 'plain'])
    assert.equal(named[name].sourceMapURL ?? '', '', name);
  const late = `https://ordinary.test/labelled-page?${new URLSearchParams({
    n: `${n}late`,
    href: `/redirect?${new URLSearchParams({
      to: sheet('vault.sliccy.ai', `${n}late`, { jar: n }),
    })}`,
  })}`;
  const reversed = (text) => [...text].reverse().join('');
  const secrets = [
    `HOPMARK${reversed(n)}`,
    `MAPMARK${reversed(`${n}header`)}`,
    `JARMARK${reversed(n)}`,
    `FRAMEDOM${n}`,
    `FRAMESCRIPT${n}`,
    `FRAMECOOKIE${n}`,
    `PLANTED${n}`,
    `frameinline-${n}`,
    `labelled-${n}frame`,
  ];
  const probe = await seven.evaluate(
    async ({ sessionId, targetId, frameId, ids, secrets, late, rule }) => {
      const reads = [];
      for (const styleSheetId of ids)
        for (const [method, params] of [
          ['CSS.getStyleSheetText', { styleSheetId }],
          ['CSS.collectClassNames', { styleSheetId }],
          ['CSS.getMediaQueries', {}],
        ])
          reads.push([method, await h.attempt(method, params, sessionId)]);
      await h.attempt('CSS.startRuleUsageTracking', {}, sessionId);
      await h.attempt('CSS.takeCoverageDelta', {}, sessionId);
      await h.attempt('CSS.stopRuleUsageTracking', {}, sessionId);
      for (const method of ['Runtime.enable', 'Debugger.enable', 'Network.enable'])
        await h.attempt(method, {}, sessionId);
      const { targetId: lateTarget } = await h.cdp.send('Target.createTarget', {
        url: 'about:blank',
      });
      const { sessionId: lateSession } = await h.cdp.send('Target.attachToTarget', {
        targetId: lateTarget,
        flatten: true,
      });
      const before = h.events.length;
      for (const method of [
        'Page.enable',
        'Runtime.enable',
        'Network.enable',
        'DOM.enable',
        'CSS.enable',
      ])
        await h.attempt(method, {}, lateSession);
      const landed = await h.land(lateSession, late);
      const since = () => h.events.slice(before).filter((event) => event.sessionId === lateSession);
      await h.until(() =>
        since().some(
          (event) => event.method === 'CSS.styleSheetAdded' && !event.params.header.isInline
        )
      );
      let lateText = '';
      for (const event of since().filter((event) => event.method === 'CSS.styleSheetAdded')) {
        const read = await h.attempt(
          'CSS.getStyleSheetText',
          { styleSheetId: event.params.header.styleSheetId },
          lateSession
        );
        if (read.result?.text.includes(rule)) lateText = read.result.text;
      }
      const lateRequests = since().filter(
        (event) =>
          event.method === 'Network.requestWillBeSent' && event.params.type === 'Stylesheet'
      ).length;
      const loaded = typeof landed === 'string';
      await h.close(lateTarget);
      await h.attempt('DOM.getDocument', { depth: -1, pierce: true }, sessionId);
      await h.attempt('DOM.getFlattenedDocument', { depth: -1, pierce: true }, sessionId);
      await h.attempt(
        'Runtime.evaluate',
        {
          expression:
            'document.querySelector("iframe").contentDocument?.documentElement.outerHTML ?? document.cookie',
          returnByValue: true,
        },
        sessionId
      );
      const world = await h.attempt('Page.createIsolatedWorld', { frameId }, sessionId);
      if (world.result?.executionContextId)
        await h.attempt(
          'Runtime.evaluate',
          {
            expression: 'document.documentElement.outerHTML + document.cookie',
            contextId: world.result.executionContextId,
            returnByValue: true,
          },
          sessionId
        );
      await h.attempt(
        'Page.getResourceContent',
        { frameId, url: 'https://vault.sliccy.ai/protected-sheet-frame' },
        sessionId
      );
      for (const [method, params] of [
        ['Network.getCookies', { urls: ['https://vault.sliccy.ai/'] }],
        ['Network.getAllCookies', {}],
        ['Storage.getCookies', {}],
      ])
        await h.attempt(method, params, sessionId);
      await h.sleep(1000);
      const frameEvents = h.events.filter(
        (event) =>
          (event.method === 'CSS.styleSheetAdded' && event.params.header?.frameId === frameId) ||
          (event.method === 'Runtime.executionContextCreated' &&
            event.params.context?.auxData?.frameId === frameId) ||
          (event.method === 'Debugger.scriptParsed' &&
            String(event.params.url).startsWith('https://vault.sliccy.ai'))
      );
      const leaked = secrets.filter((secret) => h.messages.some((text) => text.includes(secret)));
      const located = [];
      const scan = (value, at) => {
        if (typeof value === 'string') {
          if (/vault\.sliccy\.ai[/?#\\]/i.test(value))
            located.push(`${at}: ${value.slice(0, 300)}`);
        } else if (value !== null && typeof value === 'object') {
          for (const [key, item] of Object.entries(value)) scan(item, `${at}.${key}`);
        }
      };
      for (const text of h.messages) {
        const message = JSON.parse(text);
        scan(message, message.method ?? `reply ${message.id}`);
      }
      await h.close(targetId);
      return { reads, frameEvents, leaked, located, loaded, lateText, lateRequests };
    },
    { ...owned, ...opened, secrets, late, rule: `.labelled-${n}late {` }
  );
  assert.equal(
    probe.loaded,
    true,
    'a page without the protected frame loads the sheet through the redirect'
  );
  assert.ok(probe.lateText.includes(`.labelled-${n}late {`), 'that sheet reads');
  assert.ok(probe.lateRequests >= 1, 'its requests reach the client');
  assert.deepEqual(probe.located, []);
  for (const [method, reply] of probe.reads.filter(([method]) => method !== 'CSS.getMediaQueries'))
    assert.match(reply.error ?? '', /slicc: refused/, `${method} ${JSON.stringify(reply)}`);
  for (const [, reply] of probe.reads.filter(([method]) => method === 'CSS.getMediaQueries'))
    for (const entry of reply.result?.medias ?? [])
      assert.ok(!owned.ids.includes(entry.styleSheetId), JSON.stringify(entry));
  assert.deepEqual(probe.frameEvents, []);
  assert.deepEqual(probe.leaked, []);
});

const headers = {
  vault: { sourceURL: 'https://vault.sliccy.ai/theme.css' },
  seven: { sourceURL: 'https://seven.sliccy.ai/theme.css' },
  plain: { sourceURL: 'http://vault.sliccy.ai/theme.css' },
  blob: { sourceURL: 'blob:https://vault.sliccy.ai/9876' },
  mapped: {
    sourceURL: 'https://ordinary.test/theme.css',
    sourceMapURL: 'https://vault.sliccy.ai/theme.css.map',
  },
  extension: { sourceURL: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/theme.css' },
  browser: { sourceURL: 'chrome://settings/theme.css' },
  file: { sourceURL: 'file:///theme.css' },
  unparseable: { sourceURL: 'https://exa%20mple.sliccy.ai/theme.css' },
  'extension-blob': { sourceURL: 'blob:chrome-extension://abcdefghijklmnopabcdefghijklmnop/1' },
  'extension-map': {
    sourceURL: 'https://ordinary.test/theme.css',
    sourceMapURL: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/theme.css.map',
  },
};
const shown = ['vault', 'seven', 'plain', 'blob', 'mapped'];

async function ordinary(t) {
  const tab = await backend();
  t.after(tab.close);
  for (const method of ['Page.enable', 'DOM.enable', 'CSS.enable'])
    assert.deepEqual((await tab.command(method)).result, {}, method);
  return tab;
}

const added = (tab) =>
  tab.messages
    .filter((message) => message.method === 'CSS.styleSheetAdded')
    .map((message) => message.params.header.styleSheetId);

test('seven: on an ordinary page a style sheet’s protected-origin, protected blob or source map URL does not withhold it, while extension, browser, file and unparseable URLs do', async (t) => {
  const tab = await ordinary(t);
  for (const [styleSheetId, urls] of Object.entries(headers))
    await tab.emit('CSS.styleSheetAdded', {
      header: { styleSheetId, frameId: 'root', origin: 'regular', isInline: false, ...urls },
    });
  await tab.connection.settled();
  assert.deepEqual(added(tab), shown);
});

test('seven: a linked sheet named by a sourceURL comment stays shown after a style sheet response from a protected origin, and is withheld after one from an extension URL', async (t) => {
  const tab = await ordinary(t);
  const labelled = (styleSheetId) => ({
    header: {
      styleSheetId,
      frameId: 'root',
      origin: 'regular',
      isInline: false,
      hasSourceURL: true,
      sourceURL: 'https://ordinary.test/label.css',
    },
  });
  const respond = (url) =>
    tab.api.webRequest.onResponseStarted.emit({
      tabId: 11,
      initiator: 'https://ordinary.test',
      url,
      type: 'stylesheet',
    });
  await respond('https://vault.sliccy.ai/theme.css');
  await tab.emit('CSS.styleSheetAdded', labelled('after-vault'));
  await respond('chrome-extension://abcdefghijklmnopabcdefghijklmnop/theme.css');
  await tab.emit('CSS.styleSheetAdded', labelled('after-extension'));
  await tab.connection.settled();
  assert.deepEqual(added(tab), ['after-vault']);
});

test('seven: a sealed document’s style sheets stay withheld, also those from a protected origin', async (t) => {
  const tab = await ordinary(t);
  tab.errorPage();
  await tab.emit('Page.frameNavigated', {
    frame: {
      id: 'root',
      loaderId: 'blocked-document',
      url: 'chrome-error://chromewebdata/',
      securityOrigin: '://',
      unreachableUrl: 'https://vault.sliccy.ai/private',
    },
  });
  for (const [styleSheetId, urls] of Object.entries(headers))
    await tab.emit('CSS.styleSheetAdded', {
      header: { styleSheetId, frameId: 'root', origin: 'regular', isInline: false, ...urls },
    });
  await tab.emit('CSS.styleSheetAdded', {
    header: { styleSheetId: 'inline', frameId: 'root', origin: 'regular', isInline: true },
  });
  await tab.connection.settled();
  assert.deepEqual(added(tab), []);
  for (const styleSheetId of ['vault', 'inline']) {
    const reply = await tab.command('CSS.getStyleSheetText', { styleSheetId });
    assert.match(reply.error ?? '', /slicc: refused/, styleSheetId);
  }
});

const hopped = 'https://vault.sliccy.ai/labelled-sheet?n=HOPQUERY#HOPFRAGMENT';
const hop = { requestId: 'sheet', loaderId: 'ordinary-document', frameId: 'root' };
const started = {
  ...hop,
  documentURL: 'https://ordinary.test/',
  type: 'Stylesheet',
  initiator: { type: 'parser', url: 'https://ordinary.test/' },
  hasUserGesture: false,
};
const protectedCookie = {
  name: 'vaultjar',
  value: 'VAULTCOOKIE',
  domain: 'vault.sliccy.ai',
  path: '/',
  secure: true,
  httpOnly: true,
  session: true,
  size: 19,
  sameSite: 'None',
};
const hopEvents = {
  first: [
    'Network.requestWillBeSent',
    {
      ...started,
      request: { url: 'https://ordinary.test/redirect?to=x', method: 'GET', headers: {} },
      timestamp: 1,
      wallTime: 1,
    },
  ],
  firstExtra: [
    'Network.requestWillBeSentExtraInfo',
    { requestId: 'sheet', associatedCookies: [], headers: { ':path': '/redirect?to=x' } },
  ],
  moved: [
    'Network.responseReceivedExtraInfo',
    {
      requestId: 'sheet',
      statusCode: 302,
      headers: { location: hopped },
      blockedCookies: [],
      headersText: `HTTP/1.1 302 Found\r\nlocation: ${hopped}\r\n`,
    },
  ],
  second: [
    'Network.requestWillBeSent',
    {
      ...started,
      request: { url: hopped, method: 'GET', headers: {} },
      redirectHasExtraInfo: true,
      redirectResponse: {
        url: 'https://ordinary.test/redirect?to=x',
        status: 302,
        statusText: 'Found',
        headers: { location: hopped },
        mimeType: '',
      },
      timestamp: 2,
      wallTime: 2,
    },
  ],
  secondExtra: [
    'Network.requestWillBeSentExtraInfo',
    {
      requestId: 'sheet',
      associatedCookies: [{ cookie: protectedCookie, blockedReasons: [] }],
      headers: { cookie: 'vaultjar=VAULTCOOKIE', ':path': '/labelled-sheet?n=HOPQUERY' },
    },
  ],
  answered: [
    'Network.responseReceivedExtraInfo',
    {
      requestId: 'sheet',
      statusCode: 200,
      headers: { 'set-cookie': 'vaultjar=VAULTSET', 'x-vault': 'VAULTHEADER' },
      blockedCookies: [],
      headersText: 'HTTP/1.1 200 OK\r\nset-cookie: vaultjar=VAULTSET\r\nx-vault: VAULTHEADER\r\n',
    },
  ],
  response: [
    'Network.responseReceived',
    {
      ...hop,
      type: 'Stylesheet',
      response: {
        url: hopped,
        status: 200,
        statusText: 'OK',
        headers: { 'set-cookie': 'vaultjar=VAULTSET', 'x-vault': 'VAULTHEADER' },
        mimeType: 'text/css',
      },
      hasExtraInfo: true,
      timestamp: 3,
    },
  ],
  finished: ['Network.loadingFinished', { requestId: 'sheet', timestamp: 4, encodedDataLength: 9 }],
};
const hopSecrets = /VAULTCOOKIE|VAULTSET|VAULTHEADER|vaultjar|HOPQUERY|HOPFRAGMENT|labelled-sheet/;

for (const [name, order] of [
  [
    'as Chrome sends them',
    ['first', 'firstExtra', 'moved', 'second', 'secondExtra', 'answered', 'response', 'finished'],
  ],
  [
    'with every extra info ahead of its hop',
    ['firstExtra', 'first', 'moved', 'secondExtra', 'answered', 'second', 'response', 'finished'],
  ],
  [
    'with every extra info after the load',
    ['first', 'second', 'response', 'finished', 'firstExtra', 'moved', 'secondExtra', 'answered'],
  ],
]) {
  test(`seven: a sheet redirected to a protected origin reaches the client by origin only, while the protected hop’s cookies, headers and extra info stay out of reach, ${name}`, async (t) => {
    const tab = await ordinary(t);
    assert.deepEqual((await tab.command('Network.enable')).result, {});
    for (const key of order) await tab.emit(...hopEvents[key]);
    await tab.emit('CSS.styleSheetAdded', {
      header: {
        styleSheetId: 'hopped',
        frameId: 'root',
        origin: 'regular',
        isInline: false,
        hasSourceURL: false,
        sourceURL: hopped,
      },
    });
    await tab.connection.settled();
    const sheet = tab.messages.find((message) => message.method === 'CSS.styleSheetAdded');
    assert.equal(sheet?.params.header.sourceURL, 'https://vault.sliccy.ai');
    const network = tab.messages.filter((message) => message.method?.startsWith('Network.'));
    assert.ok(network.length > 0, 'the ordinary hop reaches the client');
    for (const message of tab.messages)
      assert.doesNotMatch(JSON.stringify(message), hopSecrets, JSON.stringify(message));
    assert.equal(
      network.some((message) => message.method === 'Network.requestWillBeSentExtraInfo'),
      false
    );
    assert.equal(
      network.some(
        (message) =>
          message.method === 'Network.responseReceivedExtraInfo' &&
          message.params.statusCode === 200
      ),
      false
    );
    const body = await tab.command('Network.getResponseBody', { requestId: 'sheet' });
    assert.match(body.error ?? '', /slicc: refused/);
  });
}

const linkedSheet = (styleSheetId, extra) => ({
  header: { styleSheetId, frameId: 'root', origin: 'regular', isInline: false, ...extra },
});
const loaded = (tab, requestId, url, initiator = 'https://ordinary.test') =>
  tab.api.webRequest.onResponseStarted.emit({
    tabId: 11,
    requestId,
    initiator,
    url,
    type: 'stylesheet',
  });
const moved = (tab, requestId, url, redirectUrl) =>
  tab.api.webRequest.onBeforeRedirect.emit({
    tabId: 11,
    requestId,
    url,
    redirectUrl,
    type: 'stylesheet',
  });
const headerOf = (tab, styleSheetId) =>
  tab.messages.find(
    (message) =>
      message.method === 'CSS.styleSheetAdded' &&
      message.params.header.styleSheetId === styleSheetId
  )?.params.header;

test('seven: a protected-origin sheet’s source map URL, also one Chrome takes from a SourceMap response header, reaches the client empty in its header and in the setStyleSheetText reply, while an ordinary sheet keeps its own', async (t) => {
  const tab = await ordinary(t);
  const send = tab.api.debugger.sendCommand;
  tab.api.debugger.sendCommand = async (source, method, params) => {
    if (method === 'Runtime.evaluate') return { result: { type: 'object', objectId: '7.1.1' } };
    if (method !== 'CSS.setStyleSheetText') return send(source, method, params);
    return {
      sourceMapURL:
        params.styleSheetId === 'ordinary' ? 'theme.css.map?v=2' : 'theme.css.map?k=MAPQUERY',
    };
  };
  await loaded(tab, 'vault', 'https://vault.sliccy.ai/theme.css?k=SHEETQUERY');
  await loaded(tab, 'ordinary', 'https://ordinary.test/theme.css?v=2');
  for (const [styleSheetId, extra] of [
    [
      'vault',
      {
        sourceURL: 'https://vault.sliccy.ai/theme.css?k=SHEETQUERY',
        sourceMapURL: 'theme.css.map?k=MAPQUERY',
      },
    ],
    [
      'blob',
      { sourceURL: 'blob:https://vault.sliccy.ai/9876', sourceMapURL: 'theme.css.map?k=MAPQUERY' },
    ],
    [
      'labelled',
      { sourceURL: 'src/theme.css', hasSourceURL: true, sourceMapURL: 'theme.css.map?k=MAPQUERY' },
    ],
    [
      'mapped',
      {
        sourceURL: 'https://ordinary.test/theme.css?v=2',
        sourceMapURL: 'https://vault.sliccy.ai/theme.css.map?k=MAPQUERY',
      },
    ],
    [
      'ordinary',
      { sourceURL: 'https://ordinary.test/theme.css?v=2', sourceMapURL: 'theme.css.map?v=2' },
    ],
  ])
    await tab.emit('CSS.styleSheetAdded', linkedSheet(styleSheetId, extra));
  await tab.connection.settled();
  for (const styleSheetId of ['vault', 'blob', 'labelled', 'mapped'])
    assert.equal(headerOf(tab, styleSheetId)?.sourceMapURL, '', styleSheetId);
  assert.equal(headerOf(tab, 'vault').sourceURL, 'https://vault.sliccy.ai');
  assert.equal(headerOf(tab, 'labelled').sourceURL, 'src/theme.css');
  assert.deepEqual(
    headerOf(tab, 'ordinary'),
    linkedSheet('ordinary', {
      sourceURL: 'https://ordinary.test/theme.css?v=2',
      sourceMapURL: 'theme.css.map?v=2',
    }).header
  );
  for (const styleSheetId of ['vault', 'labelled'])
    assert.deepEqual(
      (await tab.command('CSS.setStyleSheetText', { styleSheetId, text: 'body{}' })).result,
      { sourceMapURL: '' },
      styleSheetId
    );
  assert.deepEqual(
    (await tab.command('CSS.setStyleSheetText', { styleSheetId: 'ordinary', text: 'body{}' }))
      .result,
    { sourceMapURL: 'theme.css.map?v=2' }
  );
  for (const message of tab.messages)
    assert.doesNotMatch(JSON.stringify(message), /MAPQUERY|SHEETQUERY/, JSON.stringify(message));
});

test('seven: a style sheet whose final URL is a redirect target, after a protected hop or an ordinary one, reaches the client by origin only in its header, media queries and errors, while one loaded directly or never seen loading keeps the URL Chrome reports, and a protected one never seen loading keeps only its origin', async (t) => {
  const tab = await ordinary(t);
  const targets = {
    bounce: 'https://ordinary.test/bounce.css?code=BOUNCEQUERY',
    plain: 'https://ordinary.test/plain.css?code=PLAINQUERY',
    unseen: 'https://ordinary.test/unseen.css?v=3',
    direct: 'https://ordinary.test/direct.css?v=2',
    vault: 'https://vault.sliccy.ai/unseen.css?code=VAULTQUERY#VAULTFRAGMENT',
  };
  const send = tab.api.debugger.sendCommand;
  tab.api.debugger.sendCommand = async (source, method, params) => {
    if (method === 'Runtime.evaluate') return { result: { type: 'object', objectId: '7.1.1' } };
    if (method === 'CSS.getMediaQueries')
      return {
        medias: Object.entries(targets).map(([styleSheetId, sourceURL]) => ({
          text: 'screen',
          source: 'mediaRule',
          sourceURL,
          styleSheetId,
        })),
      };
    if (method === 'CSS.getLocationForSelector')
      throw new Error(
        `Failed to find selector '.x' in style sheet ${targets[params.styleSheetId]}`
      );
    return send(source, method, params);
  };
  await moved(tab, 'bounce', 'https://vault.sliccy.ai/redirect', targets.bounce);
  await loaded(tab, 'bounce', targets.bounce);
  await moved(tab, 'plain', 'https://ordinary.test/redirect', targets.plain);
  await loaded(tab, 'plain', targets.plain);
  await loaded(tab, 'direct', targets.direct);
  for (const [styleSheetId, sourceURL] of Object.entries(targets))
    await tab.emit(
      'CSS.styleSheetAdded',
      linkedSheet(styleSheetId, { sourceURL, sourceMapURL: 'theme.css.map' })
    );
  await tab.emit('CSS.styleSheetChanged', { styleSheetId: 'bounce' });
  await tab.connection.settled();
  for (const styleSheetId of ['bounce', 'plain']) {
    assert.equal(headerOf(tab, styleSheetId)?.sourceURL, 'https://ordinary.test', styleSheetId);
    assert.equal(headerOf(tab, styleSheetId).sourceMapURL, '', styleSheetId);
  }
  for (const styleSheetId of ['direct', 'unseen']) {
    assert.equal(headerOf(tab, styleSheetId)?.sourceURL, targets[styleSheetId], styleSheetId);
    assert.equal(headerOf(tab, styleSheetId).sourceMapURL, 'theme.css.map', styleSheetId);
  }
  assert.equal(headerOf(tab, 'vault')?.sourceURL, 'https://vault.sliccy.ai');
  assert.equal(headerOf(tab, 'vault').sourceMapURL, '');
  const medias = (await tab.command('CSS.getMediaQueries')).result.medias;
  assert.deepEqual(
    medias.map((media) => media.sourceURL),
    [
      'https://ordinary.test',
      'https://ordinary.test',
      targets.unseen,
      targets.direct,
      'https://vault.sliccy.ai',
    ]
  );
  const failed = await tab.command('CSS.getLocationForSelector', {
    styleSheetId: 'bounce',
    selectorText: '.x',
  });
  assert.equal(failed.error, "Failed to find selector '.x' in style sheet https://ordinary.test");
  for (const message of tab.messages)
    assert.doesNotMatch(
      JSON.stringify(message),
      /BOUNCEQUERY|PLAINQUERY|VAULTQUERY|VAULTFRAGMENT/,
      JSON.stringify(message)
    );
});
