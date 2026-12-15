import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';
import { install } from './client.mjs';
import { extId } from './extension-page.mjs';

const MOVED = 'slicc: refused: frames revision moved';
const OFF = 'slicc: refused: arrivals are not enabled';
const CHURN = 'slicc: refused: tab sessions changed';
const UNISSUED = 'slicc: refused: proof not issued on this connection';
const WORKER = `chrome-extension://${extId}/background.js`;
const SEVEN = 'https://seven.sliccy.ai/';
let chrome;
let serial = 0;
before(async () => {
  chrome = await launch();
});
after(() => chrome?.close());

function helpers() {
  const cdp = globalThis.sliccExtension.cdp;
  const log = [];
  const state = { mute: false, retired: 0 };
  cdp.onRetired(() => {
    state.retired += 1;
  });
  cdp.on((event) => {
    const arrival = cdp.arrival(event);
    log.push({
      kind: 'event',
      method: event.method,
      sessionId: event.sessionId ?? null,
      params: event.params ?? null,
      keys: Object.keys(event),
      arrival: arrival ? { ...arrival } : null,
    });
  });
  cdp.onMoved((record) => {
    if (!state.mute) log.push({ kind: 'moved', ...record });
  });
  const outcome = (promise) =>
    promise.then(
      (result) => ({ result }),
      (error) => ({ error: error.message })
    );
  async function proof(tabId) {
    let last;
    for (let i = 0; i < 100; i++) {
      try {
        return await globalThis.sliccExtension.frames(tabId);
      } catch (error) {
        last = error.message;
        await h.sleep(100);
      }
    }
    throw new Error(`no frames reply: ${last}`);
  }
  async function fence(tabId, proven, since) {
    let last;
    for (let i = 0; i < 50; i++) {
      last = await outcome(cdp.fence(tabId, proven, since));
      if (last.error !== 'slicc: refused: unsettled frame list') return last;
      await h.sleep(100);
    }
    return last;
  }
  async function proven(tabId) {
    let last;
    for (let i = 0; i < 20; i++) {
      const current = await proof(tabId);
      last = await fence(tabId, current);
      if (last.result) return { proof: current, w0: last.result };
      await h.sleep(200);
    }
    throw new Error(`no fence: ${last?.error}`);
  }
  const events = (method, match = () => true) =>
    log.filter((entry) => entry.kind === 'event' && entry.method === method && match(entry));
  const eligible = (entry, fenced) =>
    Boolean(
      entry.arrival?.fresh &&
        entry.arrival.ingress > fenced.ingress &&
        entry.arrival.framesRevision === fenced.framesRevision &&
        entry.arrival.rootLoaderId === fenced.rootLoaderId
    );
  function frame(sessionId, src) {
    return h.evaluate(
      sessionId,
      `new Promise((resolve, reject) => { const f = document.createElement('iframe'); f.id = 'arrival-frame'; f.onload = () => resolve(true); f.onerror = () => reject(new Error('frame')); f.src = ${JSON.stringify(src)}; document.body.append(f); })`
    );
  }
  function newState(entries, revision) {
    const rows = [];
    for (const [at, entry] of entries.entries()) {
      const moved = entry.arrival?.framesRevision;
      if (entry.kind !== 'event' || !(moved > revision)) continue;
      const record = entries
        .slice(0, at)
        .find((item) => item.kind === 'moved' && item.framesRevision === moved);
      rows.push({
        method: entry.method,
        recordBefore: Boolean(record),
        ingressAfter: Boolean(record) && entry.arrival.ingress > record.ingress,
      });
    }
    return rows;
  }
  globalThis.arr = {
    cdp,
    log,
    state,
    outcome,
    proof,
    fence,
    proven,
    events,
    eligible,
    frame,
    newState,
  };
  return true;
}

async function prepare(t) {
  const page = await chrome.visit(t, SEVEN);
  await page.evaluate(install, 'seven', extId);
  await page.evaluate(helpers);
  serial += 1;
  return {
    page,
    url: `https://ordinary.test/page-api-doc?who=arrivals-${serial}-${Date.now()}`,
    child: `https://other.test/frame-body?who=arrivals&n=${serial}`,
    n: `${serial}-${Date.now()}`,
  };
}

