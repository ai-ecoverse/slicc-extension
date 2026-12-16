import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { backend } from './fixtures/cdp-675-extension-backend.mjs';

const MOVED = 'slicc: refused: frames revision moved';
const OFF = 'slicc: refused: arrivals are not enabled';
const CHURN = 'slicc: refused: tab sessions changed';
const UNSETTLED = 'slicc: refused: unsettled frame list';
const UNISSUED = 'slicc: refused: proof not issued on this connection';
const GONE = 'slicc-extension: relay disconnected';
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
const OOPIF = {
  sessionId: 'oopif-session',
  targetInfo: { targetId: 'oopif', type: 'iframe', url: 'https://other.test/' },
  waitingForDebugger: false,
};

function request(id) {
  return {
    requestId: id,
    loaderId: 'ordinary-document',
    frameId: 'root',
    documentURL: ROOT.url,
    type: 'XHR',
    request: { url: `https://ordinary.test/${id}`, method: 'GET', headers: {} },
  };
}

function response(id) {
  return {
    requestId: id,
    loaderId: 'ordinary-document',
    frameId: 'root',
    type: 'XHR',
    response: { url: `https://ordinary.test/${id}`, status: 200, headers: {} },
  };
}

async function rig(t, { enable = true, open } = {}) {
  const fixture = await backend(open);
  t.after(fixture.close);
  const c = fixture.connection;
  const r = {
    fixture,
    c,
    next: 9000,
    native: [
      { frameId: 0, parentFrameId: -1, documentId: 'native-root', url: ROOT.url },
      { frameId: 1, parentFrameId: 0, documentId: 'native-child', url: CHILD.url },
    ],
    hooks: new Map(),
    get tab() {
      return c.tabState(11);
    },
    get messages() {
      return fixture.messages;
    },
    mark() {
      return fixture.messages.length;
    },
    since(mark) {
      return fixture.messages.slice(mark);
    },
    async enable() {
      const id = ++r.next;
      c.handle({ privateArrivals: { id } });
      return fixture.messages.find((message) => message.privateArrivals?.id === id).privateArrivals;
    },
    fence(tabId, proof) {
      const id = ++r.next;
      c.handle({ privateFence: { id, tabId, ...proof } });
      return fixture.messages.find((message) => message.privateFence?.id === id).privateFence;
    },
    async inventory() {
      const id = ++r.next;
      c.handle({ privateFrames: { id, tabId: 11 } });
      await c.settled();
      return fixture.messages.find((message) => message.privateFrames?.id === id).privateFrames;
    },
    async proof() {
      const reply = await r.inventory();
      assert.equal(reply.error, undefined);
      return { framesRevision: reply.result.revision, rootLoaderId: reply.result.rootLoaderId };
    },
    async send(method, params = {}, sessionId = fixture.sessionId) {
      const id = ++r.next;
      c.handle({ id, method, params, sessionId });
      await c.settled();
      return fixture.messages.find((message) => message.id === id);
    },
    async attach(targetId = '11') {
      const id = ++r.next;
      c.handle({ id, method: 'Target.attachToTarget', params: { targetId, flatten: true } });
      await c.settled();
      return fixture.messages.find((message) => message.id === id).result?.sessionId;
    },
    async detach(sessionId) {
      const id = ++r.next;
      c.handle({ id, method: 'Target.detachFromTarget', params: { sessionId } });
      await c.settled();
    },
    async settle() {
      for (let i = 0; i < 5; i++) await new Promise(setImmediate);
      await c.settled();
    },
  };
  fixture.api.webNavigation.getAllFrames = async () => {
    await r.hooks.get('getAllFrames')?.();
    return structuredClone(r.native);
  };
  const send = fixture.api.debugger.sendCommand;
  fixture.api.debugger.sendCommand = async (source, method, params) => {
    const result = await send(source, method, params);
    if (method === 'Page.getFrameTree' && !source?.sessionId) {
      const hook = r.hooks.get('Page.getFrameTree');
      if (hook) {
        r.hooks.delete('Page.getFrameTree');
        await hook();
      }
      return { frameTree: { frame: { ...ROOT }, childFrames: [{ frame: { ...CHILD } }] } };
    }
    return result;
  };
  await fixture.emit('Page.frameAttached', { frameId: 'child', parentFrameId: 'root' });
  await fixture.emit('Page.frameNavigated', { frame: { ...CHILD } });
  if (enable) await r.enable();
  else r.next += 1;
  return r;
}

function wrapped(messages) {
  return messages.filter((message) => message.privateArrival).map((m) => m.privateArrival);
}

function arrived(messages, method) {
  return wrapped(messages).filter(({ event }) => event.method === method);
}

function moves(messages) {
  return messages.filter((message) => message.privateMoved).map((m) => m.privateMoved);
}

test('arrivals: an event that arrives and is published under a settled placement is fresh and names the inventory', async (t) => {
  const r = await rig(t);
  const proof = await r.proof();
  const w0 = r.fence(11, proof).result;
  const mark = r.mark();
  await r.fixture.emit('Network.requestWillBeSent', request('live'));
  const [{ arrival, event }] = arrived(r.since(mark), 'Network.requestWillBeSent');
  assert.equal(event.params.requestId, 'live');
  assert.equal(arrival.fresh, true);
  assert.equal(arrival.framesRevision, proof.framesRevision);
  assert.equal(arrival.rootLoaderId, proof.rootLoaderId);
  assert.ok(arrival.ingress > w0.ingress);
  assert.ok(w0.ingress > proof.framesRevision);
});

test('arrivals: a fence reply published before the ingress leaves the event fresh', async (t) => {
  const r = await rig(t);
  const proof = await r.proof();
  r.fence(11, proof);
  const mark = r.mark();
  await r.fixture.emit('Network.requestWillBeSent', request('after-fence'));
  assert.equal(arrived(r.since(mark), 'Network.requestWillBeSent')[0].arrival.fresh, true);
});

