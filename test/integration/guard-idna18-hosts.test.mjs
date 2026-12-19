import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import vm from 'node:vm';
import catalog from '@ai-ecoverse/slicc-browsers' with { type: 'json' };
import { listen, trusted } from '../../extension/cdp.js';
import { guard } from '../../extension/guard.js';
import { protectedRules } from '../../extension/protected-rules.js';
import { initScriptPrefix } from '../../extension/shield.js';

const HOST = catalog.refusals['surface.protected'];
const SYNTAX = catalog.refusals['url.invalid'];
const RELATIVE = "slicc: refused: a relative url would open one of the extension's own pages";
const id = 'fixture';

const ROWS = [
  ['xn--a-5e0o.example', null, true, false],
  ['xn--a-5e0o.b.sliccy.ai', null, true, false],
  ['xn--a-5e0o.vault.sliccy.ai', null, true, false],
  ['xn--a-9fl646c.xn--4db.example', null, true, false],
  ['xn--4db870i.example', SYNTAX, false, false],
  ['xn--4db870i.b.sliccy.ai', SYNTAX, false, false],
  ['xn--a-5e0o.sliccy.ai', HOST, false, true],
  ['xn--a-4on.sliccy.ai', HOST, false, true],
  ['xn--zzzz.sliccy.ai', HOST, false, true],
  ['xn--a.sliccy.ai', HOST, false, true],
  ['xn--1ug.sliccy.ai', HOST, false, true],
  ['\u200d.sliccy.ai', RELATIVE, false, false],
  ['\u200d.b.sliccy.ai', SYNTAX, false, false],
  ['xn--a.b.sliccy.ai', SYNTAX, false, false],
  ['xn--4db870i.sliccy.ai', HOST, false, true],
  ['xn--a-4on.example', SYNTAX, false, false],
  ['xn--zzzz.vault.sliccy.ai', SYNTAX, false, false],
  ['vault.sliccy.ai', HOST, false, false],
  ['seven.sliccy.ai', HOST, false, true],
  ['ordinary.test', null, true, false],
];

const ZONE = [
  ['xn--a.sliccy.ai', 'seven', 'https://xn--a.sliccy.ai'],
  ['xn--1ug.sliccy.ai', 'seven', 'https://xn--1ug.sliccy.ai'],
  ['\u200d.sliccy.ai', 'slicc', 'https://sliccy.ai'],
  ['\u200d.b.sliccy.ai', 'unparseable', null],
  ['xn--a.b.sliccy.ai', 'unparseable', null],
];

function originOf(url) {
  return URL.canParse(url) ? new URL(url).origin : 'null';
}

function hostOf(url) {
  return URL.canParse(url) ? new URL(url).hostname : url.split('/')[2];
}

const ports = [];
after(() => {
  for (const port of ports) port.close();
});

function bus() {
  const listeners = new Set();
  return {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
  };
}

function tree(url) {
  return {
    frameTree: {
      frame: {
        id: 'root',
        loaderId: 'root-loader',
        url,
        securityOrigin: originOf(url),
        mimeType: 'text/html',
      },
      childFrames: [],
      resources: [],
    },
  };
}

function seven() {
  const tabs = new Map([
    [1, { id: 1, url: 'https://ordinary.test/', status: 'complete', windowId: 1 }],
  ]);
  const sent = [];
  const created = [];
  const attached = [];
  const published = [];
  let next = 10;
  const answer = (tabId, method, params) => {
    sent.push({ method, params });
    const url = tabs.get(tabId)?.url ?? 'about:blank';
    if (method === 'Page.getFrameTree' || method === 'Page.getResourceTree') return tree(url);
    if (method === 'Page.getNavigationHistory')
      return { currentIndex: 0, entries: [{ id: 1, url, userTypedURL: url, title: '' }] };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
    if (method === 'Runtime.evaluate') return { result: { type: 'string', value: 'null' } };
    if (method === 'Target.getTargetInfo')
      return {
        targetInfo: { targetId: String(tabId), type: 'page', url, title: '', attached: true },
      };
    return {};
  };
  const connection = listen(
    {
      name: 'slicc-fetch',
      sender: { id, url: 'https://seven.sliccy.ai/', origin: 'https://seven.sliccy.ai' },
      onDisconnect: bus(),
      postMessage: (message) => published.push(message),
    },
    id,
    {
      tabs: {
        get: async (tabId) => {
          if (!tabs.has(tabId)) throw new Error(`No tab with id: ${tabId}.`);
          return tabs.get(tabId);
        },
        query: async () => [...tabs.values()],
        create: async ({ url }) => {
          created.push(url);
          const tab = { id: ++next, url, status: 'complete', windowId: 1 };
          tabs.set(tab.id, tab);
          return tab;
        },
        remove: async (tabId) => tabs.delete(tabId),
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
        attach: async (target) => attached.push(target.tabId),
        detach: async () => {},
        sendCommand: async (target, method, params) => answer(target.tabId, method, params),
      },
    }
  );
  let at = 0;
  const send = async (method, params = {}, sessionId) => {
    const call = ++at;
    await connection.run({ id: call, method, params, ...(sessionId ? { sessionId } : {}) });
    await connection.settled();
    const reply = published.findLast((message) => message.id === call);
    if (!reply) throw new Error(`no reply to ${method}`);
    if (reply.error !== undefined) return { error: reply.error.message ?? String(reply.error) };
    return { result: reply.result };
  };
  return { tabs, sent, created, attached, send, close: () => connection.close() };
}

