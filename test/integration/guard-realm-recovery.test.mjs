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
      await f.treeRead?.(result);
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

test('independent ordinary admission does not join the commit already replaying held realms', {
  timeout: 5000,
}, async (t) => {
  const f = await page(t);
  const failed = {
    id: 'root',
    loaderId: 'blocked',
    url: 'chrome-error://chromewebdata/',
    securityOrigin: '://',
    unreachableUrl: vault,
  };
  const frame = {
    id: 'root',
    loaderId: 'recovered',
    url: ordinary + '/recovered',
    securityOrigin: ordinary,
  };
  f.root = frame;
  await f.emit('Page.frameNavigated', { frame: failed });
  await f.emit('Runtime.executionContextsCleared', {});
  f.connection.tabState(11).setupLock = true;
  const proof = barrier();
  let history = vault;
  let first = true;
  const reads = [];
  f.api.tabs.get = async () => ({ id: 11, url: frame.url, status: 'complete' });
  f.api.webNavigation.getAllFrames = async () => [{ frameId: 0, url: frame.url }];
  const send = f.api.debugger.sendCommand;
  f.api.debugger.sendCommand = async (source, method, params) => {
    if (method === 'Page.getNavigationHistory') {
      if (first) {
        first = false;
        await proof.wait();
      }
      return { currentIndex: 0, entries: [{ url: history }] };
    }
    if (method === 'Runtime.evaluate') {
      assert.equal(params.uniqueContextId, 'realm-7');
      if (params.objectGroup) return { result: { objectId: '1.7.1' } };
      reads.push(params.expression);
      return { result: { type: 'string', value: 'ordinary title' } };
    }
    return send(source, method, params);
  };
  const commit = f.emit('Page.frameNavigated', { frame });
  await proof.entered;
  const notice = f.announce(7, 'root', ordinary);
  const evaluate = () =>
    f.command('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
  const announced = () => f.reports(created, 7);
  try {
    await f.emit('Page.loadEventFired', { timestamp: 1 });
    assert.match((await evaluate()).error, /refused/);
    assert.deepEqual(reads, []);
    assert.deepEqual(announced(), []);
    history = frame.url;
    const answer = await evaluate();
    assert.equal(answer.error, undefined);
    assert.equal(answer.result.result.value, 'ordinary title');
    assert.deepEqual(reads, ['document.title']);
    assert.deepEqual(announced(), []);
  } finally {
    proof.release();
    await Promise.all([commit, notice]);
  }
  assert.equal(announced().length, 1);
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

for (const frameId of ['root', 'child']) {
  test(`a default ${frameId} realm can reuse a retired isolated world's number after reload`, async (t) => {
    const f = await page(t);
    const old = {
      id: 24,
      uniqueId: 'old-isolated',
      origin: 'chrome-extension://fixture',
      name: 'fixture-extension',
      auxData: { frameId: 'root', isDefault: false },
    };
    await f.emit(created, { context: old });
    assert.equal(f.reports(created, 24).length, 0);
    assert.deepEqual((await f.command('Page.reload')).result, {});
    await f.emit('Runtime.executionContextsCleared', {});
    await f.commit();
    if (frameId === 'child') {
      f.frames = [child];
      await f.emit('Page.frameNavigated', { frame: child });
    }
    f.nodes.set('realm-24', 11).set(999, 11);
    await f.announce(24, frameId, ordinary);
    await f.emit('Runtime.executionContextDestroyed', {
      executionContextId: 24,
      executionContextUniqueId: old.uniqueId,
    });
    await delivers(f, 24);
    assert.deepEqual(
      f.reports(created, 24).map((e) => e.params.context.uniqueId),
      ['realm-24']
    );
  });
}

for (const reason of [
  'not retired',
  'old unique',
  'not default',
  'wrong document',
  'private only',
]) {
  test(`a reused realm number is withheld: ${reason}`, async (t) => {
    const f = await page(t);
    await f.announce(24, 'root', 'chrome-extension://fixture', 'fixture-extension');
    if (reason !== 'not retired') {
      await f.emit('Runtime.executionContextDestroyed', {
        executionContextId: 24,
        executionContextUniqueId: 'realm-24',
      });
    }
    await f.commit();
    const uniqueId = reason === 'old unique' ? 'realm-24' : 'fresh-default';
    f.nodes.set(uniqueId, reason === 'wrong document' ? 10 : 11).set(999, 11);
    await f.api.debugger.onEvent.emit(
      reason === 'private only' ? { tabId: 11, sessionId: 'private' } : { tabId: 11 },
      created,
      {
        context: {
          id: 24,
          uniqueId,
          origin: ordinary,
          name: '',
          auxData: { frameId: 'root', isDefault: reason !== 'not default' },
        },
      }
    );
    await f.command('Runtime.disable');
    await f.command('Runtime.enable');
    for (const [method, params] of Object.entries(cases)) {
      await f.emit(method, params(24));
      assert.equal(f.reports(method, 24).length, 0, method);
    }
    assert.equal(f.reports(created, 24).length, 0);
  });
}

async function retiredDefault(t) {
  const f = await page(t);
  await f.announce(24, 'root', 'chrome-extension://fixture', 'fixture-extension');
  await f.emit('Runtime.executionContextsCleared', {});
  await f.commit();
  f.nodes.set('replacement', 11).set(999, 11);
  f.replace = (frameId = 'root', origin = ordinary) =>
    f.emit(created, {
      context: {
        id: 24,
        uniqueId: 'replacement',
        origin,
        name: '',
        auxData: { frameId, isDefault: true },
      },
    });
  return f;
}

for (const read of ['treeRead', 'nodeRead']) {
  test(`a replacement notice retries an unrelated frame change during ${read} without a payload`, async (t) => {
    const f = await retiredDefault(t);
    f[read] = async () => {
      f[read] = undefined;
      await f.emit('Page.frameAttached', { frameId: 'sibling', parentFrameId: 'root' });
    };
    await f.replace();
    assert.equal(f.reports(created, 24).length, 1);
  });
}

for (const setupResult of ['allowed', 'denied', 'read failed']) {
  test(`a moved notice and its queued payload settle across ${setupResult} setup`, {
    timeout: 5000,
  }, async (t) => {
    const f = await retiredDefault(t);
    const tree = barrier();
    const setup = barrier();
    f.treeRead = () => {
      f.treeRead = undefined;
      return tree.wait();
    };
    const notice = f.replace();
    await tree.entered;
    await f.emit('Page.frameAttached', { frameId: 'sibling', parentFrameId: 'root' });
    const read = f.api.tabs.get;
    f.api.tabs.get = async (id) => {
      await setup.wait();
      if (setupResult === 'read failed') throw new Error('cannot read tab');
      return setupResult === 'allowed' ? read(id) : { id, url: vault, status: 'complete' };
    };
    const checking = f.command('Network.enable');
    await setup.entered;
    const payload = f.emit(binding, cases[binding](24));
    tree.release();
    try {
      await new Promise(setImmediate);
      assert.equal(f.reports(created, 24).length, 0);
      assert.equal(f.reports(binding, 24).length, 0);
    } finally {
      setup.release();
    }
    assert.equal(
      await Promise.race([
        Promise.all([notice, payload, checking]).then(() => true),
        new Promise((resolve) => setImmediate(resolve, false)),
      ]),
      true,
      'both deliveries must settle after the setup result'
    );
    assert.deepEqual(
      f.messages
        .filter((e) => e.params?.context?.id === 24 || e.params?.executionContextId === 24)
        .map((e) => e.method),
      setupResult === 'allowed' ? [created, binding] : []
    );
  });
}

test('a document mismatch does not qualify for an immediate retry even when another frame changes', async (t) => {
  const f = await retiredDefault(t);
  f.nodes.set('replacement', 10);
  f.nodeRead = async () => {
    f.nodeRead = undefined;
    await f.emit('Page.frameAttached', { frameId: 'sibling', parentFrameId: 'root' });
  };
  await f.replace();
  assert.equal(f.calls.filter((c) => c.method === 'Page.createIsolatedWorld').length, 1);
  assert.equal(f.reports(created, 24).length, 0);
});

test('a replacement notice retries a moved proof only once and enable can resume it', {
  timeout: 5000,
}, async (t) => {
  const f = await retiredDefault(t);
  let checks = 0;
  f.treeRead = async () => {
    ++checks;
    await f.emit('Page.frameAttached', { frameId: 'sibling', parentFrameId: 'root' });
  };
  await f.replace();
  assert.equal(checks, 2);
  assert.equal(f.reports(created, 24).length, 0);
  f.treeRead = undefined;
  await f.command('Runtime.disable');
  await f.command('Runtime.enable');
  assert.equal(f.reports(created, 24).length, 1);
});

for (const origin of ['', '://']) {
  test(`a replacement srcdoc notice held during the origin check resumes without a payload (${JSON.stringify(origin)})`, {
    timeout: 5000,
  }, async (t) => {
    const f = await retiredDefault(t);
    const gate = barrier();
    let nodeReads = 0;
    f.nodeRead = () => {
      nodeReads++;
    };
    f.originRead = gate.wait;
    const frame = { ...child, url: 'about:srcdoc', securityOrigin: '://' };
    f.frames = [frame];
    const commit = f.emit('Page.frameNavigated', { frame });
    await gate.entered;
    try {
      await f.replace(child.id, origin);
      assert.equal(f.reports(created, 24).length, 0);
    } finally {
      gate.release();
    }
    await commit;
    assert.equal(f.reports(created, 24).length, 1);
    assert.equal(nodeReads, 2);
  });
}

test('a restored ordinary unique ID still needs a matching current document to reclaim its number', async (t) => {
  const f = await page(t);
  await f.announce(24, 'root', ordinary);
  await f.emit('Runtime.executionContextsCleared', {});
  await f.emit(created, {
    context: {
      id: 24,
      uniqueId: 'hidden-in-between',
      origin: 'chrome-extension://fixture',
      name: 'fixture',
      auxData: { frameId: 'root', isDefault: false },
    },
  });
  await f.emit('Runtime.executionContextsCleared', {});
  await f.commit();
  f.nodes.set('realm-24', 10).set(999, 11);
  await f.announce(24, 'root', ordinary);
  assert.equal(f.reports(created, 24).length, 1);
  f.nodes.set('realm-24', 11);
  await f.emit('Page.frameAttached', { frameId: 'sibling', parentFrameId: 'root' });
  await f.command('Runtime.disable');
  await f.command('Runtime.enable');
  assert.equal(f.reports(created, 24).length, 2);
});

test('a child missing from the final frame tree cannot reclaim a retired number', async (t) => {
  const f = await page(t);
  await f.announce(24, 'root', 'chrome-extension://fixture', 'fixture-extension');
  await f.emit('Runtime.executionContextsCleared', {});
  f.frames = [child];
  await f.emit('Page.frameNavigated', { frame: child });
  f.nodes.set('fresh-child', 11).set(999, 11);
  f.nodeRead = () => {
    f.frames = [];
  };
  await f.emit(created, {
    context: {
      id: 24,
      uniqueId: 'fresh-child',
      origin: ordinary,
      name: '',
      auxData: { frameId: child.id, isDefault: true },
    },
  });
  await f.emit(binding, cases[binding](24));
  assert.equal(f.reports(created, 24).length, 0);
  assert.equal(f.reports(binding, 24).length, 0);
});

test('a replaced realm cannot finish verifying after another commit', {
  timeout: 5000,
}, async (t) => {
  const f = await page(t);
  await f.announce(24, 'root', 'chrome-extension://fixture', 'fixture-extension');
  await f.emit('Runtime.executionContextsCleared', {});
  await f.commit();
  f.nodes.set('fresh-default', 11).set(999, 11);
  const gate = barrier();
  f.nodeRead = gate.wait;
  const notice = f.emit(created, {
    context: {
      id: 24,
      uniqueId: 'fresh-default',
      origin: ordinary,
      name: '',
      auxData: { frameId: 'root', isDefault: true },
    },
  });
  await gate.entered;
  const pending = f.emit(binding, cases[binding](24));
  try {
    await f.command('Runtime.disable');
    await f.command('Runtime.enable');
    assert.equal(f.reports(created, 24).length, 0);
    f.root = { id: 'root', url: ordinary, securityOrigin: ordinary, loaderId: 'next-root' };
    await f.emit('Page.frameNavigated', { frame: f.root });
  } finally {
    gate.release();
  }
  await Promise.all([notice, pending]);
  assert.equal(f.reports(created, 24).length, 0);
  assert.equal(f.reports(binding, 24).length, 0);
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

for (const [realmFrame, changed] of [
  ['root', 'root'],
  ['child', 'child'],
  ['child', 'root'],
]) {
  test(`a moved ${realmFrame} replacement notice is not retried after a ${changed} document change`, {
    timeout: 5000,
  }, async (t) => {
    const f = await retiredDefault(t);
    if (realmFrame === 'child') {
      f.frames = [child];
      await f.emit('Page.frameNavigated', { frame: child });
    }
    let checks = 0;
    f.treeRead = async (result) => {
      if (++checks > 1) return;
      if (changed === 'root') {
        f.root = { id: 'root', url: ordinary, securityOrigin: ordinary, loaderId: 'moved-root' };
        result.frameTree.frame = { ...f.root };
        await f.emit('Page.frameNavigated', { frame: f.root });
      } else {
        f.frames = [{ ...child, loaderId: 'moved-child' }];
        result.frameTree.childFrames = [{ frame: { ...f.frames[0] } }];
        await f.emit('Page.frameNavigated', { frame: f.frames[0] });
      }
    };
    await f.replace(realmFrame);
    assert.equal(checks, 1);
    assert.equal(f.reports(created, 24).length, 0);
  });
}

const sealedChild = {
  ...child,
  url: 'chrome-error://chromewebdata/',
  securityOrigin: '://',
  unreachableUrl: vault,
};

for (const [name, sibling, expected] of [
  ['an ordinary', { ...child, id: 'sibling' }, ['one', 'two']],
  ['a sealed', { ...sealedChild, id: 'sibling' }, ['one']],
]) {
  test(`a realm event queued behind a slower one is rechecked after ${name} frame appears`, {
    timeout: 5000,
  }, async (t) => {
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
    f.frames = [sibling];
    await f.emit('Page.frameAttached', { frameId: sibling.id, parentFrameId: 'root' });
    gate.release();
    await Promise.all([first, later]);
    assert.deepEqual(
      f.reports(binding, 1).map((e) => e.params.payload),
      expected
    );
  });
}

for (const snapshot of ['before hold', 'during hold']) {
  test(`a replacement notice resumes after a child seal with a snapshot from ${snapshot}`, {
    timeout: 5000,
  }, async (t) => {
    const f = await retiredDefault(t);
    f.treeRead = async (result) => {
      f.treeRead = undefined;
      f.frames = [sealedChild];
      await f.emit('Page.frameNavigated', { frame: sealedChild });
      if (snapshot === 'during hold') result.frameTree.childFrames = [{ frame: sealedChild }];
    };
    await f.replace();
    assert.equal(f.reports(created, 24).length, 0);
    f.frames = [];
    await f.emit('Page.frameDetached', { frameId: child.id, reason: 'remove' });
    await f.emit('Page.loadEventFired', { timestamp: 1 });
    assert.equal(f.reports(created, 24).length, 1);
  });
}

test('a hold starting during the final seal check also replays the replacement notice', {
  timeout: 5000,
}, async (t) => {
  const f = await retiredDefault(t);
  f.nodeRead = () => {
    f.nodeRead = undefined;
    f.treeRead = async () => {
      f.treeRead = undefined;
      f.frames = [sealedChild];
      await f.emit('Page.frameNavigated', { frame: sealedChild });
    };
  };
  await f.replace();
  assert.equal(f.reports(created, 24).length, 0);
  f.frames = [];
  await f.emit('Page.frameDetached', { frameId: child.id, reason: 'remove' });
  assert.equal(f.reports(created, 24).length, 1);
});

test('a replacement notice held after its proof is replayed when the hold lifts', {
  timeout: 5000,
}, async (t) => {
  const f = await retiredDefault(t);
  let history = ordinary;
  const send = f.api.debugger.sendCommand;
  f.api.debugger.sendCommand = async (source, method, params) =>
    method === 'Page.getNavigationHistory'
      ? { currentIndex: 0, entries: [{ url: history }] }
      : send(source, method, params);
  const read = f.api.tabs.get;
  f.api.tabs.get = async (id) => ({ ...(await read(id)), status: 'loading' });
  f.nodeRead = async () => {
    f.nodeRead = undefined;
    history = vault;
    assert.deepEqual((await f.command('Log.enable')).result, {});
  };
  await f.replace();
  assert.equal(f.reports(created, 24).length, 0);
  history = ordinary;
  assert.deepEqual((await f.command('Log.enable')).result, {});
  assert.equal(f.reports(created, 24).length, 1);
});

test('a queued realm payload rechecks a sibling commit during its first tree read', {
  timeout: 5000,
}, async (t) => {
  const f = await earlyRealm(t);
  const gate = barrier();
  const sibling = { ...child, id: 'sibling', loaderId: 'sibling-doc' };
  let reads = 0;
  f.treeRead = async () => {
    if (++reads === 1) return gate.wait();
    if (reads === 2) {
      f.frames.push(sibling);
      await f.emit('Page.frameNavigated', { frame: sibling });
    }
  };
  const send = (payload) => f.emit(binding, { ...cases[binding](24), payload });
  const first = send('first');
  await gate.entered;
  const queued = send('queued');
  try {
    await new Promise(setImmediate);
    assert.equal(f.reports(binding, 24).length, 0);
  } finally {
    gate.release();
  }
  await Promise.all([first, queued]);
  assert.equal(f.reports(binding, 24).at(-1)?.params.payload, 'queued');
});

test('a sealed snapshot whose hold already lifted schedules one fresh notice proof', {
  timeout: 5000,
}, async (t) => {
  const f = await retiredDefault(t);
  let reads = 0;
  f.nodeRead = () => {
    reads++;
  };
  f.treeRead = async (snapshot) => {
    f.treeRead = undefined;
    f.frames = [sealedChild];
    await f.emit('Page.frameNavigated', { frame: sealedChild });
    snapshot.frameTree.childFrames = [{ frame: sealedChild }];
    f.frames = [];
    await f.emit('Page.frameDetached', { frameId: sealedChild.id, reason: 'remove' });
  };
  await f.replace();
  assert.equal(f.reports(created, 24).length, 1);
  assert.equal(reads, 2);
  await f.emit('Page.loadEventFired', { timestamp: 1 });
  assert.equal(reads, 2);
});
