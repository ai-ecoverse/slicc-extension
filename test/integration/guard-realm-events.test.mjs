import assert from 'node:assert/strict';
import test from 'node:test';
import { backend } from './fixtures/cdp-675-extension-backend.mjs';

const ordinary = 'https://ordinary.test';
const protectedOrigin = 'https://vault.sliccy.ai';
const child = {
  id: 'child',
  parentId: 'root',
  url: 'about:blank',
  securityOrigin: ordinary,
  loaderId: 'child-document',
};
const context = (frameId, origin = '') => ({
  context: {
    id: 24,
    uniqueId: 'child-context',
    name: '',
    origin,
    auxData: { isDefault: true, frameId },
  },
});
const events = {
  'Runtime.inspectRequested': (executionContextId) => ({
    executionContextId,
    object: { type: 'string', value: 'sample' },
    hints: {},
  }),
  'Runtime.bindingCalled': (executionContextId) => ({
    executionContextId,
    name: 'fixture',
    payload: 'sample',
  }),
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
};

async function page(t) {
  const f = await backend();
  t.after(f.close);
  assert.deepEqual((await f.command('Runtime.enable')).result, {});
  const send = f.api.debugger.sendCommand;
  f.api.debugger.sendCommand = async (source, method, params) => {
    const reply = await send(source, method, params);
    if (method === 'Page.getFrameTree') {
      reply.frameTree.childFrames = [f.child, f.sibling]
        .filter(Boolean)
        .map((frame) => ({ frame: { ...frame } }));
      if (f.onTree) await f.onTree();
    }
    if (method === 'DOMSnapshot.captureSnapshot')
      return { strings: ['root'], documents: [{ frameId: 0, nodes: { backendNodeId: [1] } }] };
    if (method === 'Runtime.evaluate' && params.uniqueContextId === 'ordinary-context') {
      return { result: { type: 'object', objectId: '7.1.1' } };
    }
    return reply;
  };
  return f;
}

const orderings = {
  async unplaced(f) {
    f.child = { ...child, loaderId: '' };
    await f.emit('Page.frameAttached', { frameId: child.id, parentFrameId: child.parentId });
    await f.emit('Runtime.executionContextCreated', context(child.id));
    return 24;
  },
  async missing(f) {
    f.child = child;
    await f.emit('Page.frameNavigated', { frame: child });
    await f.emit('Runtime.executionContextCreated', context(child.id));
    f.onTree = async () => {
      f.onTree = undefined;
      f.child = undefined;
      await f.emit('Page.frameDetached', { frameId: child.id, reason: 'remove' });
    };
    return 24;
  },
  async absentFromTree(f) {
    f.child = child;
    await f.emit('Page.frameNavigated', { frame: child });
    await f.emit('Runtime.executionContextCreated', context(child.id));
    f.child = undefined;
    return 24;
  },
  async privateOnly(f) {
    const source = { tabId: 11, sessionId: 'private' };
    await f.api.debugger.onEvent.emit(
      source,
      'Runtime.executionContextCreated',
      context('root', protectedOrigin)
    );
    return 24;
  },
  async staleCommit(f) {
    await f.emit('Page.frameNavigated', {
      frame: { id: 'root', loaderId: 'replacement', securityOrigin: ordinary, url: ordinary },
    });
    return 1;
  },
  async unknownStart(f) {
    await f.emit('Page.frameStartedLoading', { frameId: 'root' });
    return 1;
  },
  async navigating(f) {
    await f.emit('Page.frameStartedNavigating', {
      frameId: 'root',
      loaderId: 'replacement',
      url: protectedOrigin,
      navigationType: 'differentDocument',
    });
    return 1;
  },
};

for (const [method, params] of Object.entries(events)) {
  for (const [name, arrange] of Object.entries(orderings)) {
    for (const mixed of [false, true]) {
      test(`${method}: ${name} is withheld on a ${mixed ? 'mixed' : 'plain'} page`, async (t) => {
        const f = await page(t);
        if (mixed) {
          f.sibling = {
            ...child,
            id: 'sibling',
            url: protectedOrigin,
            securityOrigin: protectedOrigin,
          };
          await f.emit('Page.frameNavigated', { frame: f.sibling });
        }
        const id = await arrange(f);
        await f.emit(method, params(id));
        assert.equal(
          f.messages.some((event) => event.method === method),
          false
        );
      });
    }
  }
}

async function delivered(f, id) {
  for (const [method, params] of Object.entries(events)) {
    await f.emit(method, params(id));
    assert.deepEqual(f.messages.at(-1), { method, params: params(id), sessionId: f.sessionId });
  }
}

for (const [name, url, origin] of [
  ['same-origin', ordinary + '/child', ordinary],
  ['cross-origin', 'https://child.test/', 'https://child.test'],
  ['blank', 'about:blank', ordinary],
  ['sandboxed', ordinary + '/sandbox', '://'],
  ['ordinary error', 'chrome-error://chromewebdata/', '://'],
]) {
  test(`a placed ${name} child delivers realm events`, async (t) => {
    const f = await page(t);
    f.child = { ...child, url, securityOrigin: origin };
    await f.emit('Page.frameNavigated', { frame: f.child });
    await f.emit('Runtime.executionContextCreated', context(child.id, origin));
    await delivered(f, 24);
  });
}

