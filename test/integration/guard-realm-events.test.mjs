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
