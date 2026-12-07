import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { backend } from './fixtures/cdp-675-extension-backend.mjs';

const MOVED = 'slicc: refused: frames revision moved';
const ROOT = {
  id: 'root',
  loaderId: 'ordinary-document',
  url: 'https://ordinary.test/',
  securityOrigin: 'https://ordinary.test',
};
const CHILD = {
  id: 'child',
  parentId: 'root',
  loaderId: 'child-document',
  url: 'https://ordinary.test/child',
  securityOrigin: 'https://ordinary.test',
};
const REPLIES = {
  'Page.captureScreenshot': { data: 'c2hvdA==' },
  'Page.printToPDF': { stream: 'pdf-stream' },
  'Page.captureSnapshot': { data: 'snapshot' },
  'LayerTree.makeSnapshot': { snapshotId: 'layer-snapshot' },
  'LayerTree.replaySnapshot': { dataURL: 'data:image/png;base64,AA==' },
  'HeadlessExperimental.beginFrame': { hasDamage: true, screenshotData: 'AA==' },
};

async function leaseRig(t, open) {
  const fixture = await backend(open);
  t.after(fixture.close);
  const c = fixture.connection;
  const rig = {
    fixture,
    c,
    native: [
      { frameId: 0, parentFrameId: -1, documentId: 'native-root', url: ROOT.url },
      { frameId: 1, parentFrameId: 0, documentId: 'native-child', url: CHILD.url },
    ],
    hooks: new Map(),
    next: 5000,
    get tab() {
      return c.tabState(11);
    },
    sent(method) {
      return fixture.calls.filter((call) => call.method === method).length;
    },
    async frames() {
      const id = ++rig.next;
      c.handle({ privateFrames: { id, tabId: 11 } });
      await c.settled();
      const reply = fixture.messages.find((message) => message.privateFrames?.id === id);
      assert.equal(reply.privateFrames.error, undefined);
      return reply.privateFrames.result;
    },
    async lease() {
      const reply = await rig.frames();
      return { framesRevision: reply.revision, rootLoaderId: reply.rootLoaderId };
    },
    async send(method, params = {}, framesLease, sessionId = fixture.sessionId) {
      const id = ++rig.next;
      c.handle({ id, method, params, sessionId, ...(framesLease ? { framesLease } : {}) });
      await c.settled();
      return fixture.messages.find((message) => message.id === id);
    },
    async attach() {
      const id = ++rig.next;
      c.handle({ id, method: 'Target.attachToTarget', params: { targetId: '11', flatten: true } });
      await c.settled();
      return fixture.messages.find((message) => message.id === id).result.sessionId;
    },
    async settle() {
      for (let i = 0; i < 5; i++) await new Promise(setImmediate);
      await c.settled();
    },
  };
  fixture.api.webNavigation.getAllFrames = async () => {
    await rig.hooks.get('getAllFrames')?.();
    return structuredClone(rig.native);
  };
  const send = fixture.api.debugger.sendCommand;
  fixture.api.debugger.sendCommand = async (source, method, params) => {
    const result = await send(source, method, params);
    if (method === 'Runtime.evaluate' && params?.objectGroup === 'slicc:document-binding')
      return { result: { objectId: '7.1.1' } };
    if (method === 'Page.getFrameTree' && !source?.sessionId)
      return { frameTree: { frame: { ...ROOT }, childFrames: [{ frame: { ...CHILD } }] } };
    const hook = rig.hooks.get(method);
    if (hook) {
      rig.hooks.delete(method);
      await hook(params);
    }
    if (method === 'Page.screencastFrameAck') return undefined;
    return REPLIES[method] ?? result;
  };
  await fixture.emit('Page.frameAttached', { frameId: 'child', parentFrameId: 'root' });
  await fixture.emit('Page.frameNavigated', { frame: { ...CHILD } });
  return rig;
}

function assertMoved(reply, stage) {
  assert.equal(reply.error, MOVED);
  assert.equal(reply.framesLeaseStage, stage);
  assert.equal(reply.result, undefined);
}

test('frames lease: a current revision forwards exactly once and returns the result', async (t) => {
  const rig = await leaseRig(t);
  const lease = await rig.lease();
  assert.ok(Number.isSafeInteger(lease.framesRevision));
  assert.equal(lease.rootLoaderId, 'ordinary-document');
  const reply = await rig.send('Page.captureScreenshot', { format: 'png' }, lease);
  assert.deepEqual(reply.result, REPLIES['Page.captureScreenshot']);
  assert.equal(reply.framesLeaseStage, undefined);
  assert.equal(rig.sent('Page.captureScreenshot'), 1);
});