test('arrivals in Chrome: the page API carries the marker, and a connection that did not enable arrivals gets plain events and a refused fence', async (t) => {
  const { page, url } = await prepare(t);
  const out = await page.evaluate(async (url) => {
    const { targetId, sessionId } = await h.open(url);
    const tabId = Number(targetId);
    const proof = await arr.proof(tabId);
    await h.evaluate(sessionId, 'document.title');
    const fence = await arr.outcome(arr.cdp.fence(tabId, proof));
    const seen = arr.log.filter((entry) => entry.kind === 'event');
    await h.close(targetId);
    return {
      marker: arr.cdp.arrivals,
      lease: arr.cdp.framesLease,
      typed: ['enableArrivals', 'arrival', 'fence', 'onMoved'].map((name) => typeof arr.cdp[name]),
      events: seen.length,
      stamped: seen.filter((entry) => entry.arrival).length,
      keys: [...new Set(seen.flatMap((entry) => entry.keys))].sort(),
      moved: arr.log.filter((entry) => entry.kind === 'moved').length,
      fence,
    };
  }, url);
  t.diagnostic(JSON.stringify(out));
  assert.equal(out.marker, 1);
  assert.equal(out.lease, 1);
  assert.deepEqual(out.typed, ['function', 'function', 'function', 'function']);
  assert.ok(out.events > 0);
  assert.equal(out.stamped, 0);
  assert.deepEqual(out.keys, ['method', 'params', 'sessionId']);
  assert.equal(out.moved, 0);
  assert.deepEqual(out.fence, { error: OFF });
});

test('arrivals in Chrome: an enabled connection gets the same event objects, and only events ingressed after the first fence are eligible', async (t) => {
  const { page, url, n } = await prepare(t);
  const out = await page.evaluate(
    async ({ url, n }) => {
      const enabled = await arr.cdp.enableArrivals();
      const { targetId, sessionId } = await h.open(url);
      const tabId = Number(targetId);
      await h.cdp.send('Network.enable', {}, sessionId);
      const { proof } = await arr.proven(tabId);
      const slow = `https://ordinary.test/frame-body?who=slow&n=${n}&delay=1500`;
      const quick = `https://ordinary.test/data?n=quick-${n}`;
      const pending = h.evaluate(
        sessionId,
        `fetch(${JSON.stringify(slow)}).then((r) => r.text()).then((t) => t.length)`
      );
      const sent = await h.until(
        () => arr.events('Network.requestWillBeSent', (e) => e.params?.request?.url === slow)[0]
      );
      await h.sleep(300);
      const w0 = (await arr.fence(tabId, proof)).result;
      await pending;
      const id = sent?.params.requestId;
      const byId = (method) => arr.events(method, (e) => e.params?.requestId === id);
      await h.until(() => byId('Network.loadingFinished')[0]);
      await h.evaluate(sessionId, `fetch(${JSON.stringify(quick)}).then((r) => r.text())`);
      const later = await h.until(
        () => arr.events('Network.requestWillBeSent', (e) => e.params?.request?.url === quick)[0]
      );
      const view = (entry) =>
        entry && {
          fresh: entry.arrival?.fresh ?? null,
          before: entry.arrival?.ingress < w0.ingress,
          eligible: arr.eligible(entry, w0),
          revision: entry.arrival?.framesRevision === proof.revision,
          loader: entry.arrival?.rootLoaderId === proof.rootLoaderId,
        };
      const received = byId('Network.responseReceived')[0];
      const extra = byId('Network.requestWillBeSentExtraInfo').filter(
        (entry) => arr.log.indexOf(entry) > arr.log.indexOf(received)
      );
      const network = arr.log.filter(
        (entry) => entry.kind === 'event' && entry.method.startsWith('Network.')
      );
      await h.close(targetId);
      return {
        enabled,
        w0: w0 && w0.ingress > proof.revision && w0.framesRevision === proof.revision,
        sent: view(sent),
        received: view(received),
        extra: extra.map(view),
        later: view(later),
        keys: [...new Set(network.flatMap((entry) => entry.keys))].sort(),
        stamped: network.every((entry) => entry.arrival),
      };
    },
    { url, n }
  );
  t.diagnostic(JSON.stringify(out));
  assert.deepEqual(out.enabled, { arrivals: 1 });
  assert.equal(out.w0, true);
  assert.deepEqual(out.keys, ['method', 'params', 'sessionId']);
  assert.equal(out.stamped, true);
  assert.equal(out.sent.before, true);
  assert.equal(out.sent.eligible, false);
  assert.deepEqual(out.received, {
    fresh: true,
    before: false,
    eligible: true,
    revision: true,
    loader: true,
  });
  assert.ok(out.extra.length > 0);
  for (const extra of out.extra)
    assert.deepEqual(extra, {
      fresh: false,
      before: true,
      eligible: false,
      revision: true,
      loader: true,
    });
  assert.deepEqual(out.later, {
    fresh: true,
    before: false,
    eligible: true,
    revision: true,
    loader: true,
  });
});