function verdict(reply) {
  if (reply.error === undefined) return null;
  if (reply.error.startsWith(HOST)) return HOST;
  return reply.error;
}

function runsInit(source, host) {
  const origin = `https://${host}`;
  const location = { href: `${origin}/`, protocol: 'https:', hostname: host };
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
  try {
    vm.runInNewContext(`${source};\nwindow.__ran = 1;`, context);
  } catch {
    return false;
  }
  return context.__ran === 1;
}

const source = (name) => readFile(new URL(`../../extension/${name}`, import.meta.url), 'utf8');
const scripts = {
  main: [await source('seven-gate-main.js'), await source('page.js')],
  isolated: [await source('seven-gate.js'), await source('relay.js')],
};

class Channel extends MessageChannel {
  constructor() {
    super();
    ports.push(this.port1, this.port2);
  }
}

function inject(world, url) {
  const origin = originOf(url);
  const hostname = hostOf(url);
  const listened = [];
  const sandbox = {
    location: { href: url, hostname, origin },
    origin,
    MessageChannel: Channel,
    TextEncoder,
    TextDecoder,
    postMessage() {},
    addEventListener: (type) => listened.push(type),
    removeEventListener() {},
    Map,
    Set,
    Promise,
    Object,
    Error,
    URL,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  try {
    for (const code of scripts[world]) vm.runInContext(code, sandbox);
  } catch (error) {
    assert.equal(error, 0);
  }
  return { sandbox, listened };
}

const gates = {
  page: (url) => 'sliccExtension' in inject('main', url).sandbox,
  relay: (url) => inject('isolated', url).listened.length > 0,
  sender: (url) => trusted({ id, url, origin: originOf(url) }, id),
};

test('Target.createTarget and Page.navigate judge hosts by Unicode 18 IDNA', async () => {
  const live = seven();
  try {
    const opened = await live.send('Target.attachToTarget', { targetId: '1', flatten: true });
    assert.equal(opened.error, undefined);
    const session = opened.result.sessionId;
    const created = [];
    const navigated = [];
    for (const [host] of ROWS) {
      const url = `https://${host}/`;
      created.push([host, verdict(await live.send('Target.createTarget', { url }))]);
      navigated.push([host, verdict(await live.send('Page.navigate', { url }, session))]);
    }
    const expected = ROWS.map(([host, refusal]) => [host, refusal]);
    assert.deepEqual(created, expected);
    assert.deepEqual(navigated, expected);
    assert.deepEqual(
      live.created.map(hostOf),
      ROWS.filter(([, refusal]) => refusal === null).map(([host]) => host)
    );
  } finally {
    live.close();
  }
});

test('an open tab attaches exactly on hosts that are ordinary under Unicode 18 IDNA', async () => {
  const answers = [];
  for (const [host] of ROWS) {
    const live = seven();
    try {
      live.tabs.set(2, { id: 2, url: `https://${host}/`, status: 'complete', windowId: 1 });
      const reply = await live.send('Target.attachToTarget', { targetId: '2', flatten: true });
      answers.push([host, reply.error === undefined, live.attached.includes(2)]);
    } finally {
      live.close();
    }
  }
  assert.deepEqual(
    answers,
    ROWS.map(([host, , ordinary]) => [host, ordinary, ordinary])
  );
});

test('the init-script guard runs a caller script exactly on hosts that are ordinary under Unicode 18 IDNA', () => {
  const prefix = initScriptPrefix(protectedRules);
  assert.deepEqual(
    ROWS.map(([host]) => [host, runsInit(prefix, host)]),
    ROWS.map(([host, , ordinary]) => [host, ordinary])
  );
});

for (const [name, gate] of Object.entries(gates)) {
  test(`${name}: a one-label sliccy.ai host keeps the seven surface when its label fails IDNA validation`, () => {
    assert.deepEqual(
      ROWS.map(([host]) => [host, gate(`https://${host}/play`)]),
      ROWS.map(([host, , , surface]) => [host, surface])
    );
  });
}

test('a one-label sliccy.ai host keeps its zone class when IDNA validation fails, and two labels deep it stays unparseable', () => {
  assert.deepEqual(
    ZONE.map(([host]) => {
      const url = `https://${host}/`;
      const { protected: guarded, role, origin } = guard.urlClass(url);
      return [host, guarded, role, origin ?? null, guard.unparseable(url)];
    }),
    ZONE.map(([host, role, origin]) => [host, true, role, origin, role === 'unparseable'])
  );
});