test('arrivals: a fence reply published between ingress and publication makes the event stale', async (t) => {
  const r = await rig(t);
  const proof = await r.proof();
  let w;
  const route = r.c.routeEvent.bind(r.c);
  r.c.routeEvent = async (...args) => {
    r.c.routeEvent = route;
    await Promise.resolve();
    w = r.fence(11, proof).result;
    return route(...args);
  };
  const mark = r.mark();
  await r.fixture.emit('Network.requestWillBeSent', request('overtaken'));
  const [{ arrival }] = arrived(r.since(mark), 'Network.requestWillBeSent');
  assert.equal(arrival.fresh, false);
  assert.equal(arrival.framesRevision, proof.framesRevision);
  assert.ok(arrival.ingress < w.ingress);
});

test('arrivals: an inventory reply published between ingress and publication makes the event stale', async (t) => {
  const r = await rig(t);
  await r.proof();
  const route = r.c.routeEvent.bind(r.c);
  let inventory;
  r.c.routeEvent = async (...args) => {
    r.c.routeEvent = route;
    inventory = await r.inventory();
    return route(...args);
  };
  const mark = r.mark();
  await r.fixture.emit('Network.requestWillBeSent', request('inventoried'));
  await r.settle();
  assert.equal(inventory.error, undefined);
  const [{ arrival }] = arrived(r.since(mark), 'Network.requestWillBeSent');
  assert.equal(arrival.fresh, false);
  assert.equal(arrival.framesRevision, inventory.result.revision);
});

test('arrivals: an event ingressed before the first fence is not eligible even at an unchanged revision', async (t) => {
  const r = await rig(t);
  const proof = await r.proof();
  const mark = r.mark();
  await r.fixture.emit('Network.requestWillBeSent', request('early'));
  await r.fixture.emit('Network.responseReceivedExtraInfo', {
    requestId: 'early',
    headers: {},
    statusCode: 200,
  });
  const w0 = r.fence(11, proof).result;
  await r.fixture.emit('Network.responseReceived', response('early'));
  const early = arrived(r.since(mark), 'Network.requestWillBeSent')[0].arrival;
  assert.equal(early.fresh, true);
  assert.ok(early.ingress < w0.ingress);
  const extra = arrived(r.since(mark), 'Network.responseReceivedExtraInfo')[0].arrival;
  assert.equal(extra.fresh, false);
  assert.equal(extra.framesRevision, w0.framesRevision);
  assert.ok(extra.ingress < w0.ingress);
  const live = arrived(r.since(mark), 'Network.responseReceived')[0].arrival;
  assert.equal(live.fresh, true);
  assert.ok(live.ingress > w0.ingress);
  assert.equal(r.tab.framesRevision, proof.framesRevision);
});

test('arrivals: held ExtraInfo released at an unchanged revision is stale and keeps its ingress', async (t) => {
  const r = await rig(t);
  const proof = await r.proof();
  const mark = r.mark();
  await r.fixture.emit('Network.requestWillBeSent', request('held'));
  await r.fixture.emit('Network.responseReceivedExtraInfo', {
    requestId: 'held',
    headers: {},
    statusCode: 200,
  });
  assert.equal(arrived(r.since(mark), 'Network.responseReceivedExtraInfo').length, 0);
  await r.fixture.emit('Network.responseReceived', response('held'));
  const out = wrapped(r.since(mark));
  const order = out.map(({ event }) => event.method);
  assert.deepEqual(order, [
    'Network.requestWillBeSent',
    'Network.responseReceived',
    'Network.responseReceivedExtraInfo',
  ]);
  const [sent, received, extra] = out.map(({ arrival }) => arrival);
  assert.equal(received.fresh, true);
  assert.equal(extra.fresh, false);
  assert.equal(extra.framesRevision, proof.framesRevision);
  assert.ok(sent.ingress < extra.ingress && extra.ingress < received.ingress);
});

test('arrivals: a Fetch pause handed to the next owner at an unchanged revision is stale', async (t) => {
  const r = await rig(t);
  const second = await r.attach();
  for (const sessionId of [r.fixture.sessionId, second])
    await r.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId);
  const proof = await r.proof();
  const mark = r.mark();
  await r.fixture.emit('Fetch.requestPaused', {
    requestId: 'paused',
    request: { url: 'https://ordinary.test/paused', method: 'GET', headers: {} },
    frameId: 'root',
    resourceType: 'XHR',
    networkId: 'paused-net',
  });
  await r.settle();
  const first = arrived(r.since(mark), 'Fetch.requestPaused');
  assert.equal(first.length, 1);
  assert.equal(first[0].event.sessionId, second);
  assert.equal(first[0].arrival.fresh, true);
  await r.send('Fetch.continueRequest', { requestId: 'paused' }, second);
  const both = arrived(r.since(mark), 'Fetch.requestPaused');
  assert.equal(both.length, 2);
  assert.equal(both[1].event.sessionId, r.fixture.sessionId);
  assert.deepEqual(both[1].event.params, { ...both[0].event.params, requestId: 'paused~1' });
  assert.equal(both[1].arrival.fresh, false);
  assert.equal(both[1].arrival.ingress, both[0].arrival.ingress);
  assert.equal(both[1].arrival.framesRevision, proof.framesRevision);
  assert.equal(r.tab.framesRevision, proof.framesRevision);
});

test('arrivals: a realm replayed by replayMissed is stale', async (t) => {
  const r = await rig(t);
  await r.send('Runtime.enable');
  await r.proof();
  r.tab.runtime.set(r.fixture.sessionId, new WeakSet());
  r.tab.missedRealms = true;
  const mark = r.mark();
  await r.c.replayMissed(11, r.tab);
  const replayed = arrived(r.since(mark), 'Runtime.executionContextCreated');
  assert.ok(replayed.length > 0);
  for (const { arrival } of replayed) {
    assert.equal(arrival.fresh, false);
    assert.equal(arrival.ingress, null);
  }
});

test('arrivals: an event that arrives while a frame is still loading is stale', async (t) => {
  const r = await rig(t);
  const proof = await r.proof();
  await r.fixture.emit('Page.frameStartedLoading', { frameId: 'child' });
  assert.ok(r.tab.pendingFrames.size > 0);
  const mark = r.mark();
  await r.fixture.emit('Network.requestWillBeSent', request('loading'));
  const [{ arrival }] = arrived(r.since(mark), 'Network.requestWillBeSent');
  assert.equal(arrival.fresh, false);
  assert.equal(arrival.framesRevision, proof.framesRevision);
  assert.equal(r.fence(11, proof).error, UNSETTLED);
});