test('frames lease: the debugger sends of a current leased capture equal the unleased ones', async (t) => {
  const rig = await leaseRig(t);
  const lease = await rig.lease();
  const methods = () => rig.fixture.calls.map((call) => call.method);
  await rig.send('Page.captureScreenshot', { format: 'png' });
  const start = methods().length;
  const plain = await rig.send('Page.captureScreenshot', { format: 'png' });
  const middle = methods().length;
  const leased = await rig.send('Page.captureScreenshot', { format: 'png' }, lease);
  assert.deepEqual(plain.result, leased.result);
  assert.deepEqual(methods().slice(start, middle), methods().slice(middle));
});

test('frames lease: without the argument a capture behaves as before, even after the revision moved', async (t) => {
  const rig = await leaseRig(t);
  await rig.lease();
  await rig.fixture.emit('Page.frameAttached', { frameId: 'late', parentFrameId: 'root' });
  rig.native.push({ frameId: 2, parentFrameId: 0, documentId: 'native-late', url: ROOT.url });
  const reply = await rig.send('Page.captureScreenshot', { format: 'png' });
  assert.deepEqual(reply.result, REPLIES['Page.captureScreenshot']);
  assert.equal('framesLeaseStage' in reply, false);
});

for (const [method, params] of [
  ['Page.captureScreenshot', { format: 'png' }],
  ['Page.printToPDF', { transferMode: 'ReturnAsStream' }],
  ['Page.captureSnapshot', {}],
  ['Page.startScreencast', { format: 'jpeg' }],
  ['HeadlessExperimental.beginFrame', { screenshot: { format: 'png' } }],
  ['LayerTree.makeSnapshot', { layerId: '1' }],
  ['LayerTree.replaySnapshot', { snapshotId: 's' }],
  ['LayerTree.profileSnapshot', { snapshotId: 's' }],
]) {
  test(`frames lease: ${method} with a moved revision is refused before any debugger send`, async (t) => {
    const rig = await leaseRig(t);
    const lease = await rig.lease();
    await rig.fixture.emit('Page.frameAttached', { frameId: 'late', parentFrameId: 'root' });
    const before = rig.fixture.calls.length;
    assertMoved(await rig.send(method, params, lease), 'not-dispatched');
    assert.equal(rig.fixture.calls.length, before);
  });
}

test('frames lease: a different root loader, a malformed pair or an unissued revision is refused before any send', async (t) => {
  const rig = await leaseRig(t);
  const lease = await rig.lease();
  for (const framesLease of [
    { ...lease, rootLoaderId: 'other-document' },
    { ...lease, framesRevision: lease.framesRevision + 1 },
    { framesRevision: String(lease.framesRevision), rootLoaderId: lease.rootLoaderId },
    { framesRevision: lease.framesRevision },
    { framesRevision: null, rootLoaderId: null },
  ]) {
    const before = rig.fixture.calls.length;
    assertMoved(await rig.send('Page.captureScreenshot', {}, framesLease), 'not-dispatched');
    assert.equal(rig.fixture.calls.length, before);
  }
});

test('frames lease: a revision change while the capture is in flight withholds the result', async (t) => {
  const rig = await leaseRig(t);
  const lease = await rig.lease();
  rig.hooks.set('Page.captureScreenshot', () =>
    rig.fixture.emit('Page.frameAttached', { frameId: 'late', parentFrameId: 'root' })
  );
  const reply = await rig.send('Page.captureScreenshot', { format: 'png' }, lease);
  assertMoved(reply, 'result-withheld');
  assert.equal(rig.sent('Page.captureScreenshot'), 1);
  assert.doesNotMatch(JSON.stringify(rig.fixture.messages), /c2hvdA==/);
});

test('frames lease: a tree change with no event while the capture is in flight withholds the result', async (t) => {
  const rig = await leaseRig(t);
  const lease = await rig.lease();
  rig.hooks.set('Page.captureScreenshot', () => {
    rig.native[1].documentId = 'native-child-replaced';
  });
  assertMoved(
    await rig.send('Page.captureScreenshot', { format: 'png' }, lease),
    'result-withheld'
  );
  assert.equal(rig.sent('Page.captureScreenshot'), 1);
  assert.notEqual((await rig.lease()).framesRevision, lease.framesRevision);
});

