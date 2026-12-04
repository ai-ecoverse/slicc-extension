import assert from 'node:assert/strict';
import test from 'node:test';
import { backend } from './fixtures/cdp-675-extension-backend.mjs';

const ordinary = 'https://ordinary.test';
const vault = 'https://vault.sliccy.ai';
const child = {
  id: 'child',
  parentId: 'root',
  loaderId: 'child-1',
  url: ordinary,
  securityOrigin: ordinary,
};
const binding = 'Runtime.bindingCalled';
const created = 'Runtime.executionContextCreated';
const cases = {
  [binding]: (executionContextId) => ({ executionContextId, name: 'fixture', payload: 'sample' }),
  'Runtime.consoleAPICalled': (executionContextId) => ({
    executionContextId,
    type: 'log',
    args: [],
    timestamp: 1,
  }),
  'Runtime.exceptionThrown': (executionContextId) => ({
    exceptionDetails: { executionContextId, text: 'sample' },
    timestamp: 1,
  }),
  'Runtime.inspectRequested': (executionContextId) => ({
    executionContextId,
    object: { type: 'string', value: 'sample' },
    hints: {},
  }),
};

async function page(t) {
  const f = await backend();
  t.after(f.close);
  assert.deepEqual((await f.command('Runtime.enable')).result, {});
  f.frames = [];
  f.nodes = new Map();
  const send = f.api.debugger.sendCommand;
  f.api.debugger.sendCommand = async (source, method, params) => {
    if (method === 'Runtime.evaluate' && params.expression === 'self.origin') {
      await f.originRead?.();
      return { result: { value: 'null' } };
    }
    if (method === 'Runtime.evaluate' && params.expression === 'this.document') {
      const node = f.nodes.get(params.uniqueContextId ?? params.contextId);
      return node ? { result: { type: 'object', subtype: 'node', objectId: String(node) } } : {};
    }
    if (method === 'DOM.describeNode' && params.objectId) {
      await f.nodeRead?.();
      return { node: { nodeType: 9, backendNodeId: Number(params.objectId) } };
    }
    const result = await send(source, method, params);
    if (method === 'Page.getFrameTree') {
      if (f.root) result.frameTree.frame = { ...f.root };
      result.frameTree.childFrames = f.frames.map((frame) => ({ frame: { ...frame } }));
      await f.treeRead?.();
    }
    return result;
  };
  f.announce = (id, frameId, origin, name = '') =>
    f.emit(created, {
      context: {
        id,
        uniqueId: `realm-${id}`,
        origin,
        name,
        auxData: { isDefault: !name, frameId },
      },
    });
  f.reports = (method, id) =>
    f.messages.filter(
      (e) =>
        e.method === method &&
        (e.params.context?.id ??
          e.params.executionContextId ??
          e.params.exceptionDetails?.executionContextId) === id
    );
  return f;
}

async function delivers(f, id) {
  for (const [method, params] of Object.entries(cases)) {
    const before = f.reports(method, id).length;
    await f.emit(method, params(id));
    assert.equal(f.reports(method, id).length, before + 1, method);
    const notices = f.reports(created, id);
    assert.equal(notices.length, 1);
    assert.ok(f.messages.indexOf(notices[0]) < f.messages.indexOf(f.reports(method, id).at(-1)));
  }
}

for (const [url, origin, name] of [
  ['about:srcdoc', '://', ''],
  ['about:blank', '', ''],
  ['about:srcdoc', '', 'fixture-world'],
]) {
  test(`${url} ${name || 'default'} realm resumes after an opaque origin probe`, async (t) => {
    const f = await page(t);
    const frame = { ...child, url, securityOrigin: '://' };
    f.frames = [frame];
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    f.originRead = async () => {
      entered.resolve();
      await release.promise;
    };
    const commit = f.emit('Page.frameNavigated', { frame });
    await entered.promise;
    try {
      await f.announce(24, child.id, origin, name);
      await f.emit(binding, cases[binding](24));
      assert.equal(f.reports(created, 24).length, 0);
      assert.equal(f.reports(binding, 24).length, 0);
    } finally {
      release.resolve();
    }
    await commit;
    assert.equal(f.reports(created, 24).length, 1);
    await delivers(f, 24);
  });
}

test('an ordinary root realm first seen during a sealed child resumes without toggling Runtime', async (t) => {
  const f = await page(t);
  const frame = {
    ...child,
    url: 'chrome-error://chromewebdata/',
    securityOrigin: '://',
    unreachableUrl: vault,
  };
  f.frames = [frame];
  await f.emit('Page.frameNavigated', { frame });
  await f.announce(24, 'root', ordinary);
  assert.equal(f.reports(created, 24).length, 0);
  f.frames = [];
  await f.emit('Page.frameDetached', { frameId: child.id, reason: 'remove' });
  await delivers(f, 24);
});

test('replay and subsequent payloads still suppress a notice naming a protected target', async (t) => {
  const f = await page(t);
  await f.announce(24, 'root', ordinary, vault);
  await f.command('Runtime.disable');
  await f.command('Runtime.enable');
  assert.equal(f.reports(created, 24).length, 0);
  await f.emit(binding, cases[binding](24));
  assert.equal(f.reports(binding, 24).length, 0);
});

test('a later event can place a realm after an unrelated frame event invalidated its first tree read', async (t) => {
  const f = await page(t);
  f.frames = [child];
  f.nodes.set('realm-24', 11).set(999, 11);
  f.treeRead = async () => {
    f.treeRead = undefined;
    await f.emit('Page.frameAttached', { frameId: 'another', parentFrameId: 'root' });
  };
  await f.announce(24, child.id, ordinary);
  await delivers(f, 24);
});