for (const [label, change] of [
  ['a cross-process iframe attaching', (r) => r.fixture.emit('Target.attachedToTarget', OOPIF)],
  [
    'a cross-process iframe detaching',
    async (r) => {
      r.tab.debuggerChildren.add('gone-session');
      r.tab.debuggerChildInfo.set('gone-session', { target: 'gone', type: 'iframe' });
      await r.fixture.emit('Target.detachedFromTarget', {
        sessionId: 'gone-session',
        targetId: 'gone',
      });
    },
  ],
  [
    'a frame attaching',
    (r) => r.fixture.emit('Page.frameAttached', { frameId: 'late', parentFrameId: 'root' }),
  ],
  [
    'a commit seen only by webNavigation',
    (r) => r.fixture.api.webNavigation.onCommitted.emit({ tabId: 11, frameId: 1, url: CHILD.url }),
  ],
]) {
  test(`arrivals: ${label} after the fence publishes a moved record before any new-state event`, async (t) => {
    const r = await rig(t);
    const proof = await r.proof();
    const w0 = r.fence(11, proof).result;
    const mark = r.mark();
    await change(r);
    await r.fixture.emit('Network.requestWillBeSent', request('after-move'));
    const after = r.since(mark);
    const at = after.findIndex((message) => message.privateMoved);
    assert.ok(at >= 0);
    const moved = after[at].privateMoved;
    assert.equal(moved.tabId, 11);
    assert.equal(moved.lost, false);
    assert.ok(moved.framesRevision > proof.framesRevision);
    assert.ok(moved.ingress > moved.framesRevision && moved.ingress > w0.ingress);
    assert.ok(after.slice(0, at).every((message) => !message.privateArrival));
    const [{ arrival }] = arrived(after, 'Network.requestWillBeSent');
    assert.notEqual(arrival.framesRevision, proof.framesRevision);
    assert.equal(arrival.framesRevision, r.tab.framesRevision);
    assert.ok(arrival.ingress > moved.ingress);
    assert.equal(r.fence(11, proof).error, MOVED);
  });
}

test('arrivals: a move the worker observed before the client read the record rejects the final fence', async (t) => {
  const r = await rig(t);
  const proof = await r.proof();
  r.fence(11, proof);
  const mark = r.mark();
  await r.fixture.emit('Page.frameAttached', { frameId: 'late', parentFrameId: 'root' });
  const final = r.fence(11, proof);
  assert.equal(final.error, MOVED);
  const after = r.since(mark);
  assert.ok(after.findIndex((m) => m.privateMoved) < after.findIndex((m) => m.privateFence));
});

test('arrivals: a repeated fence with no change succeeds and bounds only later events', async (t) => {
  const r = await rig(t);
  const proof = await r.proof();
  const w0 = r.fence(11, proof).result;
  const mark = r.mark();
  await r.fixture.emit('Network.requestWillBeSent', request('between'));
  const final = r.fence(11, proof).result;
  await r.fixture.emit('Network.requestWillBeSent', request('later'));
  const [between, later] = arrived(r.since(mark), 'Network.requestWillBeSent').map(
    ({ arrival }) => arrival
  );
  assert.ok(w0.ingress < between.ingress && between.ingress < final.ingress);
  assert.ok(later.ingress > final.ingress);
  assert.equal(between.fresh, true);
  assert.equal(later.fresh, true);
});

test('arrivals: detach and a new attachment never reuse a revision and old proofs reject', async (t) => {
  const r = await rig(t);
  const proof = await r.proof();
  const old = r.fence(11, proof).result;
  const mark = r.mark();
  await r.detach(r.fixture.sessionId);
  const lost = moves(r.since(mark));
  assert.equal(lost.length, 1);
  assert.deepEqual(
    { ...lost[0], ingress: 0 },
    {
      tabId: 11,
      framesRevision: proof.framesRevision,
      ingress: 0,
      lost: true,
    }
  );
  assert.equal(r.fence(11, proof).error, MOVED);
  await r.attach();
  const fresh = await r.proof();
  assert.ok(fresh.framesRevision > old.ingress && fresh.framesRevision > lost[0].ingress);
  assert.equal(r.fence(11, proof).error, MOVED);
  assert.ok(r.fence(11, fresh).result.ingress > fresh.framesRevision);
});

test('arrivals: a debugger detach discards the tab and publishes a lost record', async (t) => {
  const r = await rig(t);
  const proof = await r.proof();
  const mark = r.mark();
  await r.fixture.api.debugger.onDetach.emit({ tabId: 11 }, 'target_closed');
  const after = r.since(mark);
  const at = after.findIndex((message) => message.privateMoved);
  assert.equal(after[at].privateMoved.lost, true);
  const detached = after.findIndex(
    (message) => message.privateArrival?.event.method === 'Target.detachedFromTarget'
  );
  assert.ok(at < detached);
  assert.equal(r.c.tabState(11), undefined);
  assert.equal(r.fence(11, proof).error, MOVED);
});

test('arrivals: a restarted worker module with a later clock never reuses a revision', async (t) => {
  const r = await rig(t);
  const proof = await r.proof();
  const old = r.fence(11, proof).result;
  await new Promise((resolve) => setTimeout(resolve, 5));
  const { listen } = await import(`../../extension/cdp.js?restart=${Date.now()}`);
  const restarted = await rig(t, { open: listen });
  const fresh = await restarted.proof();
  assert.ok(fresh.framesRevision > old.ingress);
  assert.equal(restarted.fence(11, proof).error, MOVED);
  assert.ok(restarted.fence(11, fresh).result.ingress > fresh.framesRevision);
});

test("arrivals: another tab's revision never fences this tab", async (t) => {
  const r = await rig(t);
  const proof = await r.proof();
  assert.equal(r.fence(12, proof).error, MOVED);
  assert.equal(r.fence(11, { ...proof, framesRevision: proof.framesRevision + 1 }).error, MOVED);
  assert.equal(r.fence(11, { ...proof, rootLoaderId: 'other-document' }).error, MOVED);
  assert.equal(r.fence(11, { rootLoaderId: proof.rootLoaderId }).error, MOVED);
});