test('arrivals in Chrome: a cross-process iframe attaching and detaching after the first fence publishes moved records before new-state events and refuses the old proof', async (t) => {
  const { page, url, child } = await prepare(t);
  const out = await page.evaluate(
    async ({ url, child }) => {
      await arr.cdp.enableArrivals();
      const { targetId, sessionId } = await h.open(url);
      const tabId = Number(targetId);
      const { proof, w0 } = await arr.proven(tabId);
      const mark = arr.log.length;
      const framed = await arr.frame(sessionId, child);
      await h.sleep(500);
      const attached = await arr.outcome(arr.cdp.fence(tabId, proof));
      const second = await arr.proven(tabId);
      const middle = arr.log.length;
      const removed = await h.evaluate(
        sessionId,
        '(document.getElementById("arrival-frame").remove(), true)'
      );
      await h.sleep(500);
      const detached = await arr.outcome(arr.cdp.fence(tabId, second.proof));
      const third = await arr.proven(tabId);
      const moved = arr.log.slice(mark).filter((entry) => entry.kind === 'moved');
      await h.close(targetId);
      return {
        framed,
        removed,
        attached,
        detached,
        renewed: second.proof.revision > w0.ingress && third.proof.revision > second.w0.ingress,
        moved: moved.map((record) => ({
          tab: record.tabId === tabId,
          lost: record.lost,
          later: record.framesRevision > proof.revision && record.ingress > w0.ingress,
        })),
        first: arr.newState(arr.log.slice(mark, middle), proof.revision),
        last: arr.newState(arr.log.slice(middle), second.proof.revision),
      };
    },
    { url, child }
  );
  t.diagnostic(JSON.stringify(out));
  assert.equal(out.framed, true);
  assert.equal(out.removed, true);
  assert.deepEqual(out.attached, { error: MOVED });
  assert.deepEqual(out.detached, { error: MOVED });
  assert.equal(out.renewed, true);
  assert.ok(out.moved.length >= 2);
  for (const record of out.moved) assert.deepEqual(record, { tab: true, lost: false, later: true });
  assert.ok(out.first.length > 0);
  for (const row of [...out.first, ...out.last])
    assert.deepEqual(row, { method: row.method, recordBefore: true, ingressAfter: true });
});

test('arrivals in Chrome: a move the worker has observed rejects the final fence while the moved notification has not reached the client', async (t) => {
  const { page, url, child } = await prepare(t);
  const out = await page.evaluate(
    async ({ url, child }) => {
      await arr.cdp.enableArrivals();
      const { targetId, sessionId } = await h.open(url);
      const tabId = Number(targetId);
      const { proof } = await arr.proven(tabId);
      arr.state.mute = true;
      const mark = arr.log.length;
      const framed = await arr.frame(sessionId, child);
      const observed = await h.until(() =>
        arr.log
          .slice(mark)
          .find((entry) => entry.kind === 'event' && entry.arrival?.framesRevision > proof.revision)
      );
      const final = await arr.outcome(arr.cdp.fence(tabId, proof));
      const heard = arr.log.slice(mark).filter((entry) => entry.kind === 'moved').length;
      arr.state.mute = false;
      await h.close(targetId);
      return { framed, observed: Boolean(observed), heard, final };
    },
    { url, child }
  );
  t.diagnostic(JSON.stringify(out));
  assert.equal(out.framed, true);
  assert.equal(out.observed, true);
  assert.equal(out.heard, 0);
  assert.deepEqual(out.final, { error: MOVED });
});