test('a committed child first placed by its live frame tree delivers realm events', async (t) => {
  const f = await page(t);
  f.child = child;
  await f.emit('Runtime.executionContextCreated', context(child.id, ordinary));
  await delivered(f, 24);
});

test('an ordinary root keeps delivering before a known ordinary navigation commits', async (t) => {
  const f = await page(t);
  await delivered(f, 1);
  await f.emit('Page.frameStartedNavigating', {
    frameId: 'root',
    url: 'https://next.test/',
    loaderId: 'next',
    navigationType: 'differentDocument',
  });
  await f.emit('Page.frameStartedLoading', { frameId: 'root' });
  await delivered(f, 1);
  await f.emit('Network.requestWillBeSent', {
    frameId: 'root',
    loaderId: 'next',
    type: 'Document',
    requestId: 'next',
    request: { url: protectedOrigin },
  });
  const at = f.messages.length;
  await f.emit('Runtime.bindingCalled', events['Runtime.bindingCalled'](1));
  assert.equal(f.messages.length, at);
});

test('a client-created ordinary isolated world delivers realm events', async (t) => {
  const f = await page(t);
  const { result } = await f.command('Page.createIsolatedWorld', {
    frameId: 'root',
    worldName: 'fixture',
  });
  assert.ok(Number.isInteger(result?.executionContextId));
  await f.emit('Runtime.executionContextCreated', {
    context: {
      id: result.executionContextId,
      name: 'fixture',
      uniqueId: 'fixture-world',
      origin: ordinary,
      auxData: { frameId: 'root', isDefault: false, type: 'isolated' },
    },
  });
  await delivered(f, result.executionContextId);
});

test('a context notice withheld from the client is not a public realm', async (t) => {
  const f = await page(t);
  const created = context('root', ordinary);
  created.context.name = protectedOrigin;
  await f.emit('Runtime.executionContextCreated', created);
  assert.equal(
    f.messages.some((event) => event.params?.context?.id === 24),
    false
  );
  for (const [method, params] of Object.entries(events)) {
    await f.emit(method, params(24));
    assert.equal(
      f.messages.some((event) => event.method === method),
      false
    );
  }
});

test('an unknown start during verification withholds the already pending event', async (t) => {
  const f = await page(t);
  f.onTree = async () => {
    f.onTree = undefined;
    await f.emit('Page.frameStartedLoading', { frameId: 'root' });
  };
  await f.emit('Runtime.bindingCalled', events['Runtime.bindingCalled'](1));
  assert.equal(
    f.messages.some((event) => event.method === 'Runtime.bindingCalled'),
    false
  );
});

test('a realm payload with no context selector is withheld', async (t) => {
  const f = await page(t);
  for (const [method, params] of Object.entries(events)) {
    await f.emit(method, params(undefined));
    assert.equal(
      f.messages.some((event) => event.method === method),
      false
    );
  }
});

test('an already shown ordinary realm delivers across a pending subscription check', async (t) => {
  const f = await page(t);
  const read = f.api.tabs.get;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.api.tabs.get = async (id) => {
    entered.resolve();
    await release.promise;
    return read(id);
  };
  const checking = f.command('Network.enable');
  await entered.promise;
  const method = 'Runtime.consoleAPICalled';
  const publishing = f.emit(method, events[method](1));
  release.resolve();
  await Promise.all([checking, publishing]);
  assert.ok(f.messages.some((event) => event.method === method));
});

test('private-source callbacks and a known protected realm are withheld before placement', async (t) => {
  const f = await page(t);
  const method = 'Runtime.bindingCalled';
  await f.api.debugger.onEvent.emit({ tabId: 11, sessionId: 'private' }, method, events[method](1));
  await f.emit('Runtime.executionContextCreated', context('unplaced', protectedOrigin));
  await f.emit(method, events[method](24));
  assert.equal(
    f.messages.some((event) => event.method === method),
    false
  );
});

test('name-scoped binding registration does not pin the binding to one document', async (t) => {
  const f = await page(t);
  for (const input of [{}, { executionContextName: 'named' }, { executionContextId: 1 }]) {
    const params = { name: 'fixture', ...input };
    assert.deepEqual((await f.command('Runtime.addBinding', params)).result, {});
    const native = f.calls.findLast(({ method }) => method === 'Runtime.addBinding');
    assert.deepEqual(native.params, {
      ...(Object.keys(input).length ? {} : { executionContextName: '' }),
      ...params,
    });
  }
  assert.ok(
    (await f.command('Runtime.addBinding', { name: 'fixture', executionContextId: 24 })).error
  );
});

const logs = {
  'Console.messageAdded': (text) => ({ message: { source: 'console-api', level: 'log', text } }),
  'Log.entryAdded': (text, workerId) => ({
    entry: { source: 'javascript', level: 'info', text, timestamp: 1, workerId },
  }),
};

async function logPage(t) {
  const f = await page(t);
  for (const domain of ['Log', 'Console'])
    assert.deepEqual((await f.command(`${domain}.enable`)).result, {});
  return f;
}