test('frames lease: a revision change after the result settles but before publication withholds it', async (t) => {
  const rig = await leaseRig(t);
  const lease = await rig.lease();
  const get = rig.fixture.api.tabs.get;
  let armed = false;
  rig.hooks.set('Page.captureScreenshot', () => {
    armed = true;
  });
  rig.fixture.api.tabs.get = async (...args) => {
    const tab = await get(...args);
    if (armed && rig.sent('Page.captureScreenshot') === 1 && rig.hooks.size === 0) {
      armed = false;
      rig.c.framesMoved(11, rig.tab);
    }
    return tab;
  };
  const reply = await rig.send('Page.captureScreenshot', { format: 'png' }, lease);
  assertMoved(reply, 'result-withheld');
  assert.equal(rig.sent('Page.captureScreenshot'), 1);
});

test('frames lease: a withheld layer snapshot is released and never usable with a later lease', async (t) => {
  const rig = await leaseRig(t);
  const lease = await rig.lease();
  rig.hooks.set('LayerTree.makeSnapshot', () => {
    rig.native[1].documentId = 'native-child-replaced';
  });
  assertMoved(await rig.send('LayerTree.makeSnapshot', { layerId: '1' }, lease), 'result-withheld');
  assert.equal(rig.sent('LayerTree.makeSnapshot'), 1);
  await rig.settle();
  assert.deepEqual(
    rig.fixture.calls.filter((call) => call.method === 'LayerTree.releaseSnapshot').at(-1)?.params,
    { snapshotId: 'layer-snapshot' }
  );
  const fresh = await rig.lease();
  const before = rig.fixture.calls.length;
  assertMoved(
    await rig.send('LayerTree.replaySnapshot', { snapshotId: 'layer-snapshot' }, fresh),
    'not-dispatched'
  );
  assertMoved(
    await rig.send('LayerTree.profileSnapshot', { snapshotId: 'layer-snapshot' }),
    'not-dispatched'
  );
  assert.equal(rig.fixture.calls.length, before);
});

test('frames lease: a withheld PDF stream is closed and cannot be read', async (t) => {
  const rig = await leaseRig(t);
  const lease = await rig.lease();
  rig.hooks.set('Page.printToPDF', () =>
    rig.fixture.emit('Page.frameAttached', { frameId: 'late', parentFrameId: 'root' })
  );
  assertMoved(
    await rig.send('Page.printToPDF', { transferMode: 'ReturnAsStream' }, lease),
    'result-withheld'
  );
  await rig.settle();
  assert.deepEqual(rig.fixture.calls.filter((call) => call.method === 'IO.close').at(-1)?.params, {
    handle: 'pdf-stream',
  });
  const read = await rig.send('IO.read', { handle: 'pdf-stream' });
  assert.ok(read.error);
  assert.equal(rig.sent('IO.read'), 0);
});

test('frames lease: DOM, DOMSnapshot and Accessibility ignore the argument, and beginFrame only applies with a screenshot', async (t) => {
  const rig = await leaseRig(t);
  const lease = await rig.lease();
  await rig.fixture.emit('Page.frameAttached', { frameId: 'late', parentFrameId: 'root' });
  for (const method of [
    'DOM.getDocument',
    'DOMSnapshot.captureSnapshot',
    'Accessibility.getFullAXTree',
    'HeadlessExperimental.beginFrame',
    'Runtime.addBinding',
  ]) {
    const reply = await rig.send(method, {}, lease);
    assert.notEqual(reply.error, MOVED, method);
    assert.equal('framesLeaseStage' in reply, false, method);
  }
});

test('frames lease: lifecycle events that keep the tree leave the revision in place', async (t) => {
  const rig = await leaseRig(t);
  const lease = await rig.lease();
  for (const name of ['onDOMContentLoaded', 'onCompleted'])
    await rig.fixture.api.webNavigation[name].emit({ tabId: 11, frameId: 0 });
  assert.equal((await rig.lease()).framesRevision, lease.framesRevision);
  const reply = await rig.send('Page.captureScreenshot', {}, lease);
  assert.deepEqual(reply.result, REPLIES['Page.captureScreenshot']);
});

test('frames lease: a lifecycle event around a tree change still refuses the old pair', async (t) => {
  const rig = await leaseRig(t);
  const lease = await rig.lease();
  rig.native[1].documentId = 'native-child-replaced';
  await rig.fixture.api.webNavigation.onCompleted.emit({ tabId: 11, frameId: 1 });
  assertMoved(await rig.send('Page.captureScreenshot', {}, lease), 'not-dispatched');
  assert.equal(rig.sent('Page.captureScreenshot'), 0);
});