test('after an observed commit a context announced early needs the replacement document, not just a live id', async (t) => {
  const f = await page(t);
  f.frames = [child];
  await f.emit('Page.frameNavigated', { frame: child });
  await f.announce(24, child.id, ordinary);
  await f.announce(25, child.id, ordinary);
  const frame = { ...child, loaderId: 'replacement' };
  f.frames = [frame];
  await f.emit('Page.frameNavigated', { frame });
  f.nodes.set('realm-24', 12).set('realm-25', 11).set(999, 12);
  await f.emit(binding, cases[binding](25));
  assert.equal(f.reports(binding, 25).length, 0);
  await delivers(f, 24);
  await f.announce(26, child.id, ordinary);
  await delivers(f, 26);
});

async function earlyRealm(t) {
  const f = await page(t);
  f.frames = [child];
  await f.emit('Page.frameNavigated', { frame: child });
  await f.announce(24, child.id, ordinary);
  f.frames = [{ ...child, loaderId: 'replacement' }];
  await f.emit('Page.frameNavigated', { frame: f.frames[0] });
  f.nodes.set('realm-24', 12).set(999, 12);
  return f;
}

function barrier() {
  const entered = Promise.withResolvers();
  const leave = Promise.withResolvers();
  return {
    entered: entered.promise,
    release: leave.resolve,
    async wait() {
      entered.resolve();
      await leave.promise;
    },
  };
}

test('concurrent recovery shares one node check and publishes binding calls in arrival order', async (t) => {
  const f = await earlyRealm(t);
  const gate = barrier();
  f.nodeRead = gate.wait;
  const send = (payload) => f.emit(binding, { ...cases[binding](24), payload });
  const first = send('one');
  await gate.entered;
  const others = [send('two'), send('three')];
  await new Promise(setImmediate);
  gate.release();
  await Promise.all([first, ...others]);
  assert.equal(f.calls.filter(({ method }) => method === 'Page.createIsolatedWorld').length, 1);
  assert.deepEqual(
    f.reports(binding, 24).map((e) => e.params.payload),
    ['one', 'two', 'three']
  );
});

test('a later call cannot overtake an earlier call still reading the frame tree', async (t) => {
  const f = await page(t);
  const gate = barrier();
  f.treeRead = () => {
    f.treeRead = undefined;
    return gate.wait();
  };
  const send = (payload) => f.emit(binding, { ...cases[binding](1), payload });
  const first = send('one');
  await gate.entered;
  const later = send('two');
  await new Promise(setImmediate);
  gate.release();
  await Promise.all([first, later]);
  assert.deepEqual(
    f.reports(binding, 1).map((e) => e.params.payload),
    ['one', 'two']
  );
});

test('a failed node check is not repeated for a burst on the unchanged document', async (t) => {
  const f = await earlyRealm(t);
  f.nodes.set('realm-24', 11);
  for (const payload of ['one', 'two', 'three'])
    await f.emit(binding, { ...cases[binding](24), payload });
  assert.equal(f.reports(binding, 24).length, 0);
  assert.equal(f.calls.filter(({ method }) => method === 'Page.createIsolatedWorld').length, 1);
  f.frames = [{ ...child, loaderId: 'next' }];
  await f.emit('Page.frameNavigated', { frame: f.frames[0] });
  f.nodes.set('realm-24', 13).set(999, 13);
  await delivers(f, 24);
});

test('a root commit while reading document nodes invalidates the in-flight child proof', async (t) => {
  const f = await earlyRealm(t);
  const gate = barrier();
  f.nodeRead = gate.wait;
  const reading = f.emit(binding, cases[binding](24));
  await gate.entered;
  try {
    f.root = { id: 'root', url: ordinary, securityOrigin: ordinary, loaderId: 'next-root' };
    await f.emit('Page.frameNavigated', { frame: f.root });
  } finally {
    gate.release();
  }
  await reading;
  assert.equal(f.reports(binding, 24).length, 0);
  await delivers(f, 24);
});

test('session replay fences an ordinary cached notice after its frame becomes protected', async (t) => {
  const f = await page(t);
  f.frames = [child];
  await f.emit('Page.frameNavigated', { frame: child });
  await f.announce(24, child.id, ordinary);
  assert.equal(f.reports(created, 24).length, 1);
  await f.command('Runtime.disable');
  f.frames = [{ ...child, loaderId: 'next', url: vault, securityOrigin: vault }];
  await f.emit('Page.frameNavigated', { frame: f.frames[0] });
  assert.deepEqual((await f.command('Runtime.enable')).result, {});
  assert.equal(f.reports(created, 24).length, 1);
});

test('a private protected Document pause with Network off withholds until the navigation stops', async (t) => {
  const f = await page(t);
  await f.emit('Page.frameStartedNavigating', {
    frameId: 'root',
    url: ordinary + '/next',
    loaderId: 'next',
  });
  await delivers(f, 1);
  await f.emit('Fetch.requestPaused', {
    frameId: 'root',
    resourceType: 'Document',
    requestId: 'paused',
    request: { url: vault },
  });
  const before = f.reports(binding, 1).length;
  await f.emit(binding, cases[binding](1));
  assert.equal(f.reports(binding, 1).length, before);
  await f.emit('Page.frameStoppedLoading', { frameId: 'root' });
  await delivers(f, 1);
});

test('a proven ordinary realm still delivers alongside a protected remote sibling', async (t) => {
  const f = await page(t);
  const frame = { ...child, url: vault, securityOrigin: vault };
  f.frames = [frame];
  await f.emit('Page.frameNavigated', { frame });
  await delivers(f, 1);
});