function logged(f, method, text) {
  return f.messages.some(
    (event) =>
      event.method === method && (event.params.message ?? event.params.entry)?.text === text
  );
}

async function protectedSibling(f) {
  f.sibling = { ...child, id: 'sibling', url: protectedOrigin, securityOrigin: protectedOrigin };
  await f.emit('Page.frameNavigated', { frame: f.sibling });
}

async function worker(f, targetId, url) {
  await f.emit('Target.attachedToTarget', {
    sessionId: `${targetId}-session`,
    targetInfo: { targetId, type: 'worker', url, attached: true },
    waitingForDebugger: true,
  });
}

async function iframeTarget(f, url) {
  return f.emit('Target.attachedToTarget', {
    sessionId: 'child-session',
    targetInfo: { type: 'iframe', targetId: child.id, url },
  });
}

const logPages = {
  async ordinaryTargetOnly(f) {
    await iframeTarget(f, ordinary);
  },
  async protectedTargetOnly(f) {
    await iframeTarget(f, protectedOrigin);
  },
  async placedBlankButProtectedTarget(f) {
    f.child = child;
    await f.emit('Page.frameNavigated', { frame: child });
    await iframeTarget(f, protectedOrigin);
  },
  async detachedTargetDuringRead(f) {
    await iframeTarget(f, ordinary);
    f.onTree = () =>
      f.emit('Target.detachedFromTarget', { sessionId: 'child-session', targetId: child.id });
  },
  async attachedTargetDuringRead(f) {
    f.onTree = () => iframeTarget(f, ordinary);
  },
  async protectedTargetDuringRead(f) {
    f.onTree = () => iframeTarget(f, protectedOrigin);
  },
  async unplacedSwap(f) {
    await f.emit('Page.frameDetached', { frameId: child.id, reason: 'swap' });
  },
  async swappedChild(f) {
    f.child = child;
    await f.emit('Page.frameNavigated', { frame: child });
    f.child = undefined;
    await f.emit('Page.frameDetached', { frameId: child.id, reason: 'swap' });
  },
  async protectedChild(f) {
    await protectedSibling(f);
  },
  async protectedChildDetachedDuringCheck(f) {
    await protectedSibling(f);
    f.sibling = undefined;
    f.onTree = async () => {
      f.onTree = undefined;
      await f.emit('Page.frameDetached', { frameId: 'sibling', reason: 'remove' });
    };
  },
  async childAttachedDuringCheck(f) {
    f.onTree = async () => {
      f.onTree = undefined;
      await f.emit('Page.frameAttached', { frameId: 'late', parentFrameId: 'root' });
    };
  },
  async unreadableTree(f) {
    f.onTree = async () => {
      f.onTree = undefined;
      throw new Error('No frame tree');
    };
  },
  async sealedChild(f) {
    f.child = {
      ...child,
      url: 'chrome-error://chromewebdata/',
      securityOrigin: '://',
      unreachableUrl: protectedOrigin,
    };
    await f.emit('Page.frameNavigated', { frame: f.child });
  },
  async pendingChild(f) {
    f.child = child;
    await f.emit('Page.frameNavigated', { frame: child });
    await f.emit('Page.frameStartedLoading', { frameId: child.id });
  },
  async unplacedChild(f) {
    await f.emit('Page.frameAttached', { frameId: child.id, parentFrameId: child.parentId });
    f.child = child;
  },
  async contextButMissingFromTree(f) {
    await f.emit('Runtime.executionContextCreated', context(child.id, protectedOrigin));
  },
  async attachedButMissingFromTree(f) {
    await f.emit('Page.frameAttached', { frameId: child.id, parentFrameId: child.parentId });
  },
  async unrecordedDocument(f) {
    f.child = child;
    await f.emit('Page.frameNavigated', { frame: child });
    f.child = { ...child, loaderId: 'unrecorded' };
  },
  async protectedInLiveTree(f) {
    f.child = child;
    await f.emit('Page.frameNavigated', { frame: child });
    f.child = { ...child, url: protectedOrigin, securityOrigin: protectedOrigin };
  },
  async pendingOrigin(f) {
    const frame = { ...child, url: 'about:srcdoc', securityOrigin: '://' };
    f.child = frame;
    const entered = Promise.withResolvers();
    f.release = Promise.withResolvers();
    const read = f.api.debugger.sendCommand;
    f.api.debugger.sendCommand = async (source, method, params) => {
      if (method === 'Runtime.evaluate' && params.expression === 'self.origin') {
        entered.resolve();
        await f.release.promise;
        return { result: { value: 'null' } };
      }
      return read(source, method, params);
    };
    f.committing = f.emit('Page.frameNavigated', { frame });
    await entered.promise;
  },
  async sealedRoot(f) {
    f.errorPage();
    await f.commit();
  },
  async protectedWorker(f) {
    await worker(f, 'vault-worker', `${protectedOrigin}/worker.js`);
    return 'vault-worker';
  },
  async protectedOriginWorker(f) {
    await f.emit('Target.attachedToTarget', {
      sessionId: 'worker-session',
      targetInfo: {
        targetId: 'worker',
        type: 'worker',
        url: `${ordinary}/worker.js`,
        securityOrigin: protectedOrigin,
      },
    });
    return 'worker';
  },
  async unknownWorker() {
    return 'unknown-worker';
  },
};