const silent = [
  [
    'a cross-process iframe attaching',
    (rig) =>
      rig.fixture.emit('Target.attachedToTarget', {
        sessionId: 'oopif-session',
        targetInfo: { targetId: 'oopif', type: 'iframe', url: 'https://other.test/' },
        waitingForDebugger: false,
      }),
  ],
  [
    'a protected cross-process iframe attaching',
    (rig) =>
      rig.fixture.emit('Target.attachedToTarget', {
        sessionId: 'vault-session',
        targetInfo: { targetId: 'vault', type: 'iframe', url: 'https://vault.sliccy.ai/' },
        waitingForDebugger: false,
      }),
  ],
  [
    'a cross-process iframe detaching',
    async (rig) => {
      rig.tab.debuggerChildren.add('oopif-session');
      rig.tab.debuggerChildInfo.set('oopif-session', { target: 'oopif', type: 'iframe' });
      await rig.fixture.emit('Target.detachedFromTarget', {
        sessionId: 'oopif-session',
        targetId: 'oopif',
      });
    },
  ],
  [
    'a frame event on a nested debugger session',
    (rig) =>
      rig.fixture.api.debugger.onEvent.emit(
        { tabId: 11, sessionId: 'nested-session' },
        'Page.frameAttached',
        { frameId: 'nested', parentFrameId: 'oopif' }
      ),
  ],
  [
    'a commit seen only by webNavigation',
    (rig) =>
      rig.fixture.api.webNavigation.onCommitted.emit({ tabId: 11, frameId: 1, url: CHILD.url }),
  ],
  [
    'a protected default context in a child frame',
    (rig) =>
      rig.fixture.emit('Runtime.executionContextCreated', {
        context: {
          id: 44,
          uniqueId: 'child-context',
          origin: 'https://vault.sliccy.ai',
          auxData: { isDefault: true, frameId: 'child' },
        },
      }),
  ],
  [
    'a native tree change with no event',
    (rig) => {
      rig.native[1].documentId = 'native-child-replaced';
    },
  ],
  [
    'a native frame removal with no event',
    (rig) => {
      rig.native.pop();
    },
  ],
];

for (const [label, change] of silent) {
  test(`frames lease: ${label} moves the revision`, async (t) => {
    const rig = await leaseRig(t);
    const lease = await rig.lease();
    await change(rig);
    assertMoved(await rig.send('Page.captureScreenshot', {}, lease), 'not-dispatched');
    assert.equal(rig.sent('Page.captureScreenshot'), 0);
  });
}

test('frames lease: a second frames read over a changed native tree moves the revision', async (t) => {
  const rig = await leaseRig(t);
  const lease = await rig.lease();
  rig.native[1].documentId = 'native-child-replaced';
  const next = await rig.lease();
  assert.notEqual(next.framesRevision, lease.framesRevision);
  assertMoved(await rig.send('Page.captureScreenshot', {}, lease), 'not-dispatched');
  assert.deepEqual(
    (await rig.send('Page.captureScreenshot', {}, next)).result,
    REPLIES['Page.captureScreenshot']
  );
});

test('frames lease: a pending frames read confers nothing until it settles', async (t) => {
  const rig = await leaseRig(t);
  const lease = await rig.lease();
  await rig.fixture.emit('Page.frameAttached', { frameId: 'late', parentFrameId: 'root' });
  let release;
  rig.hooks.set(
    'getAllFrames',
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );
  const id = ++rig.next;
  rig.c.handle({ privateFrames: { id, tabId: 11 } });
  await new Promise(setImmediate);
  const current = { ...lease, framesRevision: rig.tab.framesRevision };
  rig.hooks.delete('getAllFrames');
  const before = rig.fixture.calls.length;
  const command = ++rig.next;
  rig.c.handle({
    id: command,
    method: 'Page.captureScreenshot',
    params: {},
    sessionId: rig.fixture.sessionId,
    framesLease: current,
  });
  await new Promise(setImmediate);
  assertMoved(
    rig.fixture.messages.find((message) => message.id === command),
    'not-dispatched'
  );
  assert.equal(rig.fixture.calls.length, before);
  release();
  await rig.c.settled();
  assert.ok(rig.fixture.messages.find((message) => message.privateFrames?.id === id));
});

