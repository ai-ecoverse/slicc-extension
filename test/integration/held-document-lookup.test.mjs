import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';
import { install } from './client.mjs';
import { extId } from './extension-page.mjs';

const SEVEN = 'https://seven.sliccy.ai/';
let chrome;
before(async () => {
  chrome = await launch();
});
after(() => chrome?.close());

test('target lookups answer while a blank tab holds its first document at a Fetch request pause', async (t) => {
  const page = await chrome.visit(t, SEVEN);
  await page.evaluate(install, 'seven', extId);
  const url = `https://ordinary.test/page-api-doc?who=held-document-${Date.now()}`;
  const out = await page.evaluate(async (url) => {
    const cdp = globalThis.sliccExtension.cdp;
    const paused = [];
    cdp.on((event) => {
      if (event.method === 'Fetch.requestPaused') paused.push(event);
    });
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send(
      'Fetch.enable',
      { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] },
      sessionId
    );
    const navigation = cdp.send('Page.navigate', { url }, sessionId);
    for (let i = 0; i < 200 && !paused.length; i++) await new Promise((ok) => setTimeout(ok, 50));
    const timed = async (method, params) => {
      const began = performance.now();
      const result = await cdp.send(method, params);
      return { result, ms: performance.now() - began };
    };
    const one = await timed('Target.getTargetInfo', { targetId });
    const all = await timed('Target.getTargets', {});
    await cdp.send('Fetch.continueRequest', { requestId: paused[0].params.requestId }, sessionId);
    await navigation;
    let settled;
    for (let i = 0; i < 100; i++) {
      settled = (await cdp.send('Target.getTargetInfo', { targetId })).targetInfo;
      if (settled.url === url) break;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    await cdp.send('Target.closeTarget', { targetId });
    return { targetId, one, all, settled };
  }, url);
  const held = out.one.result.targetInfo;
  assert.ok(out.one.ms < 1000, `getTargetInfo took ${out.one.ms} ms`);
  assert.ok(out.all.ms < 1000, `getTargets took ${out.all.ms} ms`);
  assert.equal(held.targetId, out.targetId);
  assert.equal(held.type, 'page');
  assert.equal(held.attached, true);
  assert.equal(held.url, 'about:blank');
  assert.equal(held.title, '');
  assert.ok(out.all.result.targetInfos.some((info) => info.targetId === out.targetId));
  assert.equal(out.settled.url, url);
});