for (const [method, params] of Object.entries(logs)) {
  test(`${method} reaches an ordinary page whose frames are all placed`, async (t) => {
    const f = await logPage(t);
    await f.emit(method, params('root only'));
    assert.ok(logged(f, method, 'root only'));
    f.child = child;
    await f.emit('Page.frameNavigated', { frame: child });
    await f.emit(method, params('with child'));
    assert.ok(logged(f, method, 'with child'));
    await iframeTarget(f, ordinary);
    await f.emit(method, params('placed ordinary target'));
    assert.ok(logged(f, method, 'placed ordinary target'));
  });

  for (const [name, arrange] of Object.entries(logPages)) {
    if (method !== 'Log.entryAdded' && name.endsWith('Worker')) continue;
    test(`${method} is withheld: ${name}`, async (t) => {
      const f = await logPage(t);
      const workerId = await arrange(f);
      try {
        await f.emit(method, params('secret', workerId));
        assert.equal(logged(f, method, 'secret'), false);
      } finally {
        f.release?.resolve();
        await f.committing;
      }
    });
  }
}

for (const state of ['protected', 'sealed']) {
  for (const release of ['ordinary commit', 'frame removal']) {
    test(`a ${state} iframe target stays withheld after target detach until ${release}`, async (t) => {
      const f = await logPage(t);
      f.child = child;
      await f.emit('Page.frameNavigated', { frame: child });
      const targetInfo = {
        type: 'iframe',
        targetId: child.id,
        ...(state === 'sealed'
          ? { url: 'chrome-error://chromewebdata/', unreachableUrl: protectedOrigin }
          : { url: protectedOrigin }),
      };
      await f.emit('Target.attachedToTarget', { sessionId: 'iframe-source', targetInfo });
      await f.emit('Target.detachedFromTarget', { sessionId: 'iframe-source', targetId: child.id });
      for (const [method, params] of Object.entries(logs)) {
        await f.emit(method, params('after target detach'));
        assert.equal(logged(f, method, 'after target detach'), false, method);
      }
      if (release === 'frame removal') {
        f.child = undefined;
        await f.emit('Page.frameDetached', { frameId: child.id, reason: 'remove' });
      } else {
        f.child = { ...child, loaderId: 'later', url: ordinary };
        await f.emit('Page.frameNavigated', { frame: f.child });
      }
      for (const [method, params] of Object.entries(logs)) {
        await f.emit(method, params('after frame change'));
        assert.ok(logged(f, method, 'after frame change'), method);
      }
    });
  }
}

for (const marked of [true, false])
  test(`refreshing a formerly opaque frame tree preserves target classification (protected: ${marked})`, {
    timeout: 5000,
  }, async (t) => {
    const f = await logPage(t);
    f.child = { ...child, securityOrigin: '://' };
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const send = f.api.debugger.sendCommand;
    f.api.debugger.sendCommand = async (source, method, params) => {
      if (method === 'Runtime.evaluate' && params.expression === 'self.origin') {
        entered.resolve();
        await release.promise;
        return { result: { value: ordinary } };
      }
      return send(source, method, params);
    };
    const committing = f.emit('Page.frameNavigated', { frame: { ...f.child } });
    await entered.promise;
    try {
      if (marked) {
        await iframeTarget(f, protectedOrigin);
        await f.emit('Target.detachedFromTarget', {
          sessionId: 'child-session',
          targetId: child.id,
        });
      }
      f.child = child;
      await f.command('Page.getFrameTree');
      assert.equal(f.connection.tabState(11).frames.get(child.id), marked);
      assert.ok(!f.connection.tabState(11).residual.has(child.id));
    } finally {
      release.resolve();
    }
    await committing;
    await f.emit('Log.entryAdded', logs['Log.entryAdded']('after refresh'));
    assert.equal(logged(f, 'Log.entryAdded', 'after refresh'), !marked);
  });

test('removing a target-marked frame preserves an independent protected document classification', async (t) => {
  const f = await logPage(t);
  await iframeTarget(f, protectedOrigin);
  await f.emit('Target.detachedFromTarget', { sessionId: 'child-session', targetId: child.id });
  f.child = { ...child, url: protectedOrigin, securityOrigin: protectedOrigin };
  await f.emit('Page.frameNavigated', { frame: f.child });
  f.child = undefined;
  await f.emit('Page.frameDetached', { frameId: child.id, reason: 'remove' });
  assert.equal(f.connection.tabState(11).frames.get(child.id), true);
  await f.emit('Log.entryAdded', logs['Log.entryAdded']('only root'));
  assert.ok(logged(f, 'Log.entryAdded', 'only root'));
});

