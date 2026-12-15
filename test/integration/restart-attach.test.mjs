import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listen } from '../../extension/cdp.js';
import { debuggerRescue } from '../../extension/debugger-rescue.js';

const PLAIN = 'slicc:attached:629';
const ordinary = 'https://ordinary.test/restart-attach';
const tree = {
  frameTree: {
    frame: { id: 'ROOT', loaderId: 'L1', url: ordinary, securityOrigin: 'https://ordinary.test' },
  },
};
const event = () => {
  const fns = new Set();
  return {
    addListener: (f) => fns.add(f),
    removeListener: (f) => fns.delete(f),
    fire: (...args) => {
      for (const f of fns) f(...args);
    },
  };
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return true;
    await tick();
  }
  return false;
}

function browser() {
  return { store: {}, clients: new Map(), calls: [], failDetach: new Map() };
}

function clientsOf(b, tabId) {
  let set = b.clients.get(tabId);
  if (!set) b.clients.set(tabId, (set = new Set()));
  return set;
}

function worker(b, options = {}) {
  const onDetach = event();
  const api = {
    storage: {
      session: {
        get: async (keys) => {
          if (options.unreadable) throw new Error('storage unreadable');
          return Object.fromEntries(
            [keys]
              .flat()
              .filter((key) => key in b.store)
              .map((key) => [key, structuredClone(b.store[key])])
          );
        },
        set: async (items) => {
          if (options.unwritable) throw new Error('storage unwritable');
          Object.assign(b.store, structuredClone(items));
        },
        remove: async (keys) => {
          if (options.unwritable) throw new Error('storage unwritable');
          for (const key of [keys].flat()) delete b.store[key];
        },
      },
    },
    alarms: { onAlarm: event(), create: async () => {}, clear: async () => true },
    tabs: {
      get: async (id) => ({ id, url: ordinary, status: 'complete' }),
      query: async () => [],
      remove: async () => {},
      onRemoved: event(),
    },
    webNavigation: {
      getAllFrames: async () => [
        { frameId: 'ROOT', parentFrameId: -1, url: ordinary, errorOccurred: false },
      ],
    },
    debugger: {
      onEvent: event(),
      onDetach,
      attach: async ({ tabId }) => {
        b.calls.push(['attach', tabId]);
        const clients = clientsOf(b, tabId);
        if (clients.has('extension'))
          throw new Error(`Another debugger is already attached to the tab with id: ${tabId}.`);
        clients.add('extension');
      },
      detach: async ({ tabId }) => {
        b.calls.push(['detach', tabId]);
        const failure = b.failDetach.get(tabId);
        if (failure) throw new Error(failure);
        const clients = clientsOf(b, tabId);
        if (!clients.delete('extension'))
          throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
      },
      sendCommand: async (_target, method) => {
        if (options.refuse === method) throw new Error(`${method} refused`);
        return method === 'Page.getFrameTree' ? tree : {};
      },
    },
  };
  return { api, onDetach, rescue: debuggerRescue(api) };
}

function connect(w) {
  const published = [];
  const onDisconnect = event();
  const connection = listen(
    {
      name: 'slicc-fetch',
      sender: { id: 'fixture', url: 'https://seven.sliccy.ai/', origin: 'https://seven.sliccy.ai' },
      onDisconnect,
      postMessage: (message) => published.push(message),
    },
    'fixture',
    w.api
  );
  let id = 0;
  const send = async (method, params, sessionId) => {
    const mine = ++id;
    await connection.run({ id: mine, method, params, sessionId });
    return published.findLast((message) => message.id === mine);
  };
  return {
    connection,
    published,
    send,
    attach: (tabId) => send('Target.attachToTarget', { targetId: String(tabId), flatten: true }),
    disconnect: () => onDisconnect.fire(),
  };
}

const extensionOn = (b, tabId) => b.clients.get(tabId)?.has('extension') === true;
const detaches = (b, from = 0) =>
  b.calls
    .slice(from)
    .filter(([name]) => name === 'detach')
    .map(([, tabId]) => tabId);