test('frames lease: re-attaching the tab voids every earlier pair', async (t) => {
  const rig = await leaseRig(t);
  const lease = await rig.lease();
  await rig.send('Target.detachFromTarget', { sessionId: rig.fixture.sessionId });
  const sessionId = await rig.attach();
  await rig.fixture.emit('Page.frameAttached', { frameId: 'child', parentFrameId: 'root' });
  await rig.fixture.emit('Page.frameNavigated', { frame: { ...CHILD } });
  const before = rig.fixture.calls.length;
  assertMoved(await rig.send('Page.captureScreenshot', {}, lease, sessionId), 'not-dispatched');
  assert.equal(rig.fixture.calls.length, before);
  const fresh = await rig.lease();
  assert.ok(fresh.framesRevision > lease.framesRevision);
});

test('frames lease: a pair never matches on another connection or a later worker lifetime', async (t) => {
  const first = await leaseRig(t);
  const lease = await first.lease();
  const second = await leaseRig(t);
  const other = await second.lease();
  assert.ok(other.framesRevision > lease.framesRevision);
  assertMoved(await second.send('Page.captureScreenshot', {}, lease), 'not-dispatched');
  const { listen } = await import(`../../extension/cdp.js?lifetime=${Date.now()}`);
  const restarted = await leaseRig(t, listen);
  const later = await restarted.lease();
  assert.ok(later.framesRevision > other.framesRevision);
  assertMoved(await restarted.send('Page.captureScreenshot', {}, other), 'not-dispatched');
  assertMoved(await restarted.send('Page.captureScreenshot', {}, lease), 'not-dispatched');
});

test('frames lease: a session attached after the frames read, or one that lost a subscription, is refused', async (t) => {
  const rig = await leaseRig(t);
  await rig.send('Page.enable');
  const lease = await rig.lease();
  const late = await rig.attach();
  assertMoved(await rig.send('Page.captureScreenshot', {}, lease, late), 'not-dispatched');
  assert.deepEqual(
    (await rig.send('Page.captureScreenshot', {}, lease)).result,
    REPLIES['Page.captureScreenshot']
  );
  await rig.send('Page.disable');
  assertMoved(await rig.send('Page.captureScreenshot', {}, lease), 'not-dispatched');
  assert.equal(rig.sent('Page.captureScreenshot'), 1);
  for (const [method, params] of [
    ['Page.setLifecycleEventsEnabled', { enabled: true }],
    ['Runtime.enable', {}],
  ])
    await rig.send(method, params, undefined, late);
  for (const [method, params] of [
    ['Page.setLifecycleEventsEnabled', { enabled: false }],
    ['Runtime.disable', {}],
  ]) {
    const current = await rig.lease();
    assert.deepEqual(
      (await rig.send('Page.captureScreenshot', {}, current, late)).result,
      REPLIES['Page.captureScreenshot']
    );
    await rig.send(method, params, undefined, late);
    assertMoved(await rig.send('Page.captureScreenshot', {}, current, late), 'not-dispatched');
  }
});

function frame(token) {
  return { data: 'ZnJhbWU=', metadata: { timestamp: token }, sessionId: token };
}

function casts(rig, from = 0) {
  return rig.fixture.messages
    .slice(from)
    .filter(
      (message) => message.method === 'Page.screencastFrame' || message.method?.startsWith('slicc.')
    );
}