for (const swap of ['swappedChild', 'unplacedSwap']) {
  test(`a tree requested after ${swap} can retire the absent id for subsequent logs`, async (t) => {
    const f = await logPage(t);
    await logPages[swap](f);
    const method = 'Log.entryAdded';
    await f.emit(method, logs[method]('swap unresolved'));
    assert.equal(logged(f, method, 'swap unresolved'), false);
    f.sibling = { ...child, id: 'replacement', url: ordinary, loaderId: 'replacement-loader' };
    await f.emit('Page.frameNavigated', { frame: f.sibling });
    await f.emit(method, logs[method]('swap resolved'));
    assert.ok(logged(f, method, 'swap resolved'));
  });
}

for (const [next, reason] of [
  ['same root', 'swap'],
  ['new root', 'swap'],
  ['same root', undefined],
]) {
  test(`both page logs resume after a protected frame leaves (${next}, ${reason ?? 'unknown reason'})`, async (t) => {
    const f = await logPage(t);
    f.child = child;
    await f.emit('Page.frameNavigated', { frame: child });
    await iframeTarget(f, protectedOrigin);
    await f.emit('Target.detachedFromTarget', { sessionId: 'child-session', targetId: child.id });
    const emitBoth = async (tag) => {
      for (const [method, params] of Object.entries(logs)) await f.emit(method, params(tag));
    };
    await emitBoth('still listed');
    f.child = undefined;
    await emitBoth('still locally attached');
    f.child = child;
    await emitBoth('listed again');
    assert.equal(f.connection.tabState(11).frames.get(child.id), true);
    f.child = undefined;
    await f.emit('Page.frameDetached', { frameId: child.id, reason });
    f.sibling = { ...child, id: 'replacement', loaderId: 'replacement-doc' };
    await f.emit('Page.frameNavigated', { frame: f.sibling });
    if (next === 'new root') await f.commit();
    await f.emit('Console.messageAdded', logs['Console.messageAdded']('proof of absence'));
    assert.equal(f.connection.tabState(11).frames.has(child.id), false);
    await emitBoth('resumed');
    for (const method of Object.keys(logs)) {
      assert.deepEqual(
        f.messages
          .filter((e) => e.method === method)
          .map((e) => (e.params.message ?? e.params.entry).text),
        ['resumed']
      );
    }
  });
}

test('a pre-swap tree reply does not retire an absent swapped id', async (t) => {
  const f = await logPage(t);
  await f.emit('Page.frameNavigated', { frame: child });
  f.onTree = async () => {
    f.onTree = undefined;
    await f.emit('Page.frameDetached', { frameId: child.id, reason: 'swap' });
  };
  const method = 'Console.messageAdded';
  for (const text of ['pre swap', 'first fresh', 'second fresh'])
    await f.emit(method, logs[method](text));
  assert.deepEqual(
    f.messages.filter((e) => e.method === method).map((e) => e.params.message.text),
    ['second fresh']
  );
});

test('a tree-only iframe placement does not consume its pending log target classification', {
  timeout: 5000,
}, async (t) => {
  const f = await logPage(t);
  f.child = { ...child, url: ordinary };
  await f.emit('Page.frameNavigated', { frame: f.child });
  await iframeTarget(f, ordinary);
  const send = f.api.debugger.sendCommand;
  let reads = 0;
  const retrying = Promise.withResolvers();
  const release = Promise.withResolvers();
  let retry;
  f.api.debugger.sendCommand = async (source, method, params) => {
    if (source.sessionId === 'child-session') {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { ...f.child } } };
      if (method === 'Target.getTargetInfo') {
        if (++reads === 1) {
          retry = nextWorkerCheck(f);
          f.connection.scheduleChildReobserve(11);
          throw new Error('target unavailable');
        }
        retrying.resolve();
        await release.promise;
        return { targetInfo: { targetId: child.id, type: 'iframe', url: ordinary } };
      }
    }
    return send(source, method, params);
  };
  const method = 'Console.messageAdded';
  await f.emit(method, logs[method]('initial'));
  const done = nextWorkerCheck(f);
  await f.api.webNavigation.onCommitted.emit({ tabId: 11, frameId: 1, url: ordinary });
  await done;
  await retrying.promise;
  try {
    await f.emit(method, logs[method]('unverified'));
  } finally {
    release.resolve();
  }
  await retry;
  assert.equal(reads, 2);
  await f.emit(method, logs[method]('reverified'));
  assert.deepEqual(
    f.messages.filter((e) => e.method === method).map((e) => e.params.message.text),
    ['initial', 'reverified']
  );
});

test('a locked root withholds page log events', async (t) => {
  const f = await logPage(t);
  const read = f.api.debugger.sendCommand;
  f.api.debugger.sendCommand = async (source, method, params) =>
    method === 'Page.getNavigationHistory'
      ? { currentIndex: 0, entries: [{ url: protectedOrigin }] }
      : read(source, method, params);
  const tab = f.api.tabs.get;
  f.api.tabs.get = async (id) => ({ ...(await tab(id)), status: 'loading' });
  assert.deepEqual((await f.command('Log.enable')).result, {});
  for (const [method, params] of Object.entries(logs)) {
    await f.emit(method, params('secret'));
    assert.equal(logged(f, method, 'secret'), false, method);
  }
});