test('restart-attach: an attached tab is recorded under this worker, and the record goes when the attachment ends', async () => {
  const b = browser();
  const w = worker(b);
  const c = connect(w);
  const attached = await c.attach(7);
  assert.equal(attached.error, undefined);
  assert.deepEqual(b.store[PLAIN], { 7: { incarnation: w.rescue.incarnation } });
  await c.send('Target.detachFromTarget', { sessionId: attached.result.sessionId });
  assert.equal(await until(() => !(PLAIN in b.store)), true);
  assert.equal(extensionOn(b, 7), false);

  await c.attach(8);
  assert.deepEqual(Object.keys(b.store[PLAIN]), ['8']);
  await c.send('Target.closeTarget', { targetId: '8' });
  assert.equal(await until(() => !(PLAIN in b.store)), true);

  await c.attach(9);
  b.clients.get(9).delete('extension');
  w.onDetach.fire({ tabId: 9 }, 'canceled_by_user');
  assert.equal(await until(() => !(PLAIN in b.store)), true);

  await c.attach(10);
  c.disconnect();
  assert.equal(await until(() => !(PLAIN in b.store)), true);
  assert.equal(extensionOn(b, 10), false);
});

test('restart-attach: another live connection cannot take or detach a tab this worker already owns', async () => {
  const b = browser();
  const w = worker(b);
  const owner = connect(w);
  const other = connect(w);
  const owned = await owner.attach(7);
  const before = b.calls.length;
  const refused = await other.attach(7);
  assert.equal(refused.error, 'Another debugger is already attached to the tab with id: 7.');
  await tick();
  assert.deepEqual(detaches(b, before), []);
  assert.equal(extensionOn(b, 7), true);
  assert.deepEqual(Object.keys(b.store[PLAIN]), ['7']);
  assert.ok(owner.connection.tabState(7)?.sessions.has(owned.result.sessionId));
  assert.equal(
    owner.published.some((message) => message.method === 'Target.detachedFromTarget'),
    false
  );
  other.disconnect();
  await tick();
  assert.equal(extensionOn(b, 7), true);
  assert.deepEqual(Object.keys(b.store[PLAIN]), ['7']);
  owner.disconnect();
  assert.equal(await until(() => !(PLAIN in b.store)), true);
});

test('restart-attach: a restarted worker detaches exactly what the stopped worker recorded, and both tabs attach again', async () => {
  const b = browser();
  const first = worker(b);
  const a = connect(first);
  const c = connect(first);
  assert.equal((await a.attach(7)).error, undefined);
  assert.equal((await c.attach(8)).error, undefined);
  clientsOf(b, 9).add('devtools');
  clientsOf(b, 10).add('extension');
  clientsOf(b, 7).add('devtools');
  const stopped = b.calls.length;

  const second = worker(b);
  await second.rescue.ready;
  assert.notEqual(second.rescue.incarnation, first.rescue.incarnation);
  assert.deepEqual(detaches(b, stopped).sort(), [7, 8]);
  assert.equal(PLAIN in b.store, false);
  assert.deepEqual([...b.clients.get(7)], ['devtools']);
  assert.deepEqual([...b.clients.get(9)], ['devtools']);
  assert.equal(extensionOn(b, 10), true);

  const again = connect(second);
  assert.equal((await again.attach(7)).error, undefined);
  assert.equal((await again.attach(8)).error, undefined);
  assert.deepEqual(Object.keys(b.store[PLAIN]).sort(), ['7', '8']);
  assert.equal(b.store[PLAIN][7].incarnation, second.rescue.incarnation);
});

test('restart-attach: an attach sent while the restarted worker is still starting waits for the rescue', async () => {
  const b = browser();
  await connect(worker(b)).attach(7);
  const second = worker(b);
  const reply = await connect(second).attach(7);
  assert.equal(reply.error, undefined);
  const calls = b.calls.slice(1).map(([name, tabId]) => `${name} ${tabId}`);
  assert.deepEqual(calls, ['detach 7', 'attach 7']);
});