test('frames lease: a leased cast ends with one notification, withheld frames and one stale answer', async (t) => {
  const rig = await leaseRig(t);
  await rig.send('Page.enable');
  const lease = await rig.lease();
  const started = await rig.send('Page.startScreencast', { format: 'jpeg' }, lease);
  assert.deepEqual(started.result, {});
  const mark = rig.fixture.messages.length;
  await rig.fixture.emit('Page.screencastFrame', frame(1));
  assert.deepEqual(
    casts(rig, mark).map((message) => message.params.sessionId),
    [1]
  );
  assert.deepEqual((await rig.send('Page.screencastFrameAck', { sessionId: 1 })).result, {});
  await rig.fixture.emit('Page.screencastFrame', frame(2));
  const stops = rig.sent('Page.stopScreencast');
  await rig.fixture.emit('Page.frameAttached', { frameId: 'late', parentFrameId: 'root' });
  await rig.fixture.emit('Page.screencastFrame', frame(3));
  await rig.settle();
  const lost = rig.fixture.messages.filter((message) => message.method === 'slicc.framesLeaseLost');
  assert.deepEqual(lost, [
    {
      method: 'slicc.framesLeaseLost',
      params: { sessionId: rig.fixture.sessionId },
      sessionId: rig.fixture.sessionId,
    },
  ]);
  assert.deepEqual(
    casts(rig, mark)
      .filter((message) => message.method === 'Page.screencastFrame')
      .map((message) => message.params.sessionId),
    [1, 2]
  );
  assert.equal(rig.sent('Page.stopScreencast'), stops + 1);
  const acks = rig.sent('Page.screencastFrameAck');
  assertMoved(await rig.send('Page.screencastFrameAck', { sessionId: 2 }), 'not-dispatched');
  assertMoved(await rig.send('Page.screencastFrameAck', { sessionId: 3 }), 'not-dispatched');
  assert.equal(rig.sent('Page.screencastFrameAck'), acks);
  assert.deepEqual((await rig.send('Page.stopScreencast')).result, {});
  const restarts = rig.sent('Page.startScreencast');
  assert.deepEqual((await rig.send('Page.startScreencast', { format: 'jpeg' })).result, {});
  assert.equal(rig.sent('Page.startScreencast'), restarts + 1);
  const again = rig.fixture.messages.length;
  await rig.fixture.emit('Page.screencastFrame', frame(4));
  assert.deepEqual(
    casts(rig, again).map((message) => message.params.sessionId),
    [4]
  );
  assert.deepEqual((await rig.send('Page.screencastFrameAck', { sessionId: 4 })).result, {});
  assertMoved(await rig.send('Page.screencastFrameAck', { sessionId: 2 }), 'not-dispatched');
  assert.equal(rig.sent('Page.screencastFrameAck'), acks + 1);
  assert.equal(
    rig.fixture.messages.filter((message) => message.method === 'slicc.framesLeaseLost').length,
    1
  );
});

test('frames lease: the next stop of a lost cast answers with the error and leaves the native cast alone', async (t) => {
  const rig = await leaseRig(t);
  await rig.send('Page.enable');
  const lease = await rig.lease();
  await rig.send('Page.startScreencast', { format: 'jpeg' }, lease);
  rig.native[1].documentId = 'native-child-replaced';
  await rig.fixture.emit('Page.screencastFrame', frame(9));
  await rig.settle();
  assert.equal(
    rig.fixture.messages.filter((message) => message.method === 'Page.screencastFrame').length,
    0
  );
  assert.equal(
    rig.fixture.messages.filter((message) => message.method === 'slicc.framesLeaseLost').length,
    1
  );
  const stops = rig.sent('Page.stopScreencast');
  assertMoved(await rig.send('Page.stopScreencast'), 'not-dispatched');
  assert.equal(rig.sent('Page.stopScreencast'), stops);
  assert.deepEqual((await rig.send('Page.stopScreencast')).result, {});
});

test("frames lease: a leased cast replaced by another session's cast is not stopped or reported", async (t) => {
  const rig = await leaseRig(t);
  await rig.send('Page.enable');
  const lease = await rig.lease();
  await rig.send('Page.startScreencast', { format: 'jpeg' }, lease);
  const other = await rig.attach();
  await rig.send('Page.enable', {}, undefined, other);
  assert.deepEqual(
    (await rig.send('Page.startScreencast', { format: 'png' }, undefined, other)).result,
    {}
  );
  const stops = rig.sent('Page.stopScreencast');
  await rig.fixture.emit('Page.frameAttached', { frameId: 'late', parentFrameId: 'root' });
  await rig.settle();
  assert.equal(rig.sent('Page.stopScreencast'), stops);
  assert.equal(
    rig.fixture.messages.filter((message) => message.method === 'slicc.framesLeaseLost').length,
    0
  );
  const mark = rig.fixture.messages.length;
  await rig.fixture.emit('Page.screencastFrame', frame(5));
  assert.equal(
    rig.fixture.messages.slice(mark).filter((message) => message.method === 'Page.screencastFrame')
      .length,
    2
  );
});

test('frames lease: a frame queued across a revision change is withheld', async (t) => {
  const rig = await leaseRig(t);
  await rig.send('Page.enable');
  const lease = await rig.lease();
  await rig.send('Page.startScreencast', { format: 'jpeg' }, lease);
  let reads = 0;
  rig.hooks.set('getAllFrames', async () => {
    if (++reads === 2)
      await rig.fixture.emit('Page.frameAttached', { frameId: 'late', parentFrameId: 'root' });
  });
  await rig.fixture.emit('Page.screencastFrame', frame(6));
  await rig.settle();
  assert.ok(reads >= 2);
  assert.equal(
    rig.fixture.messages.filter((message) => message.method === 'Page.screencastFrame').length,
    0
  );
  assertMoved(await rig.send('Page.screencastFrameAck', { sessionId: 6 }), 'not-dispatched');
});