test('a worker log entry is judged by its ordinary worker target, not by the frames', async (t) => {
  const f = await logPage(t);
  await protectedSibling(f);
  await worker(f, 'ordinary-worker', `${ordinary}/worker.js`);
  const method = 'Log.entryAdded';
  await f.emit(method, logs[method]('from worker', 'ordinary-worker'));
  assert.ok(logged(f, method, 'from worker'));
  await f.emit(method, logs[method]('from frame'));
  assert.equal(logged(f, method, 'from frame'), false);
});

test('an ordinary Network request with no asynchronous content check posts in the same turn', async (t) => {
  const f = await page(t);
  const method = 'Network.requestWillBeSent';
  const params = {
    requestId: 'ordinary',
    frameId: 'root',
    type: 'XHR',
    request: { url: ordinary },
  };
  const dispatch = f.emit(method, params);
  assert.equal(f.messages.at(-1)?.method, method);
  await dispatch;
});

async function secondSession(f) {
  const attached = await f.command('Target.attachToTarget', { targetId: '11', flatten: true });
  assert.ok(attached.result?.sessionId);
  return attached.result.sessionId;
}

for (const [method, params] of Object.entries(logs)) {
  const domain = method.split('.')[0];
  test(`${domain} binds live entries to subscribers and withholds every forwarded enable burst`, async (t) => {
    const f = await page(t);
    const second = await secondSession(f);
    const opposite = Object.keys(logs).find((other) => other !== method);
    assert.deepEqual((await f.command(opposite.split('.')[0] + '.enable')).result, {});
    const send = f.api.debugger.sendCommand;
    let enables = 0;
    f.api.debugger.sendCommand = async (source, name, args) => {
      const result = await send(source, name, args);
      if (name === domain + '.enable') {
        await f.emit(method, params('backlog-' + ++enables));
        await f.emit(opposite, logs[opposite]('cross-domain backlog'));
        if (enables === 3) throw new Error('enable failed');
        return;
      }
      return result;
    };
    await f.emit(method, params('neither'));
    assert.deepEqual((await f.command(domain + '.enable')).result, {});
    await f.emit(method, params('first'));
    assert.deepEqual((await f.command(domain + '.enable', {}, second)).result, {});
    await f.emit(method, params('both'));
    assert.deepEqual((await f.command(domain + '.disable')).result, {});
    await f.emit(method, params('second'));
    assert.match((await f.command(domain + '.enable')).error, /enable failed/);
    await f.emit(method, params('still second'));
    assert.deepEqual((await f.command(domain + '.disable', {}, second)).result, {});
    await f.emit(method, params('disabled'));
    assert.equal(logged(f, opposite, 'cross-domain backlog'), false);
    await f.emit(opposite, logs[opposite]('opposite live'));
    assert.ok(logged(f, opposite, 'opposite live'));
    assert.equal(enables, 3);
    assert.deepEqual(
      f.messages
        .filter((e) => e.method === method)
        .map((e) => [e.sessionId, (e.params.entry ?? e.params.message).text]),
      [
        [f.sessionId, 'first'],
        [f.sessionId, 'both'],
        [second, 'both'],
        [second, 'second'],
        [second, 'still second'],
      ]
    );
    assert.equal(f.calls.filter((c) => c.method === domain + '.disable').length, 1);
    assert.ok(!f.calls.some((c) => ['Log.clear', 'Console.clearMessages'].includes(c.method)));
  });

  test(`a delayed ${domain} enable cannot subscribe a reused session id`, {
    timeout: 5000,
  }, async (t) => {
    const f = await page(t);
    await secondSession(f);
    const read = f.api.tabs.get;
    const entered = Promise.withResolvers();
    const leave = Promise.withResolvers();
    f.api.tabs.get = async (...args) => {
      f.api.tabs.get = read;
      entered.resolve();
      await leave.promise;
      return read(...args);
    };
    const enabling = f.connection.dispatch({ method: domain + '.enable', sessionId: f.sessionId });
    await entered.promise;
    try {
      await f.connection.dispatch({
        method: 'Target.detachFromTarget',
        params: { sessionId: f.sessionId },
      });
      const attached = await f.connection.dispatch({
        method: 'Target.attachToTarget',
        params: { targetId: '11', flatten: true },
      });
      assert.equal(attached.sessionId, f.sessionId);
    } finally {
      leave.resolve();
    }
    await assert.rejects(enabling, /refused/);
    await f.emit(method, params('not subscribed'));
    assert.equal(logged(f, method, 'not subscribed'), false);
    assert.deepEqual((await f.command(domain + '.enable')).result, {});
    await f.emit(method, params('new subscription'));
    assert.ok(logged(f, method, 'new subscription'));
  });

  test(`${domain} never delivers pending entries to a changed enable generation or new subscriber`, {
    timeout: 5000,
  }, async (t) => {
    const f = await logPage(t);
    const change = async () => {
      await f.command(domain + '.disable');
      await f.command(domain + '.enable');
      await f.command(domain + '.enable', {}, await secondSession(f));
    };
    assert.deepEqual(await queuedLog(f, method, undefined, change), []);
    await f.emit(method, params('fresh'));
    const live = f.messages.filter((e) => e.method === method);
    assert.equal(live.length, 2);
    await f.command('Target.detachFromTarget', { sessionId: live[1].sessionId });
    await f.emit(method, params('one left'));
    assert.deepEqual(
      f.messages.filter((e) => e.method === method).map((e) => e.sessionId),
      [f.sessionId, live[1].sessionId, f.sessionId]
    );
  });
}