test('arrivals: a session replaced under the same id between the first and final fence rejects the final fence', async (t) => {
  const r = await rig(t);
  const second = await r.attach();
  assert.notEqual(second, r.fixture.sessionId);
  const proof = await r.proof();
  const w0 = r.fence(11, proof).result;
  const mark = r.mark();
  await r.detach(r.fixture.sessionId);
  const reused = await r.attach();
  assert.equal(reused, r.fixture.sessionId);
  assert.equal(r.tab.framesRevision, proof.framesRevision);
  assert.equal(r.c.rootLoader(r.tab), proof.rootLoaderId);
  assert.equal(r.fence(11, { ...proof, since: w0.ingress }).error, CHURN);
  assert.ok(r.fence(11, proof).result);
  const after = r.since(mark);
  const records = moves(after);
  assert.equal(records.length, 2);
  for (const record of records) {
    assert.equal(record.lost, true);
    assert.equal(record.framesRevision, proof.framesRevision);
    assert.ok(record.ingress > w0.ingress);
  }
  const attached = after.findIndex(
    (message) => message.privateArrival?.event.method === 'Target.attachedToTarget'
  );
  assert.ok(after.findLastIndex((message) => message.privateMoved) < attached);
});

test('arrivals: with no session change since the first fence the final fence with since succeeds', async (t) => {
  const r = await rig(t);
  const proof = await r.proof();
  const w0 = r.fence(11, proof).result;
  await r.fixture.emit('Network.requestWillBeSent', request('quiet'));
  const final = r.fence(11, { ...proof, since: w0.ingress });
  assert.equal(final.error, undefined);
  assert.ok(final.result.ingress > w0.ingress);
  assert.equal(r.fence(11, { ...proof, since: 'later' }).error, CHURN);
});

test("arrivals: another tab's session churn does not affect this tab's fence", async (t) => {
  const r = await rig(t);
  const proof = await r.proof();
  const w0 = r.fence(11, proof).result;
  r.c.state.tabs.set(12, { ...r.tab, sessions: new Set() });
  r.c.sessionsChanged(12, r.c.tabState(12));
  assert.ok(r.c.tabState(12).sessionChange > w0.ingress);
  assert.equal(r.fence(11, { ...proof, since: w0.ingress }).error, undefined);
});

test('arrivals: a connection that did not enable them sees today’s messages and its fence rejects', async (t) => {
  const plain = await rig(t, { enable: false });
  const opted = await rig(t);
  const run = async (r) => {
    const mark = r.mark();
    const second = await r.attach();
    await r.fixture.emit('Network.requestWillBeSent', request('same'));
    await r.fixture.emit('Network.responseReceivedExtraInfo', {
      requestId: 'same',
      headers: {},
      statusCode: 200,
    });
    await r.fixture.emit('Network.responseReceived', response('same'));
    await r.fixture.emit('Target.attachedToTarget', OOPIF);
    await r.detach(second);
    return r.since(mark);
  };
  const proof = await plain.proof();
  await opted.proof();
  const before = await run(plain);
  const after = await run(opted);
  const keys = ['privateArrival', 'privateMoved', 'privateArrivals', 'privateFence'];
  assert.ok(before.every((message) => keys.every((key) => !(key in message))));
  const unwrapped = after
    .filter((message) => !message.privateMoved)
    .map((message) => message.privateArrival?.event ?? message);
  assert.deepEqual(unwrapped, before);
  assert.ok(before.some((message) => message.method === 'Network.responseReceivedExtraInfo'));
  const mark = plain.mark();
  assert.equal(plain.fence(11, proof).error, OFF);
  assert.equal(
    plain.since(mark).filter((message) => !message.privateFrames && !message.privateFence).length,
    0
  );
});

test('arrivals: an inventory whose placement moved while it was read is refused', async (t) => {
  const r = await rig(t);
  r.hooks.set('getAllFrames', () => {
    r.hooks.delete('getAllFrames');
    r.c.framesMoved(11, r.tab);
  });
  assert.equal((await r.inventory()).error, UNSETTLED);
});

test('arrivals: an inventory whose placement moved after it was built is refused at publication', async (t) => {
  const r = await rig(t);
  const frames = r.c.frames.bind(r.c);
  r.c.frames = async (...args) => {
    const result = await frames(...args);
    r.c.framesMoved(11, r.tab);
    return result;
  };
  const reply = await r.inventory();
  assert.equal(reply.error, UNSETTLED);
  assert.equal(reply.result, undefined);
  r.c.frames = frames;
  const current = await r.inventory();
  assert.equal(current.result.revision, r.tab.framesRevision);
});

test('arrivals: an inventory over a native tree that changed with no event is refused, never relabelled, and the next one is current', async (t) => {
  const r = await rig(t);
  const proof = await r.proof();
  r.native[1].documentId = 'native-child-replaced';
  const mark = r.mark();
  const refused = await r.inventory();
  assert.equal(refused.error, UNSETTLED);
  const [record] = moves(r.since(mark));
  assert.ok(record.framesRevision > proof.framesRevision);
  const next = await r.proof();
  assert.equal(next.framesRevision, record.framesRevision);
  assert.equal(r.fence(11, proof).error, MOVED);
  assert.ok(r.fence(11, next).result);
});

test('arrivals: the sanitized events of a redirect towards a protected origin are published on their live path', async (t) => {
  const r = await rig(t);
  const proof = await r.proof();
  const location = 'https://vault.sliccy.ai/private';
  const mark = r.mark();
  await r.fixture.emit('Network.requestWillBeSent', {
    ...request('hop'),
    request: { url: location, method: 'GET', headers: {} },
    redirectResponse: {
      url: 'https://ordinary.test/start',
      status: 302,
      headers: { location },
    },
  });
  await r.fixture.emit('Network.responseReceivedExtraInfo', {
    requestId: 'hop',
    statusCode: 302,
    headers: { location },
  });
  const out = wrapped(r.since(mark));
  assert.deepEqual(
    out.map(({ event }) => event.method),
    ['Network.requestWillBeSent', 'Network.responseReceivedExtraInfo']
  );
  for (const { arrival } of out) {
    assert.equal(arrival.fresh, true);
    assert.equal(arrival.framesRevision, proof.framesRevision);
  }
  assert.ok(out[0].arrival.ingress < out[1].arrival.ingress);
});

