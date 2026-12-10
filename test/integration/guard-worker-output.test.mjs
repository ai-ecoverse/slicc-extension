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

const frame = (host, p, o = {}) => {
  const q = new URLSearchParams({ p });
  for (const src of o.f ?? []) q.append('f', src);
  if (o.k) q.set('k', o.k);
  if (o.dl) q.set('dl', String(o.dl));
  return `https://${host}/wt/frame?${q}`;
};

let serial = 0;

async function attach({ url, settle }) {
  const start = h.messages.length;
  const { targetId } = await h.cdp.send('Target.createTarget', { url });
  await h.sleep(settle);
  const { sessionId } = await h.cdp.send('Target.attachToTarget', { targetId, flatten: true });
  globalThis.__wt = { start, targetId, sessionId, live: true };
  h.cdp.on((event) => {
    if (!globalThis.__wt?.live || event.sessionId !== sessionId) return;
    if (event.method === 'Fetch.requestPaused')
      void h.attempt('Fetch.continueRequest', { requestId: event.params.requestId }, sessionId);
  });
  await h.attempt('Target.setDiscoverTargets', { discover: false });
  await h.attempt('Target.setDiscoverTargets', { discover: true, filter: [{ type: 'page' }] });
  await h.attempt(
    'Target.setAutoAttach',
    { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
    sessionId
  );
  for (const method of ['Network.enable', 'Runtime.enable', 'Log.enable', 'Console.enable'])
    await h.attempt(method, {}, sessionId);
  await h.attempt('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId);
  return true;
}

async function collect() {
  const { start, targetId, sessionId } = globalThis.__wt;
  const ids = new Set();
  for (const text of h.messages.slice(start)) {
    const event = JSON.parse(text);
    if (event.sessionId === sessionId && typeof event.params?.requestId === 'string')
      ids.add(event.params.requestId);
  }
  for (const requestId of [...ids].slice(0, 50))
    await h.attempt('Network.getResponseBody', { requestId }, sessionId);
  globalThis.__wt.live = false;
  await h.attempt('Fetch.disable', {}, sessionId);
  await h.close(targetId);
  return h.messages.slice(start);
}

async function observe(t, url, p) {
  const page = await chrome.visit(t, 'https://seven.sliccy.ai/');
  await page.evaluate(install, 'seven', extId);
  await page.evaluate(attach, { url, settle: 1500 });
  const from = chrome.site.workers.hits.length;
  const ran = () =>
    chrome.site.workers.hits
      .slice(from)
      .filter(
        (hit) =>
          hit.u === `U${chrome.site.workers.marks.get(p)}` &&
          hit.auth === `Bearer A${chrome.site.workers.marks.get(p)}`
      ).length;
  const deadline = Date.now() + 15000;
  while (ran() < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.ok(ran() >= 3, 'the worker runs after the client attaches');
  const messages = await page.evaluate(collect);
  const mark = chrome.site.workers.marks.get(p);
  return { mark, messages, carrying: messages.filter((text) => text.includes(mark)) };
}

for (const kind of ['script', 'blob']) {
  test(`a ${kind} worker of a same-site protected frame never reaches the client`, async (t) => {
    const p = `protected${kind}${++serial}`;
    const url = frame('echo.sliccy.ai', `${p}t`, {
      f: [frame('vault.sliccy.ai', p, { k: kind, dl: 2500 })],
    });
    const { carrying } = await observe(t, url, p);
    assert.deepEqual(
      carrying.map((text) => JSON.parse(text).method ?? 'result'),
      []
    );
  });

  test(`control: a ${kind} worker of an ordinary page reaches the client`, async (t) => {
    const p = `ordinary${kind}${++serial}`;
    const url = frame('ordinary.test', p, { k: kind, dl: 2500 });
    const { mark, carrying } = await observe(t, url, p);
    const has = (method, token) =>
      carrying.some((text) => JSON.parse(text).method === method && text.includes(token + mark));
    assert.ok(has('Log.entryAdded', 'L'), 'console output');
    assert.ok(has('Log.entryAdded', 'X'), 'thrown error');
    assert.ok(has('Fetch.requestPaused', 'A'), 'request');
  });
}
