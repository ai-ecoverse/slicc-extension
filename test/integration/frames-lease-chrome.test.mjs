import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';
import { install } from './client.mjs';
import { extId } from './extension-page.mjs';

const MOVED = 'slicc: refused: frames revision moved';
let chrome;
let serial = 0;
before(async () => {
  chrome = await launch();
});
after(() => chrome?.close());

function helpers(MOVED) {
  const cdp = globalThis.sliccExtension.cdp;
  const outcome = (promise) =>
    promise.then(
      (result) => ({ result }),
      (error) => ({ error: error.message, stage: error.framesLeaseStage ?? null })
    );
  async function lease(tabId) {
    let last;
    for (let i = 0; i < 100; i++) {
      try {
        const reply = await globalThis.sliccExtension.frames(tabId);
        return { framesRevision: reply.revision, rootLoaderId: reply.rootLoaderId };
      } catch (error) {
        last = error.message;
        await h.sleep(100);
      }
    }
    throw new Error(`no frames reply: ${last}`);
  }
  async function leased(tabId, method, params, sessionId) {
    let last;
    for (let i = 0; i < 10; i++) {
      const framesLease = await lease(tabId);
      last = await outcome(cdp.send(method, params, sessionId, framesLease));
      if (!last.error) return { ...last, framesLease };
      if (last.error !== MOVED || last.stage !== 'not-dispatched') return last;
      await h.sleep(200);
    }
    return last;
  }
  function frame(sessionId, src) {
    return h.evaluate(
      sessionId,
      `new Promise((resolve, reject) => { const f = document.createElement('iframe'); f.id = 'lease-frame'; f.onload = () => resolve(true); f.onerror = () => reject(new Error('frame')); f.src = ${JSON.stringify(src)}; document.body.append(f); })`
    );
  }
  globalThis.lease = { cdp, outcome, lease, leased, frame };
  return true;
}

async function prepare(t) {
  const page = await chrome.visit(t, 'https://seven.sliccy.ai/');
  await page.evaluate(install, 'seven', extId);
  await page.evaluate(helpers, MOVED);
  serial += 1;
  return {
    page,
    url: `https://ordinary.test/page-api-doc?who=lease-${serial}-${Date.now()}`,
    child: `https://other.test/frame-body?who=lease&n=${serial}`,
  };
}

test('frames lease in Chrome: captures run with a current revision and are refused once a cross-process iframe attaches or detaches', async (t) => {
  const { page, url, child } = await prepare(t);
  const out = await page.evaluate(
    async ({ url, child }) => {
      const { targetId, sessionId } = await h.open(url);
      const tabId = Number(targetId);
      const shot = { format: 'png' };
      const view = (answer) => ({
        data: Boolean(answer.result?.data),
        error: answer.error ?? null,
        stage: answer.stage ?? null,
      });
      const out = { marker: lease.cdp.framesLease };
      const first = await lease.leased(tabId, 'Page.captureScreenshot', shot, sessionId);
      out.first = view(first);
      out.plain = view(
        await lease.outcome(lease.cdp.send('Page.captureScreenshot', shot, sessionId))
      );
      out.framed = await lease.frame(sessionId, child);
      out.attached = view(
        await lease.outcome(
          lease.cdp.send('Page.captureScreenshot', shot, sessionId, first.framesLease)
        )
      );
      const second = await lease.leased(tabId, 'Page.captureScreenshot', shot, sessionId);
      out.second = view(second);
      out.renewed = second.framesLease?.framesRevision !== first.framesLease?.framesRevision;
      out.removed = await h.evaluate(
        sessionId,
        '(document.getElementById("lease-frame").remove(), true)'
      );
      await h.sleep(500);
      out.detached = view(
        await lease.outcome(
          lease.cdp.send('Page.captureScreenshot', shot, sessionId, second.framesLease)
        )
      );
      out.after = view(
        await lease.outcome(lease.cdp.send('Page.captureScreenshot', shot, sessionId))
      );
      await h.close(targetId);
      return out;
    },
    { url, child }
  );
  t.diagnostic(JSON.stringify(out));
  assert.equal(out.marker, 1);
  assert.deepEqual(out.first, { data: true, error: null, stage: null });
  assert.deepEqual(out.plain, { data: true, error: null, stage: null });
  assert.equal(out.framed, true);
  assert.deepEqual(out.attached, { data: false, error: MOVED, stage: 'not-dispatched' });
  assert.deepEqual(out.second, { data: true, error: null, stage: null });
  assert.equal(out.renewed, true);
  assert.equal(out.removed, true);
  assert.deepEqual(out.detached, { data: false, error: MOVED, stage: 'not-dispatched' });
  assert.deepEqual(out.after, { data: true, error: null, stage: null });
});