test('arrivals: an event that arrives before the root document is known names no loader and is not fresh', async (t) => {
  const r = await rig(t);
  await r.proof();
  r.tab.documents.frames.delete('root');
  const mark = r.mark();
  await r.fixture.emit('Network.requestWillBeSent', request('rootless'));
  const [{ arrival }] = arrived(r.since(mark), 'Network.requestWillBeSent');
  assert.equal(arrival.fresh, false);
  assert.equal(arrival.rootLoaderId, null);
  assert.ok(Number.isSafeInteger(arrival.ingress));
});

async function pageApi() {
  const sent = [];
  const link = { forward: undefined };
  let port;
  const page = vm.createContext({
    __sliccSeven: { allowed: true, version: '7.21.0' },
    location: { hostname: 'seven.sliccy.ai', origin: 'https://seven.sliccy.ai' },
    origin: 'https://seven.sliccy.ai',
    MessageChannel: class {
      constructor() {
        this.port1 = port = {
          postMessage: (value) => {
            sent.push(value);
            link.forward?.(value);
          },
        };
        this.port2 = {};
      }
    },
    postMessage() {},
  });
  const source = new URL('../../extension/page.js', import.meta.url);
  vm.runInContext(await readFile(source, 'utf8'), page, { filename: fileURLToPath(source) });
  return { api: page.sliccExtension, sent, link, reply: (data) => port.onmessage({ data }) };
}

test('arrivals: the page API carries the marker, unwraps events and keeps records out of the event', async () => {
  const { api, sent, reply } = await pageApi();
  assert.equal(api.cdp.arrivals, 1);
  assert.equal(api.cdp.framesLease, 1);
  const enabled = api.cdp.enableArrivals();
  const ask = sent.at(-1).privateArrivals;
  assert.deepEqual(Object.keys(ask), ['id']);
  reply({ privateArrivals: { id: ask.id, result: { arrivals: 1 } } });
  assert.deepEqual({ ...(await enabled) }, { arrivals: 1 });
  const heard = [];
  api.cdp.on((message) => heard.push(message));
  const event = { method: 'Network.requestWillBeSent', params: { requestId: 'a' }, sessionId: 's' };
  reply({
    privateArrival: {
      arrival: { fresh: true, framesRevision: 5, rootLoaderId: 'l', ingress: 6, extra: 1 },
      event,
    },
  });
  const plain = { method: 'Page.loadEventFired', params: {}, sessionId: 's' };
  reply({ cdp: plain });
  assert.equal(heard.length, 2);
  assert.equal(heard[0], event);
  assert.deepEqual(Object.keys(heard[0]), ['method', 'params', 'sessionId']);
  assert.deepEqual(
    { ...api.cdp.arrival(heard[0]) },
    { fresh: true, framesRevision: 5, rootLoaderId: 'l', ingress: 6 }
  );
  assert.ok(Object.isFrozen(api.cdp.arrival(heard[0])));
  assert.equal(api.cdp.arrival(heard[1]), undefined);
  assert.equal(api.cdp.arrival(undefined), undefined);
  reply({
    privateArrival: {
      arrival: { fresh: 'yes', framesRevision: '5', rootLoaderId: 7 },
      event: { method: 'Page.frameNavigated', params: {}, sessionId: 's' },
    },
  });
  assert.deepEqual(
    { ...api.cdp.arrival(heard[2]) },
    { fresh: false, framesRevision: null, rootLoaderId: null, ingress: null }
  );
});

test('arrivals: the page API sends fences and delivers moved records outside cdp.on', async () => {
  const { api, sent, reply } = await pageApi();
  const heard = [];
  api.cdp.on((message) => heard.push(message));
  const movedHeard = [];
  const stop = api.cdp.onMoved((record) => movedHeard.push(record));
  api.cdp.onMoved(() => {
    throw new Error('listener');
  });
  reply({ privateMoved: { tabId: 3, framesRevision: 8, ingress: 9, lost: false } });
  assert.deepEqual(
    movedHeard.map((record) => ({ ...record })),
    [{ tabId: 3, framesRevision: 8, ingress: 9, lost: false }]
  );
  assert.equal(heard.length, 0);
  stop();
  reply({ privateMoved: { tabId: 3, framesRevision: 10, ingress: 11, lost: true } });
  assert.equal(movedHeard.length, 1);
  const frames = api.frames(3);
  reply({
    privateFrames: {
      id: sent.at(-1).privateFrames.id,
      result: { version: 2, revision: 8, rootLoaderId: 'l', frames: [] },
    },
  });
  const inventory = await frames;
  assert.deepEqual(Object.getOwnPropertySymbols(inventory), []);
  assert.deepEqual(Object.keys(inventory), ['version', 'revision', 'rootLoaderId', 'frames']);
  assert.equal(api.cdp.live(inventory), true);
  const fenced = api.cdp.fence(3, inventory);
  const ask = sent.at(-1).privateFence;
  assert.deepEqual({ ...ask, id: 0 }, { id: 0, tabId: 3, framesRevision: 8, rootLoaderId: 'l' });
  reply({
    privateFence: { id: ask.id, result: { framesRevision: 8, rootLoaderId: 'l', ingress: 12 } },
  });
  const w0 = await fenced;
  assert.deepEqual({ ...w0 }, { framesRevision: 8, rootLoaderId: 'l', ingress: 12 });
  assert.equal(api.cdp.live(w0), true);
  const bounded = api.cdp.fence(3, inventory, w0.ingress);
  assert.deepEqual(
    { ...sent.at(-1).privateFence, id: 0 },
    {
      id: 0,
      tabId: 3,
      framesRevision: 8,
      rootLoaderId: 'l',
      since: 12,
    }
  );
  reply({ privateFence: { id: sent.at(-1).privateFence.id, error: CHURN } });
  await assert.rejects(bounded, { message: CHURN });
  const chained = api.cdp.fence(3, w0, w0.ingress);
  assert.equal(sent.at(-1).privateFence.framesRevision, 8);
  reply({ privateFence: { id: sent.at(-1).privateFence.id, error: MOVED } });
  await assert.rejects(chained, { message: MOVED });
  const count = sent.length;
  for (const [record, since] of [
    [{ ...inventory }, undefined],
    [structuredClone(inventory), undefined],
    [JSON.parse(JSON.stringify(inventory)), undefined],
    [{ revision: 8, rootLoaderId: 'l' }, undefined],
    [{ framesRevision: 8, rootLoaderId: 'l', ingress: 12 }, undefined],
    [{ ...w0 }, w0.ingress],
    [undefined, undefined],
    [8, undefined],
  ]) {
    assert.equal(api.cdp.live(record), false);
    await assert.rejects(api.cdp.fence(3, record, since), { message: UNISSUED });
  }
  for (const since of ['12', null, 1.5, Number.NaN])
    await assert.rejects(api.cdp.fence(3, inventory, since), { message: UNISSUED });
  assert.equal(api.cdp.live(inventory), true);
  assert.equal(sent.length, count);
});