test('restart-attach: a record whose attachment already ended is dropped, and one whose detach fails is kept for the next worker', async () => {
  const b = browser();
  const first = worker(b);
  await connect(first).attach(7);
  await connect(first).attach(8);
  b.clients.get(7).delete('extension');
  b.failDetach.set(8, 'detach failed');
  const second = worker(b);
  await second.rescue.ready;
  assert.deepEqual(Object.keys(b.store[PLAIN]), ['8']);
  assert.equal(b.store[PLAIN][8].incarnation, first.rescue.incarnation);
  assert.equal(
    (await connect(second).attach(8)).error,
    'Another debugger is already attached to the tab with id: 8.'
  );
  assert.deepEqual(Object.keys(b.store[PLAIN]), ['8']);
  b.failDetach.delete(8);
  const third = worker(b);
  await third.rescue.ready;
  assert.equal(PLAIN in b.store, false);
  assert.equal(extensionOn(b, 8), false);
});

test('restart-attach: a connection whose detach fails keeps its record', async () => {
  const b = browser();
  const w = worker(b);
  const c = connect(w);
  const attached = await c.attach(7);
  b.failDetach.set(7, 'detach failed');
  await c.send('Target.detachFromTarget', { sessionId: attached.result.sessionId });
  await tick();
  assert.deepEqual(b.store[PLAIN], { 7: { incarnation: w.rescue.incarnation } });
});

test('restart-attach: when the store cannot be read nothing is recorded, overwritten or detached', async () => {
  const b = browser();
  b.store[PLAIN] = { 7: { incarnation: 'earlier' } };
  clientsOf(b, 7).add('extension');
  const w = worker(b, { unreadable: true });
  await assert.rejects(w.rescue.ready);
  const c = connect(w);
  assert.equal((await c.attach(8)).error, undefined);
  assert.deepEqual(b.store[PLAIN], { 7: { incarnation: 'earlier' } });
  assert.deepEqual(detaches(b), []);
  c.disconnect();
  assert.equal(await until(() => !extensionOn(b, 8)), true);
  assert.deepEqual(b.store[PLAIN], { 7: { incarnation: 'earlier' } });
  assert.equal(extensionOn(b, 7), true);
});

test('restart-attach: when the store cannot be written the attach still succeeds', async () => {
  const b = browser();
  const w = worker(b, { unwritable: true });
  const c = connect(w);
  assert.equal((await c.attach(7)).error, undefined);
  assert.equal(PLAIN in b.store, false);
  c.disconnect();
  assert.equal(await until(() => !extensionOn(b, 7)), true);
});

test('restart-attach: an attach Chrome refuses leaves no record', async () => {
  const b = browser();
  const w = worker(b);
  await w.rescue.ready;
  clientsOf(b, 7).add('extension');
  const reply = await connect(w).attach(7);
  assert.equal(reply.error, 'Another debugger is already attached to the tab with id: 7.');
  assert.equal(await until(() => !(PLAIN in b.store)), true);
  assert.deepEqual(detaches(b), []);
  assert.equal(extensionOn(b, 7), true);
});

test('restart-attach: an attach that fails after Chrome attached detaches and leaves no record', async () => {
  const b = browser();
  const w = worker(b, { refuse: 'Fetch.enable' });
  const reply = await connect(w).attach(7);
  assert.equal(reply.error, 'Fetch.enable refused');
  assert.equal(await until(() => !(PLAIN in b.store)), true);
  assert.equal(extensionOn(b, 7), false);
});

test('restart-attach: a detach of an attachment Chrome already ended still drops the record', async () => {
  const b = browser();
  const w = worker(b);
  const c = connect(w);
  const attached = await c.attach(7);
  b.clients.get(7).delete('extension');
  await c.send('Target.detachFromTarget', { sessionId: attached.result.sessionId });
  assert.equal(await until(() => !(PLAIN in b.store)), true);
});

test('restart-attach: a closed tab drops its record', async () => {
  const b = browser();
  const w = worker(b);
  await connect(w).attach(7);
  assert.deepEqual(Object.keys(b.store[PLAIN]), ['7']);
  w.api.tabs.onRemoved.fire(7);
  assert.equal(await until(() => !(PLAIN in b.store)), true);
});