test('arrivals in Chrome: a session detached and re-attached under the same id after the first fence, with revision and root loader unchanged, rejects the final fence with since', async (t) => {
  const { page, url } = await prepare(t);
  const out = await page.evaluate(async (url) => {
    await arr.cdp.enableArrivals();
    const { targetId, sessionId } = await h.open(url);
    const tabId = Number(targetId);
    const other = await h.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const { proof, w0 } = await arr.proven(tabId);
    arr.state.mute = true;
    const mark = arr.log.length;
    await h.cdp.send('Target.detachFromTarget', { sessionId });
    const again = await h.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const bounded = await arr.outcome(arr.cdp.fence(tabId, proof, w0.ingress));
    const unbounded = await arr.fence(tabId, proof);
    const heard = arr.log.slice(mark).filter((entry) => entry.kind === 'moved').length;
    arr.state.mute = false;
    await h.close(targetId);
    return {
      reused: again.sessionId === sessionId,
      distinct: other.sessionId !== sessionId,
      heard,
      bounded,
      unbounded: Boolean(unbounded.result) && unbounded.result.ingress > w0.ingress,
    };
  }, url);
  t.diagnostic(JSON.stringify(out));
  assert.equal(out.distinct, true);
  assert.equal(out.reused, true);
  assert.equal(out.heard, 0);
  assert.equal(out.unbounded, true);
  assert.deepEqual(out.bounded, { error: CHURN });
});

test('arrivals in Chrome: with no session attached or detached after the first fence, the final fence with since succeeds', async (t) => {
  const { page, url, n } = await prepare(t);
  const out = await page.evaluate(
    async ({ url, n }) => {
      await arr.cdp.enableArrivals();
      const { targetId, sessionId } = await h.open(url);
      const tabId = Number(targetId);
      await h.cdp.send('Network.enable', {}, sessionId);
      const { proof, w0 } = await arr.proven(tabId);
      await h.evaluate(
        sessionId,
        `fetch(${JSON.stringify(`https://ordinary.test/data?n=quiet-${n}`)}).then((r) => r.text())`
      );
      const final = await arr.fence(tabId, proof, w0.ingress);
      await h.close(targetId);
      return {
        final: Boolean(final.result) && final.result.ingress > w0.ingress,
        error: final.error ?? null,
      };
    },
    { url, n }
  );
  t.diagnostic(JSON.stringify(out));
  assert.deepEqual(out, { final: true, error: null });
});

test('arrivals in Chrome: detaching the only session publishes a lost record, and a new attachment of the tab never reuses a revision', async (t) => {
  const { page, url } = await prepare(t);
  const out = await page.evaluate(async (url) => {
    await arr.cdp.enableArrivals();
    const { targetId, sessionId } = await h.open(url);
    const tabId = Number(targetId);
    const { proof, w0 } = await arr.proven(tabId);
    const mark = arr.log.length;
    await h.cdp.send('Target.detachFromTarget', { sessionId });
    const lost = await h.until(() =>
      arr.log.slice(mark).find((entry) => entry.kind === 'moved' && entry.lost)
    );
    const gone = await arr.outcome(arr.cdp.fence(tabId, proof));
    await h.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const next = await arr.proven(tabId);
    const old = await arr.outcome(arr.cdp.fence(tabId, proof));
    const seen = arr.log
      .slice(0, arr.log.indexOf(lost) + 1)
      .flatMap((entry) =>
        entry.kind === 'moved'
          ? [entry.framesRevision, entry.ingress]
          : [entry.arrival?.framesRevision, entry.arrival?.ingress]
      )
      .filter((value) => typeof value === 'number');
    await h.close(targetId);
    return {
      lost: lost && {
        tab: lost.tabId === tabId,
        revision: lost.framesRevision === proof.revision,
      },
      gone,
      old,
      greater: next.proof.revision > Math.max(w0.ingress, ...seen),
    };
  }, url);
  t.diagnostic(JSON.stringify(out));
  assert.deepEqual(out.lost, { tab: true, revision: true });
  assert.deepEqual(out.gone, { error: MOVED });
  assert.deepEqual(out.old, { error: MOVED });
  assert.equal(out.greater, true);
});

