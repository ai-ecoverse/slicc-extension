import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';
import { install } from './client.mjs';
import { extId } from './extension-page.mjs';

const WORKER = `chrome-extension://${extId}/background.js`;
const SEVEN = 'https://seven.sliccy.ai/';
const TAKEN = /^Another debugger is already attached to the tab with id: \d+\.$/;
let chrome;
let serial = 0;
before(async () => {
  chrome = await launch();
});
after(() => chrome?.close());

function watchRetired() {
  globalThis.retired = 0;
  globalThis.sliccExtension.cdp.onRetired(() => {
    globalThis.retired += 1;
  });
  return true;
}

async function prepare(t) {
  const page = await chrome.visit(t, SEVEN);
  await page.evaluate(install, 'seven', extId);
  await page.evaluate(watchRetired);
  serial += 1;
  return {
    page,
    url: `https://ordinary.test/page-api-doc?who=restart-attach-${serial}-${Date.now()}`,
  };
}

async function workers() {
  const { targetInfos } = await chrome.cdp.send('Target.getTargets');
  return targetInfos.filter((info) => info.type === 'service_worker' && info.url === WORKER);
}

async function stopWorker(page) {
  await page.send('ServiceWorker.enable');
  await page.send('ServiceWorker.stopAllWorkers');
  await page.send('ServiceWorker.disable');
  for (let i = 0; i < 100; i++) {
    if ((await workers()).length === 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

function opened(url) {
  return h.open(url).then(async ({ targetId, sessionId }) => {
    await h.cdp.send('Network.enable', {}, sessionId);
    globalThis.held = { targetId, sessionId };
    return { targetId, sessionId, href: await h.evaluate(sessionId, 'location.href') };
  });
}

test('restart-attach in Chrome: a tab the stopped service worker left attached attaches again from the page, and the old session is gone', async (t) => {
  const { page, url } = await prepare(t);
  const old = await page.evaluate(opened, url);
  const stopped = await stopWorker(page);
  const out = await page.evaluate(async () => {
    const { targetId, sessionId } = globalThis.held;
    const retired = Boolean(await h.until(() => globalThis.retired > 0));
    const stale = await h.attempt(
      'Runtime.evaluate',
      { expression: '1 + 1', returnByValue: true },
      sessionId
    );
    const again = await h.attempt('Target.attachToTarget', { targetId, flatten: true });
    const href = again.result ? await h.evaluate(again.result.sessionId, 'location.href') : null;
    const closed = await h.attempt('Target.closeTarget', { targetId });
    return {
      retired,
      stale: stale.error ?? null,
      again: again.error ?? null,
      href,
      closed: closed.error ?? null,
    };
  });
  t.diagnostic(JSON.stringify({ old, stopped, ...out }));
  assert.ok(old.href.startsWith(url));
  assert.equal(stopped, true);
  assert.equal(out.retired, true);
  assert.match(out.stale, /^No tab attached for sessionId: /);
  assert.equal(out.again, null);
  assert.ok(out.href.startsWith(url));
  assert.equal(out.closed, null);
});

test("restart-attach in Chrome: two connections' tabs both attach again after a restart, and one connection's attempt on the other's tab leaves it attached", async (t) => {
  const first = await prepare(t);
  const second = await prepare(t);
  const a = await first.page.evaluate(opened, first.url);
  const b = await second.page.evaluate(opened, second.url);
  const stopped = await stopWorker(first.page);
  const reattach = async () => {
    const { targetId } = globalThis.held;
    await h.until(() => globalThis.retired > 0);
    const again = await h.attempt('Target.attachToTarget', { targetId, flatten: true });
    globalThis.held.sessionId = again.result?.sessionId;
    globalThis.mark = h.events.length;
    return again.error ?? null;
  };
  const againA = await first.page.evaluate(reattach);
  const againB = await second.page.evaluate(reattach);
  const taken = await first.page.evaluate(
    (targetId) => h.attempt('Target.attachToTarget', { targetId, flatten: true }),
    b.targetId
  );
  const kept = await second.page.evaluate(async () => {
    const { targetId, sessionId } = globalThis.held;
    await h.sleep(500);
    const href = await h.evaluate(sessionId, 'location.href');
    const detached = h.events
      .slice(globalThis.mark)
      .some(
        (event) =>
          event.method === 'Target.detachedFromTarget' && event.params?.sessionId === sessionId
      );
    const closed = await h.attempt('Target.closeTarget', { targetId });
    return { href, detached, closed: closed.error ?? null };
  });
  const closedA = await first.page.evaluate(async () => {
    const closed = await h.attempt('Target.closeTarget', { targetId: globalThis.held.targetId });
    return closed.error ?? null;
  });
  t.diagnostic(JSON.stringify({ a, b, stopped, againA, againB, taken, kept, closedA }));
  assert.notEqual(a.targetId, b.targetId);
  assert.equal(stopped, true);
  assert.equal(againA, null);
  assert.equal(againB, null);
  assert.match(taken.error, TAKEN);
  assert.equal(kept.detached, false);
  assert.ok(kept.href.startsWith(second.url));
  assert.equal(kept.closed, null);
  assert.equal(closedA, null);
});