test('arrivals: losing the relay retires the generation once, before its pending requests reject, and nothing from it stays live', async () => {
  const { api, sent, reply } = await pageApi();
  const order = [];
  const tokens = [];
  api.cdp.onRetired((token) => {
    order.push('retired');
    tokens.push(token);
  });
  api.cdp.onRetired(() => {
    throw new Error('listener');
  });
  const heard = [];
  api.cdp.on((message) => heard.push(message));
  const frames = api.frames(3);
  reply({
    privateFrames: { id: sent.at(-1).privateFrames.id, result: { revision: 8, rootLoaderId: 'l' } },
  });
  const inventory = await frames;
  const event = { method: 'Network.requestWillBeSent', params: {}, sessionId: 's' };
  reply({
    privateArrival: {
      arrival: { fresh: true, framesRevision: 8, rootLoaderId: 'l', ingress: 9 },
      event,
    },
  });
  const plain = { method: 'Page.loadEventFired', params: {}, sessionId: 's' };
  reply({ cdp: plain });
  assert.equal(api.cdp.live(event), true);
  assert.equal(api.cdp.live(plain), true);
  const w1 = api.cdp.fence(3, inventory, 9);
  const read = api.frames(3);
  const enabled = api.cdp.enableArrivals();
  const command = api.cdp.send('Page.enable', {}, 's');
  for (const pending of [w1, read, enabled, command])
    pending.then(
      () => order.push('resolved'),
      (error) => order.push(error.message)
    );
  const fenceId = sent.at(-4).privateFence.id;
  reply({ cdp: { error: GONE } });
  assert.deepEqual(order, ['retired']);
  assert.equal(api.cdp.live(inventory), false);
  assert.equal(api.cdp.live(event), false);
  assert.equal(api.cdp.arrival(event), undefined);
  await Promise.allSettled([w1, read, enabled, command]);
  assert.deepEqual(order, ['retired', GONE, GONE, GONE, GONE]);
  assert.equal(tokens.length, 1);
  assert.deepEqual(Object.keys(tokens[0]), []);
  assert.ok(Object.isFrozen(tokens[0]));
  reply({
    privateFence: { id: fenceId, result: { framesRevision: 8, rootLoaderId: 'l', ingress: 10 } },
  });
  assert.equal(order.length, 5);
  const count = sent.length;
  const continuation = () => {
    if (api.cdp.live(inventory)) api.cdp.send('Fetch.continueRequest', { requestId: 'r' }, 's');
  };
  continuation();
  await assert.rejects(api.cdp.fence(3, inventory), { message: UNISSUED });
  assert.equal(sent.length, count);
  reply({ cdp: { error: GONE } });
  assert.equal(tokens.length, 1);
  const again = api.frames(3);
  reply({
    privateFrames: { id: sent.at(-1).privateFrames.id, result: { revision: 8, rootLoaderId: 'l' } },
  });
  const renewed = await again;
  assert.deepEqual({ ...renewed }, { ...inventory });
  assert.equal(api.cdp.live(renewed), true);
  assert.equal(api.cdp.live(inventory), false);
  reply({ cdp: { error: GONE } });
  assert.equal(tokens.length, 2);
  assert.notEqual(tokens[0], tokens[1]);
  assert.equal(heard.length, 2);
});

const tick = () => new Promise(setImmediate);

async function flush() {
  for (let i = 0; i < 20; i++) await tick();
}

async function chain() {
  const pageSide = { port: undefined };
  const relaySide = { port: undefined, message: undefined };
  const worker = { current: undefined, waiting: [] };
  const wired = { sent: [], worker };
  const page = vm.createContext({
    __sliccSeven: { allowed: true, version: '7.21.0' },
    location: { hostname: 'seven.sliccy.ai', origin: 'https://seven.sliccy.ai' },
    origin: 'https://seven.sliccy.ai',
    MessageChannel: class {
      constructor() {
        this.port1 = pageSide.port = {
          postMessage: (data) => {
            const copy = structuredClone(data);
            setImmediate(() => relaySide.port.onmessage({ data: copy }));
          },
        };
        this.port2 = {};
      }
    },
    postMessage() {},
  });
  const relay = vm.createContext({
    __sliccSeven: { allowed: true },
    location: { hostname: 'seven.sliccy.ai', origin: 'https://seven.sliccy.ai' },
    origin: 'https://seven.sliccy.ai',
    btoa,
    atob,
    Uint8Array,
    addEventListener: (type, listener) => {
      relaySide.message = listener;
    },
    removeEventListener() {},
    chrome: {
      runtime: {
        connect: () => {
          const end = endpoint(wired);
          if (worker.current) worker.current.adopt(end);
          else worker.waiting.push(end);
          return end;
        },
      },
    },
  });
  relay.window = relay;
  for (const [file, context] of [
    ['relay.js', relay],
    ['page.js', page],
  ]) {
    const source = new URL(`../../extension/${file}`, import.meta.url);
    vm.runInContext(await readFile(source, 'utf8'), context, { filename: fileURLToPath(source) });
  }
  relaySide.port = {
    postMessage: (data) => {
      const copy = structuredClone(data);
      setImmediate(() => pageSide.port.onmessage({ data: copy }));
    },
  };
  relaySide.message({
    source: vm.runInContext('globalThis', relay),
    data: { type: 'slicc-extension:port' },
    ports: [relaySide.port],
  });
  wired.api = page.sliccExtension;
  return wired;
}