test('frames lease in Chrome: a leased screencast stops with one notification when a cross-process iframe attaches, and a later cast streams', async (t) => {
  const { page, url, child } = await prepare(t);
  const out = await page.evaluate(
    async ({ url, child }) => {
      const { targetId, sessionId } = await h.open(url);
      const tabId = Number(targetId);
      const events = [];
      const off = lease.cdp.on((message) => {
        if (
          message.sessionId === sessionId &&
          (message.method === 'Page.screencastFrame' || message.method === 'slicc.framesLeaseLost')
        )
          events.push(message);
      });
      const isFrame = (event) => event.method === 'Page.screencastFrame';
      const isLost = (event) => event.method === 'slicc.framesLeaseLost';
      const paint = (colour) =>
        h.evaluate(sessionId, `(document.body.style.background = ${JSON.stringify(colour)}, true)`);
      await lease.cdp.send(
        'Emulation.setDeviceMetricsOverride',
        { width: 800, height: 600, deviceScaleFactor: 1, mobile: false },
        sessionId
      );
      await paint('rgb(20, 180, 60)');
      await h.sleep(1000);
      const warmed = await lease.outcome(
        lease.cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId)
      );
      const cast = { format: 'jpeg', quality: 50, everyNthFrame: 1 };
      const started = await lease.leased(tabId, 'Page.startScreencast', cast, sessionId);
      await paint('rgb(0, 0, 255)');
      const first = await h.until(() => events.find(isFrame), 10000);
      const acked = first
        ? await lease.outcome(
            lease.cdp.send(
              'Page.screencastFrameAck',
              { sessionId: first.params.sessionId },
              sessionId
            )
          )
        : { error: 'no frame' };
      const framed = await lease.frame(sessionId, child);
      const lost = await h.until(() => events.find(isLost), 10000);
      const at = events.indexOf(lost);
      await paint('rgb(255, 0, 0)');
      await h.sleep(1500);
      const withheld = events.slice(at + 1).filter(isFrame).length;
      const token = events.slice(0, at).filter(isFrame).at(-1)?.params.sessionId;
      const stale = await lease.outcome(
        lease.cdp.send('Page.screencastFrameAck', { sessionId: token }, sessionId)
      );
      const mark = events.length;
      const restarted = await lease.outcome(
        lease.cdp.send('Page.startScreencast', cast, sessionId)
      );
      await paint('rgb(0, 255, 0)');
      const fresh = await h.until(() => events.slice(mark).find(isFrame), 10000);
      const stopped = await lease.outcome(lease.cdp.send('Page.stopScreencast', {}, sessionId));
      off();
      await h.close(targetId);
      return {
        warmed: Boolean(warmed.result?.data),
        started: started.error ?? null,
        first: Boolean(first?.params?.data),
        acked: acked.error ?? null,
        framed,
        lost: events.filter(isLost).map((event) => ({ ...event })),
        withheld,
        stale: { error: stale.error ?? null, stage: stale.stage ?? null },
        restarted: restarted.error ?? null,
        fresh: Boolean(fresh?.params?.data),
        stopped: stopped.error ?? null,
        sessionId,
      };
    },
    { url, child }
  );
  t.diagnostic(JSON.stringify({ ...out, lost: out.lost.length }));
  assert.equal(out.warmed, true);
  assert.equal(out.started, null);
  assert.equal(out.first, true);
  assert.equal(out.acked, null);
  assert.equal(out.framed, true);
  assert.deepEqual(out.lost, [
    {
      method: 'slicc.framesLeaseLost',
      params: { sessionId: out.sessionId },
      sessionId: out.sessionId,
    },
  ]);
  assert.equal(out.withheld, 0);
  assert.deepEqual(out.stale, { error: MOVED, stage: 'not-dispatched' });
  assert.equal(out.restarted, null);
  assert.equal(out.fresh, true);
  assert.equal(out.stopped, null);
});