test('arrivals in Chrome: a Fetch pause handed to the next owner at an unchanged revision is not fresh and keeps its ingress', async (t) => {
  const { page, url, n } = await prepare(t);
  const out = await page.evaluate(
    async ({ url, n }) => {
      await arr.cdp.enableArrivals();
      const { targetId, sessionId } = await h.open(url);
      const tabId = Number(targetId);
      const other = (await h.cdp.send('Target.attachToTarget', { targetId, flatten: true }))
        .sessionId;
      for (const session of [sessionId, other])
        await h.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*hand-off*' }] }, session);
      const { proof, w0 } = await arr.proven(tabId);
      const target = `https://ordinary.test/data?n=hand-off-${n}`;
      const paused = () =>
        arr.events('Fetch.requestPaused', (entry) => entry.params?.request?.url === target);
      const fetched = h.evaluate(
        sessionId,
        `fetch(${JSON.stringify(target)}).then((r) => r.text())`
      );
      const first = await h.until(() => paused()[0]);
      await h.cdp.send(
        'Fetch.continueRequest',
        { requestId: first.params.requestId },
        first.sessionId
      );
      const handed = await h.until(() => paused()[1]);
      await h.cdp.send(
        'Fetch.continueRequest',
        { requestId: handed.params.requestId },
        handed.sessionId
      );
      const body = await fetched;
      const still = await arr.fence(tabId, proof);
      await h.close(targetId);
      return {
        owners: [first.sessionId === sessionId, handed.sessionId === other],
        first: { fresh: first.arrival.fresh, eligible: arr.eligible(first, w0) },
        handed: {
          fresh: handed.arrival.fresh,
          eligible: arr.eligible(handed, w0),
          ingress: handed.arrival.ingress === first.arrival.ingress,
          revision: handed.arrival.framesRevision === proof.revision,
        },
        body,
        still: Boolean(still.result),
      };
    },
    { url, n }
  );
  t.diagnostic(JSON.stringify(out));
  assert.deepEqual(out.owners, [true, true]);
  assert.deepEqual(out.first, { fresh: true, eligible: true });
  assert.deepEqual(out.handed, { fresh: false, eligible: false, ingress: true, revision: true });
  assert.match(String(out.body), /^real-hand-off-/);
  assert.equal(out.still, true);
});

test('arrivals in Chrome: a frame navigation that arrives while the frame is loading is not fresh', async (t) => {
  const { page, url } = await prepare(t);
  const out = await page.evaluate(async (url) => {
    await arr.cdp.enableArrivals();
    const { targetId, sessionId } = await h.open(url);
    const tabId = Number(targetId);
    const { proof } = await arr.proven(tabId);
    const mark = arr.log.length;
    const landed = await h.land(sessionId, `${url}&again=1`);
    const navigated = arr.log
      .slice(mark)
      .filter(
        (entry) =>
          entry.kind === 'event' &&
          entry.method === 'Page.frameNavigated' &&
          !entry.params?.frame?.parentId
      );
    await h.close(targetId);
    return {
      landed: Boolean(landed),
      navigated: navigated.map((entry) => ({
        fresh: entry.arrival?.fresh ?? null,
        moved: entry.arrival?.framesRevision > proof.revision,
      })),
    };
  }, url);
  t.diagnostic(JSON.stringify(out));
  assert.equal(out.landed, true);
  assert.ok(out.navigated.length > 0);
  for (const row of out.navigated) assert.deepEqual(row, { fresh: false, moved: true });
});

async function workers() {
  const { targetInfos } = await chrome.cdp.send('Target.getTargets');
  return targetInfos.filter((info) => info.type === 'service_worker' && info.url === WORKER);
}