function endpoint(worker) {
  const end = {
    life: undefined,
    gone: false,
    queue: [],
    listeners: [],
    closers: [],
    postMessage: (message) => {
      const copy = JSON.parse(JSON.stringify(message));
      worker.sent.push(copy);
      if (end.life) end.deliver(copy);
      else end.queue.push(copy);
    },
    deliver: (copy) =>
      setImmediate(() => {
        if (!end.gone) end.life.c.handle(copy);
      }),
    onMessage: { addListener: (listener) => end.listeners.push(listener) },
    onDisconnect: { addListener: (listener) => end.closers.push(listener) },
  };
  return end;
}

async function lifetime(t, wired) {
  const { listen } = await import(`../../extension/cdp.js?lifetime=${Math.random()}`);
  const ends = [];
  const r = await rig(t, {
    enable: false,
    open: (port, id, api) => {
      const post = port.postMessage;
      port.postMessage = (message) => {
        post(message);
        const copy = JSON.parse(JSON.stringify(message));
        for (const end of ends) {
          if (end.gone) continue;
          setImmediate(() => {
            for (const listener of end.listeners) listener(copy);
          });
        }
      };
      return listen(port, id, api);
    },
  });
  const adopt = (end) => {
    end.life = r;
    ends.push(end);
    for (const copy of end.queue.splice(0)) end.deliver(copy);
  };
  wired.worker.current = {
    rig: r,
    adopt,
    disconnect() {
      wired.worker.current = undefined;
      for (const end of ends) {
        if (end.gone) continue;
        end.gone = true;
        for (const closer of end.closers) closer();
      }
      r.c.close();
    },
  };
  for (const end of wired.worker.waiting.splice(0)) adopt(end);
  return r;
}

test('arrivals: through the real relay, opting in, an inventory, a fence and a stamped event all reach the page', async (t) => {
  const wired = await chain();
  const { api } = wired;
  const first = await lifetime(t, wired);
  const heard = [];
  api.cdp.on((message) => heard.push(message));
  const enabling = api.cdp.enableArrivals();
  await flush();
  assert.deepEqual({ ...(await enabling) }, { arrivals: 1 });
  const reading = api.frames(11);
  await flush();
  await first.settle();
  await flush();
  const inventory = await reading;
  assert.equal(inventory.revision, first.tab.framesRevision);
  const fencing = api.cdp.fence(11, inventory);
  await flush();
  const w0 = await fencing;
  assert.ok(w0.ingress > inventory.revision);
  assert.equal(api.cdp.live(inventory), true);
  assert.equal(api.cdp.live(w0), true);
  assert.equal(api.cdp.live({ ...w0 }), false);
  await first.fixture.emit('Network.requestWillBeSent', request('relayed'));
  await flush();
  const event = heard.find((message) => message.params?.requestId === 'relayed');
  assert.deepEqual(Object.keys(event), ['method', 'params', 'sessionId']);
  const arrival = api.cdp.arrival(event);
  assert.equal(arrival.fresh, true);
  assert.ok(arrival.ingress > w0.ingress);
  assert.equal(arrival.framesRevision, w0.framesRevision);
  const command = api.cdp.send('Browser.getVersion');
  await flush();
  assert.equal((await command).slicc.route, 'extension');
  assert.ok(wired.sent.some((message) => message.privateArrivals));
  assert.ok(wired.sent.some((message) => message.privateFence));
  assert.ok(wired.sent.some((message) => message.privateFrames));
});

test('arrivals: through the real relay, a connection that did not opt in gets plain events and nothing to stamp', async (t) => {
  const wired = await chain();
  const { api } = wired;
  const first = await lifetime(t, wired);
  const heard = [];
  api.cdp.on((message) => heard.push(message));
  const reading = api.frames(11);
  await flush();
  await first.settle();
  await flush();
  const inventory = await reading;
  const fencing = api.cdp.fence(11, inventory).catch((error) => error.message);
  await flush();
  assert.equal(await fencing, OFF);
  await first.fixture.emit('Network.requestWillBeSent', request('plain'));
  await flush();
  const event = heard.find((message) => message.params?.requestId === 'plain');
  assert.ok(event);
  assert.equal(api.cdp.arrival(event), undefined);
  assert.equal(api.cdp.live(event), true);
  assert.ok(
    first.messages.every(
      (message) => !message.privateArrival && !message.privateMoved && !message.privateArrivals
    )
  );
});

test('arrivals: after a restart with a rolled-back clock, records numerically equal to the old ones never revive the old lifetime', async (t) => {
  const now = Date.now;
  const at = now() + 60000;
  Date.now = () => at;
  t.after(() => {
    Date.now = now;
  });
  const wired = await chain();
  const { api } = wired;
  const retired = [];
  api.cdp.onRetired((token) => retired.push(token));
  const heard = [];
  api.cdp.on((message) => heard.push(message));
  const first = await lifetime(t, wired);
  const enabling = api.cdp.enableArrivals();
  await flush();
  await enabling;
  const read = api.frames(11);
  await flush();
  await first.settle();
  await flush();
  const oldInventory = await read;
  const opening = api.cdp.fence(11, oldInventory);
  await flush();
  const oldW0 = await opening;
  assert.equal(api.cdp.live(oldW0), true);
  await first.fixture.emit('Network.requestWillBeSent', request('old'));
  await flush();
  const oldEvent = heard.at(-1);
  const oldArrival = { ...api.cdp.arrival(oldEvent) };
  assert.equal(oldArrival.fresh, true);
  const w1 = api.cdp.fence(11, oldInventory, oldW0.ingress);
  const settled = w1.then(
    () => 'resolved',
    (error) => error.message
  );
  const order = [];
  api.cdp.onRetired(() => order.push('retired'));
  void settled.then((value) => order.push(value));
  wired.worker.current.disconnect();
  await flush();
  assert.deepEqual(order, ['retired', GONE]);
  assert.equal(retired.length, 1);
  assert.equal(await settled, GONE);
  const second = await lifetime(t, wired);
  assert.equal(second.tab.framesRevision, oldInventory.revision);
  assert.equal(
    second.fence(11, { framesRevision: oldInventory.revision, rootLoaderId: 'ordinary-document' })
      .error,
    OFF
  );
  const again = api.cdp.enableArrivals();
  await flush();
  await again;
  assert.equal(
    second.fence(11, { framesRevision: oldInventory.revision, rootLoaderId: 'ordinary-document' })
      .error,
    UNISSUED
  );
  const count = wired.sent.length;
  await assert.rejects(api.cdp.fence(11, oldInventory), { message: UNISSUED });
  await assert.rejects(api.cdp.fence(11, { ...oldInventory }), { message: UNISSUED });
  await assert.rejects(api.cdp.fence(11, structuredClone(oldInventory)), { message: UNISSUED });
  await assert.rejects(
    api.cdp.fence(11, { revision: oldInventory.revision, rootLoaderId: oldInventory.rootLoaderId }),
    { message: UNISSUED }
  );
  await assert.rejects(api.cdp.fence(11, oldW0, oldW0.ingress), { message: UNISSUED });
  await flush();
  assert.equal(wired.sent.length, count);
  assert.equal(api.cdp.arrival(oldEvent), undefined);
  assert.equal(api.cdp.live(oldEvent), false);
  assert.equal(api.cdp.live(oldInventory), false);
  const reading = api.frames(11);
  await flush();
  await second.settle();
  await flush();
  const inventory = await reading;
  assert.deepEqual({ ...inventory }, { ...oldInventory });
  const fencing = api.cdp.fence(11, inventory);
  await flush();
  const w0 = await fencing;
  assert.deepEqual({ ...w0 }, { ...oldW0 });
  assert.equal(api.cdp.live(w0), true);
  assert.equal(api.cdp.live(oldW0), false);
  await second.fixture.emit('Network.requestWillBeSent', request('old'));
  await flush();
  const event = heard.at(-1);
  assert.notEqual(event, oldEvent);
  assert.deepEqual({ ...api.cdp.arrival(event) }, oldArrival);
  assert.equal(api.cdp.live(inventory), true);
  assert.equal(api.cdp.live(oldInventory), false);
  const closing = api.cdp.fence(11, inventory, w0.ingress);
  await flush();
  const final = await closing;
  assert.ok(final.ingress > w0.ingress);
  assert.equal(retired.length, 1);
});