test('frames lease: a leased cast whose start is withheld is stopped without a notification', async (t) => {
  const rig = await leaseRig(t);
  await rig.send('Page.enable');
  const lease = await rig.lease();
  const stops = rig.sent('Page.stopScreencast');
  rig.hooks.set('Page.startScreencast', () =>
    rig.fixture.emit('Page.frameAttached', { frameId: 'late', parentFrameId: 'root' })
  );
  assertMoved(await rig.send('Page.startScreencast', { format: 'jpeg' }, lease), 'result-withheld');
  await rig.fixture.emit('Page.screencastFrame', frame(7));
  await rig.settle();
  assert.equal(rig.sent('Page.stopScreencast'), stops + 1);
  assert.equal(
    rig.fixture.messages.filter(
      (message) =>
        message.method === 'Page.screencastFrame' || message.method === 'slicc.framesLeaseLost'
    ).length,
    0
  );
  const restarts = rig.sent('Page.startScreencast');
  assert.deepEqual(
    (await rig.send('Page.startScreencast', { format: 'jpeg' }, await rig.lease())).result,
    {}
  );
  assert.equal(rig.sent('Page.startScreencast'), restarts + 1);
});

async function pageApi() {
  const sent = [];
  let port;
  const page = vm.createContext({
    __sliccSeven: { allowed: true, version: '7.10.1' },
    location: { hostname: 'seven.sliccy.ai', origin: 'https://seven.sliccy.ai' },
    origin: 'https://seven.sliccy.ai',
    MessageChannel: class {
      constructor() {
        this.port1 = port = { postMessage: (value) => sent.push(value) };
        this.port2 = {};
      }
    },
    postMessage() {},
  });
  const source = new URL('../../extension/page.js', import.meta.url);
  vm.runInContext(await readFile(source, 'utf8'), page, { filename: fileURLToPath(source) });
  return { api: page.sliccExtension, sent, reply: (data) => port.onmessage({ data }) };
}

test('frames lease: the page API carries the marker, the optional argument and the stage', async () => {
  const { api, sent, reply } = await pageApi();
  assert.equal(api.cdp.framesLease, 1);
  const plain = api.cdp.send('Page.captureScreenshot', {}, 's');
  assert.equal('framesLease' in sent.at(-1).cdp, false);
  reply({ cdp: { id: sent.at(-1).cdp.id, result: { data: 'AA==' } } });
  assert.deepEqual({ ...(await plain) }, { data: 'AA==' });
  const leased = api.cdp.send('Page.captureScreenshot', {}, 's', {
    framesRevision: 7,
    rootLoaderId: 'loader',
    extra: 'ignored',
  });
  assert.deepEqual(
    { ...sent.at(-1).cdp.framesLease },
    { framesRevision: 7, rootLoaderId: 'loader' }
  );
  reply({
    cdp: { id: sent.at(-1).cdp.id, error: MOVED, framesLeaseStage: 'result-withheld' },
  });
  const error = await leased.catch((caught) => caught);
  assert.equal(error.message, MOVED);
  assert.equal(error.framesLeaseStage, 'result-withheld');
  const odd = api.cdp.send('Page.captureScreenshot', {}, 's', { framesRevision: '7' });
  assert.deepEqual(
    { ...sent.at(-1).cdp.framesLease },
    { framesRevision: null, rootLoaderId: null }
  );
  reply({ cdp: { id: sent.at(-1).cdp.id, error: 'other', framesLeaseStage: 'forged' } });
  const other = await odd.catch((caught) => caught);
  assert.equal(other.message, 'other');
  assert.equal('framesLeaseStage' in other, false);
});

test('frames lease: a frames read that overlaps a revision move is refused', async (t) => {
  const rig = await leaseRig(t);
  await rig.lease();
  rig.hooks.set('getAllFrames', () => {
    rig.hooks.delete('getAllFrames');
    rig.c.framesMoved(11, rig.tab);
  });
  await assert.rejects(rig.c.frames(11), /unsettled frame list/);
});

