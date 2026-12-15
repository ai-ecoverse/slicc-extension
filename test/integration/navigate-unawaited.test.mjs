import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';
import { install } from './client.mjs';
import { extId } from './extension-page.mjs';

let chrome;
before(async () => {
  chrome = await launch();
});
after(() => chrome?.close());

const entry = 'https://seven.sliccy.ai/';
const BUDGET = 5000;
let serial = 0;

async function client(t) {
  const page = await chrome.visit(t, entry);
  await page.evaluate(install, 'seven', extId);
  return page;
}

async function measure(page, negotiate, n) {
  return page.evaluate(
    async (negotiate, n) => {
      if (negotiate) await globalThis.sliccExtension.cdp.enableArrivals();
      const created = await h.attempt('Target.createTarget', { url: 'about:blank' });
      const targetId = created.result?.targetId;
      const attached = await h.attempt('Target.attachToTarget', { targetId, flatten: true });
      const s = attached.result?.sessionId;
      await h.attempt('Page.enable', {}, s);
      const url = `https://ordinary.test/doc?n=${n}`;
      const started = performance.now();
      const navigation = h.attempt('Page.navigate', { url }, s);
      let elapsed = null;
      for (let i = 0; i < 400 && elapsed === null; i++) {
        const href = await h.evaluate(s, 'document.readyState === "complete" ? location.href : ""');
        if (href === url) elapsed = Math.round(performance.now() - started);
        else await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const reply = await navigation;
      await h.attempt('Target.closeTarget', { targetId });
      return {
        sessionId: Boolean(s),
        elapsed,
        replied: Boolean(reply.result) && !reply.error,
        negotiated: Boolean(negotiate),
      };
    },
    negotiate,
    n
  );
}

test('seven: a Page.navigate sent without awaiting its reply is dispatched at once on a connection that did not negotiate arrivals', async (t) => {
  const page = await client(t);
  const out = await measure(page, false, `plain${++serial}${Date.now()}`);
  t.diagnostic(JSON.stringify(out));
  assert.equal(out.sessionId, true);
  assert.ok(out.elapsed !== null && out.elapsed < BUDGET, `loaded after ${out.elapsed} ms`);
  assert.equal(out.replied, true);
});

test('seven: a Page.navigate sent without awaiting its reply is dispatched at once on a connection that negotiated arrivals', async (t) => {
  const page = await client(t);
  const has = await page.evaluate(() => globalThis.sliccExtension.cdp.arrivals === 1);
  if (!has) {
    t.skip('this build has no arrivals');
    return;
  }
  const out = await measure(page, true, `arrivals${++serial}${Date.now()}`);
  t.diagnostic(JSON.stringify(out));
  assert.equal(out.sessionId, true);
  assert.ok(out.elapsed !== null && out.elapsed < BUDGET, `loaded after ${out.elapsed} ms`);
  assert.equal(out.replied, true);
});