test('a child-only seal withholds frame logs but not a verified worker entry', async (t) => {
  const f = await logPage(t);
  await worker(f, 'subject', `${ordinary}/worker.js`);
  await logPages.sealedChild(f);
  const method = 'Log.entryAdded';
  await f.emit(method, logs[method]('page'));
  await f.emit(method, logs[method]('worker', 'subject'));
  assert.equal(logged(f, method, 'page'), false);
  assert.ok(logged(f, method, 'worker'));
  await logPages.sealedRoot(f);
  await f.emit(method, logs[method]('root sealed', 'subject'));
  assert.equal(logged(f, method, 'root sealed'), false);
});

test('a stalled native log proof bounds pending entries, bytes and reads even after timeout', {
  timeout: 7000,
}, async (t) => {
  const f = await logPage(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let calls = 0;
  f.onTree = async () => {
    calls++;
    entered.resolve();
    await release.promise;
  };
  const method = 'Console.messageAdded';
  const emit = (s) => f.emit(method, logs[method](s));
  const first = emit('first');
  await entered.promise;
  try {
    const flood = Array.from({ length: 100 }, (_, i) => emit(String(i)));
    await Promise.all([first, ...flood]);
    await emit('after timeout');
    assert.equal(calls, 2);
    assert.ok(!f.messages.some((e) => e.method === method));
  } finally {
    release.resolve();
  }
  await new Promise(setImmediate);
  await emit('x'.repeat(600000));
  assert.equal(calls, 2);
  await emit('recovered');
  assert.equal(calls, 3);
  assert.deepEqual(
    f.messages.filter((e) => e.method === method).map((e) => e.params.message.text),
    ['recovered']
  );
});

test('a page log after an unanswered frame read is judged by the next answered read', {
  timeout: 5000,
}, async (t) => {
  const f = await logPage(t);
  const release = Promise.withResolvers();
  let calls = 0;
  f.onTree = async () => {
    if (++calls === 1) await release.promise;
  };
  const method = 'Console.messageAdded';
  const emit = (s) => f.emit(method, logs[method](s));
  try {
    await emit('unanswered');
    assert.equal(logged(f, method, 'unanswered'), false);
    await emit('answered');
    assert.equal(calls, 2);
  } finally {
    release.resolve();
  }
  await new Promise(setImmediate);
  assert.deepEqual(
    f.messages.filter((e) => e.method === method).map((e) => e.params.message.text),
    ['answered']
  );
});

test('a late answer to an abandoned frame read admits nothing and frees its place', {
  timeout: 8000,
}, async (t) => {
  const f = await logPage(t);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let calls = 0;
  f.onTree = async () => {
    const call = ++calls;
    if (call === 1) await first.promise;
    if (call === 2) {
      entered.resolve();
      await second.promise;
    }
  };
  const method = 'Log.entryAdded';
  const emit = (s) => f.emit(method, logs[method](s));
  try {
    await emit('abandoned');
    const pending = emit('pending');
    await entered.promise;
    first.resolve();
    await new Promise(setImmediate);
    await pending;
    assert.equal(calls, 2);
    assert.ok(!f.messages.some((e) => e.method === method));
    await emit('fresh');
    assert.equal(calls, 3);
  } finally {
    first.resolve();
    second.resolve();
  }
  await new Promise(setImmediate);
  assert.deepEqual(
    f.messages.filter((e) => e.method === method).map((e) => e.params.entry.text),
    ['fresh']
  );
});

test('a finite log burst retains at most 32 entries and resumes in order', {
  timeout: 5000,
}, async (t) => {
  const f = await logPage(t);
  const gate = Promise.withResolvers();
  f.onTree = () => gate.promise;
  const method = 'Log.entryAdded';
  const events = Array.from({ length: 50 }, (_, i) => f.emit(method, logs[method](String(i))));
  gate.resolve();
  await Promise.all(events);
  assert.deepEqual(
    f.messages.filter((e) => e.method === method).map((e) => e.params.entry.text),
    Array.from({ length: 32 }, (_, i) => String(i))
  );
});

async function queuedLog(f, method, workerId, change) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.onTree = async () => {
    f.onTree = undefined;
    entered.resolve();
    await release.promise;
  };
  const first = f.emit(method, logs[method]('one'));
  await entered.promise;
  const second = f.emit(method, logs[method]('two', workerId));
  try {
    await new Promise(setImmediate);
    await change?.();
  } finally {
    release.resolve();
  }
  await Promise.all([first, second]);
  return f.messages
    .filter((event) => event.method === method)
    .map((event) => (event.params.message ?? event.params.entry).text);
}