test('frames lease: an unreadable native frame list refuses without dispatching', async (t) => {
  const rig = await leaseRig(t);
  const lease = await rig.lease();
  let reads = 0;
  let before = 0;
  await rig.send('Page.captureScreenshot', {});
  rig.hooks.set('getAllFrames', () => {
    reads += 1;
    if (rig.sent('Page.captureScreenshot') === 1) before = reads;
  });
  await rig.send('Page.captureScreenshot', {});
  reads = 0;
  rig.hooks.set('getAllFrames', () => {
    if (++reads === before + 1) throw new Error('no frames');
  });
  assertMoved(await rig.send('Page.captureScreenshot', {}, lease), 'not-dispatched');
  assert.equal(rig.sent('Page.captureScreenshot'), 2);
});

test('frames lease: a failed leased start keeps the earlier cast and reports the failure', async (t) => {
  const rig = await leaseRig(t);
  await rig.send('Page.enable');
  rig.hooks.set('Page.startScreencast', () => {
    throw new Error('cast failed');
  });
  const reply = await rig.send('Page.startScreencast', { format: 'jpeg' }, await rig.lease());
  assert.equal(reply.error, 'cast failed');
  assert.equal('framesLeaseStage' in reply, false);
  assert.equal(rig.tab.cast, undefined);
  rig.hooks.set('Page.captureSnapshot', () => {
    throw 'plain failure';
  });
  assert.equal(
    (await rig.send('Page.captureSnapshot', {}, await rig.lease())).error,
    'plain failure'
  );
});

test('frames lease: cleanup of a withheld snapshot and cast tolerates failing releases', async (t) => {
  const rig = await leaseRig(t);
  await rig.send('Page.enable');
  const rejecting = new Set(['LayerTree.releaseSnapshot', 'Page.stopScreencast']);
  const send = rig.fixture.api.debugger.sendCommand;
  rig.fixture.api.debugger.sendCommand = async (source, method, params) => {
    const result = await send(source, method, params);
    if (rejecting.has(method)) throw new Error('gone');
    return result;
  };
  rig.hooks.set('LayerTree.makeSnapshot', () => {
    rig.native[1].documentId = 'native-child-replaced';
  });
  assertMoved(
    await rig.send('LayerTree.makeSnapshot', { layerId: '1' }, await rig.lease()),
    'result-withheld'
  );
  await rig.send('Page.startScreencast', { format: 'jpeg' }, await rig.lease());
  await rig.fixture.emit('Page.frameAttached', { frameId: 'late', parentFrameId: 'root' });
  await rig.settle();
  assert.equal(rig.tab.castHalting, 0);
  assert.equal(rig.tab.wake.cast, false);
});

test('frames lease: a frame whose session lost a subscription during publication is withheld', async (t) => {
  const rig = await leaseRig(t);
  await rig.send('Page.enable');
  await rig.send('Page.startScreencast', { format: 'jpeg' }, await rig.lease());
  let reads = 0;
  rig.hooks.set('getAllFrames', () => {
    if (++reads === 2) rig.c.state.sessions.get(rig.fixture.sessionId).losses += 1;
  });
  await rig.fixture.emit('Page.screencastFrame', frame(8));
  await rig.settle();
  assert.equal(
    rig.fixture.messages.filter((message) => message.method === 'Page.screencastFrame').length,
    0
  );
  assert.equal(
    rig.fixture.messages.filter((message) => message.method === 'slicc.framesLeaseLost').length,
    1
  );
  assertMoved(await rig.send('Page.screencastFrameAck', { sessionId: 8 }), 'not-dispatched');
});

test("frames lease: after a lost cast, an acknowledgement of another session's current cast passes and an unknown one answers the error", async (t) => {
  const rig = await leaseRig(t);
  await rig.send('Page.enable');
  await rig.send('Page.startScreencast', { format: 'jpeg' }, await rig.lease());
  await rig.fixture.emit('Page.frameAttached', { frameId: 'late', parentFrameId: 'root' });
  await rig.settle();
  const other = await rig.attach();
  await rig.send('Page.enable', {}, undefined, other);
  await rig.send('Page.startScreencast', { format: 'png' }, undefined, other);
  await rig.fixture.emit('Page.screencastFrame', frame(20));
  const acks = rig.sent('Page.screencastFrameAck');
  assert.deepEqual((await rig.send('Page.screencastFrameAck', { sessionId: 20 })).result, {});
  assert.equal(rig.sent('Page.screencastFrameAck'), acks + 1);
  assertMoved(await rig.send('Page.screencastFrameAck', { sessionId: 21 }), 'not-dispatched');
  assert.deepEqual((await rig.send('Page.screencastFrameAck', { sessionId: 21 })).result, {});
  assert.equal(rig.sent('Page.screencastFrameAck'), acks + 2);
});