test('arrivals in Chrome: after the service worker restarts, nothing issued before it is live or accepted, and a new proof on the new connection is', async (t) => {
  const { page, url, n } = await prepare(t);
  const old = await page.evaluate(
    async ({ url, n }) => {
      await arr.cdp.enableArrivals();
      const { targetId, sessionId } = await h.open(url);
      const tabId = Number(targetId);
      await h.cdp.send('Network.enable', {}, sessionId);
      const { proof, w0 } = await arr.proven(tabId);
      const target = `https://ordinary.test/data?n=before-restart-${n}`;
      await h.evaluate(sessionId, `fetch(${JSON.stringify(target)}).then((r) => r.text())`);
      const sent = await h.until(
        () =>
          arr.events(
            'Network.requestWillBeSent',
            (entry) => entry.params?.request?.url === target
          )[0]
      );
      const event = h.events.findLast(
        (message) =>
          message.method === 'Network.requestWillBeSent' && message.params?.request?.url === target
      );
      globalThis.before = { tabId, targetId, proof, w0, event };
      const seen = arr.log
        .flatMap((entry) =>
          entry.kind === 'moved'
            ? [entry.framesRevision, entry.ingress]
            : [entry.arrival?.framesRevision, entry.arrival?.ingress]
        )
        .filter((value) => typeof value === 'number');
      return {
        live: [arr.cdp.live(proof), arr.cdp.live(w0), arr.cdp.live(event)],
        stamped: Boolean(sent?.arrival) && Boolean(arr.cdp.arrival(event)),
        highest: Math.max(w0.ingress, ...seen),
      };
    },
    { url, n }
  );
  await page.send('ServiceWorker.enable');
  await page.send('ServiceWorker.stopAllWorkers');
  await page.send('ServiceWorker.disable');
  let stopped = false;
  for (let i = 0; i < 100 && !stopped; i++) {
    stopped = (await workers()).length === 0;
    if (!stopped) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const out = await page.evaluate(async (url) => {
    const { tabId, targetId, proof, w0, event } = globalThis.before;
    const retired = await h.until(() => arr.state.retired > 0);
    const dead = [arr.cdp.live(proof), arr.cdp.live(w0), arr.cdp.live(event)];
    const arrival = arr.cdp.arrival(event) ?? null;
    const local = [];
    for (const [record, since] of [
      [proof, undefined],
      [proof, w0.ingress],
      [w0, w0.ingress],
      [{ ...proof }, undefined],
      [structuredClone(proof), undefined],
      [{ revision: proof.revision, rootLoaderId: proof.rootLoaderId }, undefined],
    ])
      local.push((await arr.outcome(arr.cdp.fence(tabId, record, since))).error);
    const closed = await h.attempt('Target.closeTarget', { targetId });
    const reopened = await h.open(url);
    const nextTab = Number(reopened.targetId);
    const attached = { sessionId: reopened.sessionId };
    const current = await arr.proof(nextTab);
    const unopted = (await arr.outcome(arr.cdp.fence(nextTab, current))).error;
    await arr.cdp.enableArrivals();
    const next = await arr.proven(nextTab);
    const final = await arr.fence(nextTab, next.proof, next.w0.ingress);
    const stale = [
      (await arr.outcome(arr.cdp.fence(tabId, proof))).error,
      (await arr.outcome(arr.cdp.fence(nextTab, proof))).error,
      arr.cdp.live(proof),
      arr.cdp.arrival(event) ?? null,
    ];
    await h.close(reopened.targetId);
    return {
      closed: closed.error ?? null,
      retired: Boolean(retired) && arr.state.retired,
      dead,
      arrival,
      local,
      attached: Boolean(attached.sessionId),
      unopted,
      next: {
        live: arr.cdp.live(next.proof),
        revision: next.proof.revision,
        ingress: next.w0.ingress,
        final: Boolean(final.result) && final.result.ingress > next.w0.ingress,
      },
      stale,
    };
  }, `${url}&after=restart`);
  t.diagnostic(JSON.stringify({ stopped, ...out }));
  assert.deepEqual(old.live, [true, true, true]);
  assert.equal(old.stamped, true);
  assert.equal(stopped, true);
  assert.equal(out.retired, 1);
  assert.deepEqual(out.dead, [false, false, false]);
  assert.equal(out.arrival, null);
  assert.deepEqual(out.local, Array(6).fill(UNISSUED));
  assert.equal(out.attached, true);
  assert.equal(out.unopted, OFF);
  assert.equal(out.next.live, true);
  assert.ok(out.next.revision > old.highest && out.next.ingress > old.highest);
  assert.equal(out.next.final, true);
  assert.equal(out.closed, null);
  assert.deepEqual(out.stale, [UNISSUED, UNISSUED, false, null]);
});
