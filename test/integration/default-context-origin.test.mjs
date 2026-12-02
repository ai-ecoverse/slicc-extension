import assert from 'node:assert/strict';
import test from 'node:test';
import table from '@ai-ecoverse/slicc-browsers/protected.json' with { type: 'json' };
import { build } from 'esbuild';
import { listen } from '../../extension/cdp.js';
import { protectedOrigins } from '../../extension/protected.mjs';
import { protectedRules } from '../../extension/protected-rules.js';

const REFUSED = protectedRules.refusal;
const VAULT = 'https://vault.sliccy.ai';
const BLANK = 'about:blank';
const ORDINARY = 'https://ordinary.test';
const bundled = await build({
  stdin: {
    contents:
      "export { TabShield, Bounded } from './six/extension/cdp-shield.ts';\n" +
      "export { isProtectedTab } from './six/extension/protected-origins.ts';\n",
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
});
const { TabShield, Bounded, isProtectedTab } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`
);

function bus() {
  const listeners = new Set();
  return {
    addListener(listener) {
      listeners.add(listener);
    },
    removeListener(listener) {
      listeners.delete(listener);
    },
    async emit(...args) {
      for (const listener of listeners) await listener(...args);
    },
  };
}

function frame(id, url, parentId, origin) {
  return {
    id,
    ...(parentId ? { parentId } : {}),
    loaderId: `${id}-loader`,
    url,
    securityOrigin:
      origin ?? (url.startsWith('about:') || url.startsWith('data:') ? '://' : new URL(url).origin),
    mimeType: 'text/html',
  };
}

function tree(url, child) {
  return {
    frame: frame('root', url),
    childFrames: child ? [{ frame: frame('child', child, 'root', ORDINARY), resources: [] }] : [],
    resources: [],
  };
}

function context(id, frameId, origin, flag = true) {
  const aux = flag === 'absent' ? {} : { isDefault: flag };
  return {
    context: {
      id,
      uniqueId: `${frameId}-${id}`,
      origin,
      name: '',
      auxData: { ...aux, type: 'default', frameId },
    },
  };
}

const SHAPES = {
  'Page.getFrameTree': (result) => result?.frameTree?.frame?.id === 'root',
  'Page.createIsolatedWorld': (result) => typeof result?.executionContextId === 'number',
  'Profiler.enable': (result) =>
    result !== null && typeof result === 'object' && Object.keys(result).length === 0,
  'Runtime.enable': (result) =>
    result !== null && typeof result === 'object' && Object.keys(result).length === 0,
  'Runtime.disable': (result) =>
    result !== null && typeof result === 'object' && Object.keys(result).length === 0,
};

function outcome(method, reply) {
  if (reply === undefined) return 'NO REPLY';
  if (typeof reply.error === 'string') return reply.error;
  if (!('result' in reply)) return 'NO RESULT';
  return SHAPES[method](reply.result) ? 'ANSWERED' : `UNEXPECTED ${JSON.stringify(reply.result)}`;
}

async function open(transport, { url = BLANK, child, opener, reported, worldFails } = {}) {
  const published = [];
  let blocked = false;
  const events = bus();
  const tabs = new Map([[1, { id: 1, url, status: 'complete', windowId: 1 }]]);
  if (opener) {
    tabs.set(1, { ...tabs.get(1), openerTabId: 2 });
    tabs.set(2, { id: 2, url: opener, status: 'complete', windowId: 1 });
  }
  const readTab = async () => tabs.get(1);
  const readFrames = async () => [
    { frameId: 0, parentFrameId: -1, url, errorOccurred: false },
    ...(child ? [{ frameId: 1, parentFrameId: 0, url: child, errorOccurred: false }] : []),
  ];
  const send = async (method) => {
    if (method === 'Page.getFrameTree' || method === 'Page.getResourceTree') {
      const frameTree = tree(url, child);
      if (reported !== undefined) frameTree.frame.securityOrigin = reported;
      return { frameTree };
    }
    if (method === 'Page.getNavigationHistory') {
      return { currentIndex: 0, entries: [{ id: 1, url, userTypedURL: url, title: '' }] };
    }
    if (method === 'Page.createIsolatedWorld') {
      if (worldFails) throw new Error('frame origin unavailable');
      return { executionContextId: 7 };
    }
    if (method === 'Runtime.evaluate') return { result: { type: 'string', value: 'null' } };
    return {};
  };
  if (transport === 'seven') {
    const connection = listen(
      {
        name: 'slicc-fetch',
        sender: {
          id: 'fixture',
          url: 'https://seven.sliccy.ai/',
          origin: 'https://seven.sliccy.ai',
        },
        onDisconnect: bus(),
        postMessage(message) {
          published.push(message);
        },
      },
      'fixture',
      {
        tabs: {
          get: async (id) => {
            if (!tabs.has(id)) throw new Error(`No tab with id: ${id}.`);
            return tabs.get(id);
          },
          query: async () => [],
          onUpdated: bus(),
          onCreated: bus(),
          onRemoved: bus(),
          onActivated: bus(),
        },
        windows: { onRemoved: bus() },
        webNavigation: {
          getAllFrames: readFrames,
          getFrame: async () => ({ url, errorOccurred: false }),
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
          onEvent: events,
          onDetach: bus(),
          attach: async () => {},
          detach: async () => {},
          sendCommand: async (_target, method, params) => send(method, params),
        },
      }
    );
    let session;
    try {
      ({ sessionId: session } = await connection.attach({ targetId: '1', flatten: true }));
    } catch (error) {
      connection.close();
      return { refused: String(error.message ?? error) };
    }
    let id = 1;
    const command = async (method, params = {}) => {
      const next = ++id;
      await connection.run({ id: next, method, params, sessionId: session });
      await connection.settled();
      const reply = published.findLast((message) => message.id === next);
      if (reply === undefined) return undefined;
      if (reply.error !== undefined) return { error: reply.error.message ?? String(reply.error) };
      return 'result' in reply ? { result: reply.result } : {};
    };
    const emit = async (method, params) => {
      await events.emit({ tabId: 1 }, method, params);
      await connection.settled();
    };
    await command('Page.enable');
    await command('Runtime.enable');
    await emit('Page.frameNavigated', {
      frame: {
        ...frame('root', url),
        ...(reported === undefined ? {} : { securityOrigin: reported }),
      },
    });
    if (child)
      await emit('Page.frameNavigated', { frame: frame('child', child, 'root', ORDINARY) });
    return {
      command,
      emit,
      published,
      replayed: () => connection.tabState(1)?.worlds.visible() ?? [],
      cut: () => published.some((message) => message.method === 'Target.detachedFromTarget'),
      close: () => connection.close(),
    };
  }
  if (isProtectedTab(tabs.get(1))) {
    return { refused: REFUSED };
  }
  const shield = new TabShield(
    send,
    () => {
      blocked = true;
    },
    new Bounded(200),
    readTab,
    readFrames
  );
  try {
    await shield.install();
  } catch (error) {
    return { refused: error.message };
  }
  const command = async (method, params = {}) => {
    try {
      return { result: await shield.command(method, params, send) };
    } catch (error) {
      return { error: String(error.message ?? error) };
    }
  };
  const emit = async (method, params) => {
    const delivered = await shield.onEvent(method, params);
    for (const message of delivered ?? []) published.push(message);
  };
  await command('Page.enable');
  await command('Runtime.enable');
  await emit('Page.frameNavigated', {
    frame: {
      ...frame('root', url),
      ...(reported === undefined ? {} : { securityOrigin: reported }),
    },
  });
  if (child) await emit('Page.frameNavigated', { frame: frame('child', child, 'root', ORDINARY) });
  return {
    command,
    emit,
    published,
    replayed: () => shield.visibleContexts(),
    cut: () => blocked,
    close: () => {},
  };
}

async function probe(fixture, id, frameId) {
  const cut = fixture.cut();
  const delivered = fixture.published.some(
    (message) =>
      message.method === 'Runtime.executionContextCreated' && message.params?.context?.id === id
  );
  const replayed = fixture.replayed().some((ctx) => ctx.id === id);
  const tree = await fixture.command('Page.getFrameTree');
  const scoped = await fixture.command('Page.createIsolatedWorld', { frameId });
  const profiled = await fixture.command('Profiler.enable');
  fixture.close();
  return {
    cut,
    delivered,
    replayed,
    tree: outcome('Page.getFrameTree', tree),
    scoped: outcome('Page.createIsolatedWorld', scoped),
    profiled: outcome('Profiler.enable', profiled),
  };
}

async function mainContext(transport, origin, { url = BLANK, flag = true } = {}) {
  const fixture = await open(transport, { url });
  assert.equal(fixture.refused, undefined, `${transport} attach ${url}`);
  await fixture.emit('Runtime.executionContextCreated', context(5, 'root', origin, flag));
  return probe(fixture, 5, 'root');
}

async function childContext(transport, origin) {
  const fixture = await open(transport, { url: 'https://ordinary.test/', child: BLANK });
  assert.equal(fixture.refused, undefined, transport);
  await fixture.emit('Runtime.executionContextCreated', context(6, 'child', origin));
  return probe(fixture, 6, 'child');
}

const ADMITTED = {
  cut: false,
  delivered: true,
  replayed: true,
  tree: 'ANSWERED',
  scoped: 'ANSWERED',
  profiled: 'ANSWERED',
};
const CUT = {
  cut: true,
  delivered: false,
  replayed: false,
  tree: REFUSED,
  scoped: REFUSED,
  profiled: REFUSED,
};
test('every target and frame row classifies its own facts, including extra origins', () => {
  const match = protectedOrigins(protectedRules, table.origins);
  for (const row of table.targets)
    assert.equal(match.targetClass(row).protected, row.protected, JSON.stringify(row));
  for (const row of table.frames)
    assert.equal(match.frameClass(row).protected, row.protected, JSON.stringify(row));
});

for (const transport of ['seven', 'six-bridge']) {
  test(`${transport}: the reported origin survives a failed world read; a protected child default context still overrides an ordinary frame`, async () => {
    for (const [url, reported, refused] of [
      [BLANK, VAULT, true],
      [BLANK, '', false],
      [BLANK, 'null', false],
      [BLANK, ORDINARY, false],
      [ORDINARY, '', false],
    ]) {
      const fixture = await open(transport, { url, reported, worldFails: true });
      assert.equal(
        fixture.refused,
        refused ? REFUSED : undefined,
        JSON.stringify({ url, reported })
      );
      if (url === BLANK && reported === '') {
        const probe = await fixture.command('Runtime.evaluate', { expression: '1' });
        assert.equal(probe.error, REFUSED);
      }
      fixture.close?.();
    }
    const child = await childContext(transport, VAULT);
    assert.equal(child.delivered, false);
    assert.equal(child.replayed, false);
    assert.equal(child.scoped, REFUSED);
  });

  test(`${transport}: unresolved and opaque origins do not cut the session; protected own origin does`, async () => {
    assert.deepEqual(await mainContext(transport, VAULT), CUT);
    for (const origin of ['', BLANK, 'null', '://', 'about://', ORDINARY]) {
      const main = await mainContext(transport, origin);
      assert.equal(main.cut, false, origin);
      assert.equal(main.tree, ADMITTED.tree, origin);
      const child = await childContext(transport, origin);
      assert.equal(child.cut, false, origin);
      assert.equal(child.tree, ADMITTED.tree, origin);
    }
    const opened = await open(transport, { opener: VAULT });
    assert.equal(opened.refused, undefined);
    await opened.emit('Runtime.executionContextCreated', context(5, 'root', ORDINARY));
    assert.deepEqual(await probe(opened, 5, 'root'), ADMITTED);
  });
}