for (const method of Object.keys(logs)) {
  test(`${method} keeps arrival order on an unchanged ordinary page`, {
    timeout: 5000,
  }, async (t) => {
    const f = await logPage(t);
    assert.deepEqual(await queuedLog(f, method), ['one', 'two']);
  });

  test(`${method} checks pending frames after its turn in the log queue`, {
    timeout: 5000,
  }, async (t) => {
    const f = await logPage(t);
    const change = () => f.emit('Page.frameStartedLoading', { frameId: 'root' });
    assert.deepEqual(await queuedLog(f, method, undefined, change), []);
  });

  test(`${method} resumes after a missing attachment detaches`, async (t) => {
    const f = await logPage(t);
    await logPages.attachedButMissingFromTree(f);
    await f.emit(method, logs[method]('missing'));
    await f.emit('Page.frameDetached', { frameId: child.id, reason: 'remove' });
    await f.emit(method, logs[method]('detached'));
    assert.equal(logged(f, method, 'missing'), false);
    assert.ok(logged(f, method, 'detached'));
  });
}

function nextWorkerCheck(f) {
  const done = Promise.withResolvers();
  const check = f.connection.runChildReobserve.bind(f.connection);
  f.connection.runChildReobserve = (...args) => {
    f.connection.runChildReobserve = check;
    return check(...args).finally(done.resolve);
  };
  return done.promise;
}

for (const change of [
  'sibling',
  'restamped worker',
  'restamped protected worker',
  'root native commit',
  'worker changed during restamp',
  'root pending',
  'root commit',
]) {
  test(`worker log queued on a verified root: ${change}`, { timeout: 5000 }, async (t) => {
    const f = await logPage(t);
    const url = ordinary + '/worker.js';
    await worker(f, 'subject', url);
    const update = async () => {
      if (change === 'root pending') return f.emit('Page.frameStartedLoading', { frameId: 'root' });
      if (change === 'root commit') return f.commit();
      await f.emit('Page.frameAttached', { frameId: 'child', parentFrameId: 'root' });
      if (change === 'sibling') return;
      const send = f.api.debugger.sendCommand;
      const info = {
        targetId: 'subject',
        url,
        type: 'worker',
        securityOrigin: change === 'restamped protected worker' ? protectedOrigin : ordinary,
      };
      f.api.debugger.sendCommand = async (source, method, params) => {
        if (source.sessionId === 'subject-session' && method === 'Page.getFrameTree')
          return {
            frameTree: {
              frame: { id: 'subject', loaderId: 'worker-document', url, securityOrigin: ordinary },
            },
          };
        if (source.sessionId === 'subject-session' && method === 'Target.getTargetInfo')
          return { targetInfo: info };
        return send(source, method, params);
      };
      if (change === 'worker changed during restamp') {
        const pass = f.connection.childReobservePass.bind(f.connection);
        f.connection.childReobservePass = async (...args) => {
          const verdict = await pass(...args);
          await f.emit('Target.targetInfoChanged', {
            targetInfo: { ...info, securityOrigin: protectedOrigin },
          });
          return verdict;
        };
      }
      const done = nextWorkerCheck(f);
      await f.api.webNavigation.onCommitted.emit({
        tabId: 11,
        frameId: change === 'root native commit' ? 0 : 1,
        url: ordinary + '/sibling',
      });
      await done;
    };
    const got = await queuedLog(f, 'Log.entryAdded', 'subject', update);
    assert.deepEqual(got, ['sibling', 'restamped worker'].includes(change) ? ['two'] : []);
  });
}

test('an unplaced worker becomes eligible only after its ordinary target is verified', {
  timeout: 5000,
}, async (t) => {
  const f = await logPage(t);
  const url = ordinary + '/worker.js';
  const send = f.api.debugger.sendCommand;
  const read = Promise.withResolvers();
  f.api.debugger.sendCommand = async (source, method, params) => {
    if (source.sessionId === 'subject-session' && method === 'Page.getFrameTree')
      return {
        frameTree: {
          frame: { id: 'subject', url, loaderId: 'worker-doc', securityOrigin: ordinary },
        },
      };
    if (source.sessionId === 'subject-session' && method === 'Target.getTargetInfo')
      return read.promise;
    return send(source, method, params);
  };
  const pending = nextWorkerCheck(f);
  await worker(f, 'subject', '');
  const method = 'Log.entryAdded';
  try {
    await f.emit(method, logs[method]('unplaced', 'subject'));
    assert.equal(logged(f, method, 'unplaced'), false);
  } finally {
    read.resolve({ targetInfo: { targetId: 'subject', type: 'worker', url } });
  }
  await pending;
  await f.emit(method, logs[method]('verified', 'subject'));
  assert.ok(logged(f, method, 'verified'));
});

test('a worker log queued behind a page log needs the same ordinary worker at delivery', {
  timeout: 5000,
}, async (t) => {
  const f = await logPage(t);
  await worker(f, 'subject', `${ordinary}/worker.js`);
  const change = () =>
    f.emit('Target.targetInfoChanged', {
      targetInfo: { targetId: 'subject', type: 'worker', url: `${protectedOrigin}/worker.js` },
    });
  assert.deepEqual(await queuedLog(f, 'Log.entryAdded', 'subject', change), ['one']);
});