test('arrivals: an extension content-script world in the page leaves the placement settled, while a hidden default context does not', async (t) => {
  const r = await rig(t);
  await r.fixture.emit('Runtime.executionContextCreated', {
    context: {
      id: 70,
      uniqueId: 'extension-world',
      origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
      name: 'other extension',
      auxData: { isDefault: false, frameId: 'root', type: 'isolated' },
    },
  });
  assert.equal(r.tab.worlds.foreign, true);
  const proof = await r.proof();
  const w0 = r.fence(11, proof).result;
  assert.ok(w0);
  const mark = r.mark();
  await r.fixture.emit('Network.requestWillBeSent', request('beside-extension'));
  const [{ arrival }] = arrived(r.since(mark), 'Network.requestWillBeSent');
  assert.equal(arrival.fresh, true);
  assert.ok(arrival.ingress > w0.ingress);
  r.tab.worlds.ids.get(1).hidden = true;
  assert.equal(r.fence(11, proof).error, UNSETTLED);
  r.tab.worlds.ids.get(1).hidden = false;
  r.tab.worlds.ids.set(71, { hidden: false, context: undefined });
  assert.equal(r.fence(11, proof).error, UNSETTLED);
});

test('arrivals: the relay passes the private records through and wraps everything else as before', async () => {
  const toPage = [];
  const toWorker = [];
  let worker;
  let page;
  const listeners = [];
  const context = vm.createContext({
    __sliccSeven: { allowed: true },
    location: { hostname: 'seven.sliccy.ai', origin: 'https://seven.sliccy.ai' },
    origin: 'https://seven.sliccy.ai',
    btoa,
    atob,
    Uint8Array,
    addEventListener: (type, listener) => listeners.push(listener),
    removeEventListener() {},
    chrome: {
      runtime: {
        connect: () => {
          worker = {
            listeners: [],
            postMessage: (message) => toWorker.push(message),
            onMessage: { addListener: (listener) => worker.listeners.push(listener) },
            onDisconnect: { addListener() {} },
          };
          return worker;
        },
      },
    },
  });
  context.window = context;
  const source = new URL('../../extension/relay.js', import.meta.url);
  vm.runInContext(await readFile(source, 'utf8'), context, { filename: fileURLToPath(source) });
  page = { postMessage: (message) => toPage.push(message) };
  for (const listener of listeners)
    listener({
      source: vm.runInContext('globalThis', context),
      data: { type: 'slicc-extension:port' },
      ports: [page],
    });
  page.onmessage({ data: { privateArrivals: { id: 1 } } });
  page.onmessage({ data: { privateFence: { id: 2, tabId: 3 } } });
  page.onmessage({ data: { privateFrames: { id: 3, tabId: 3 } } });
  page.onmessage({ data: { cdp: { id: 4, method: 'Browser.getVersion' } } });
  const post = worker.postMessage;
  worker.postMessage = () => {
    throw new Error('gone');
  };
  page.onmessage({ data: { privateFence: { id: 5, tabId: 3 } } });
  page.onmessage({ data: { privateArrivals: { id: 6 } } });
  worker.postMessage = post;
  const refused = toPage.splice(0);
  assert.deepEqual(JSON.parse(JSON.stringify(refused)), [
    { privateFence: { id: 5, error: 'slicc: refused: arrivals disconnected' } },
    { privateArrivals: { id: 6, error: 'slicc: refused: arrivals disconnected' } },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(toWorker)), [
    { privateArrivals: { id: 1 } },
    { privateFence: { id: 2, tabId: 3 } },
    { privateFrames: { id: 3, tabId: 3 } },
    { id: 4, method: 'Browser.getVersion' },
  ]);
  const passed = [
    { privateArrivals: { id: 1, result: { arrivals: 1 } } },
    { privateFence: { id: 2, error: OFF } },
    { privateFrames: { id: 3, error: UNSETTLED } },
    { privateArrival: { arrival: { fresh: false }, event: { method: 'Page.loadEventFired' } } },
    { privateMoved: { tabId: 3, framesRevision: 1, ingress: 2, lost: false } },
  ];
  const wrappedMessages = [
    { id: 4, result: {} },
    { method: 'Page.loadEventFired', params: {} },
  ];
  for (const message of [...passed, ...wrappedMessages]) worker.listeners[0](message);
  assert.deepEqual(JSON.parse(JSON.stringify(toPage)), [
    ...passed,
    ...wrappedMessages.map((cdp) => ({ cdp })),
  ]);
});
