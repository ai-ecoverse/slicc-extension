import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';
import { install } from './client.mjs';
import { extId } from './extension-page.mjs';

const SEVEN = 'https://seven.sliccy.ai/';
const DELAY = 8000;
let chrome;
before(async () => {
  chrome = await launch();
});
after(() => chrome?.close());

async function probe(tabId) {
  const { targetId } = await chrome.cdp.send('Target.createTarget', {
    url: `chrome-extension://${extId}/manifest.json`,
  });
  const { sessionId } = await chrome.cdp.send('Target.attachToTarget', { targetId, flatten: true });
  for (let i = 0; i < 50; i++) {
    const answer = await chrome.cdp.send(
      'Runtime.evaluate',
      {
        expression: `chrome.tabs.get(${tabId}).then(({ status, url, pendingUrl, title }) => ({ status, url, pendingUrl, title }))`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId
    );
    if (answer.result?.value) {
      await chrome.cdp.send('Target.closeTarget', { targetId }).catch(() => undefined);
      return answer.result.value;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const kinds = { 'Page.navigate': 'navigate', 'a location change from the page': 'location' };

for (const [kind, how] of Object.entries(kinds)) {
  test(`target lookups answer at once while an attached blank tab's first load waits on a slow server: ${kind}`, async (t) => {
    const page = await chrome.visit(t, SEVEN);
    await page.evaluate(install, 'seven', extId);
    const url = `https://ordinary.test/frame-body?who=slow&n=${Date.now()}&delay=${DELAY}`;
    const { targetId, sessionId } = await page.evaluate(async () => {
      const { targetId } = await h.cdp.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await h.cdp.send('Target.attachToTarget', { targetId, flatten: true });
      await h.cdp.send('Page.enable', {}, sessionId);
      globalThis.seen = [];
      h.cdp.on((event) => {
        if (event.sessionId === sessionId && event.method?.startsWith('Page.'))
          seen.push({ method: event.method, at: Math.round(performance.now()) });
      });
      return { targetId, sessionId };
    });
    const before = await probe(targetId);
    await page.evaluate(
      ({ how, url, sessionId }) => {
        globalThis.navigation = (
          how === 'navigate'
            ? h.cdp.send('Page.navigate', { url }, sessionId)
            : h.cdp.send(
                'Runtime.evaluate',
                { expression: `location.href = ${JSON.stringify(url)}` },
                sessionId
              )
        ).catch(() => undefined);
      },
      { how, url, sessionId }
    );
    const started = await page.evaluate(async () => {
      for (let i = 0; i < 60; i++) {
        if (seen.some(({ method }) => method === 'Page.frameStartedLoading')) break;
        await h.sleep(50);
      }
      await h.sleep(300);
      return seen.slice();
    });
    const pending = await probe(targetId);
    const out = await page.evaluate(async (targetId) => {
      const timed = async (method, params) => {
        const began = performance.now();
        const result = await h.cdp.send(method, params);
        return { result, ms: Math.round(performance.now() - began) };
      };
      const one = await timed('Target.getTargetInfo', { targetId });
      const all = await timed('Target.getTargets', {});
      return { one, all };
    }, targetId);
    const later = await probe(targetId);
    const settled = await page.evaluate(
      async ({ targetId, url }) => {
        let info;
        for (let i = 0; i < 150; i++) {
          info = (await h.cdp.send('Target.getTargetInfo', { targetId })).targetInfo;
          if (info.url === url && info.title === 'body') break;
          await h.sleep(100);
        }
        await navigation;
        await h.cdp.send('Target.closeTarget', { targetId });
        return { info, seen };
      },
      { targetId, url }
    );
    t.diagnostic(
      JSON.stringify({
        kind,
        before,
        pending,
        later,
        started,
        one: out.one,
        allMs: out.all.ms,
        seen: settled.seen,
      })
    );
    const loading = out.one.result.targetInfo;
    assert.ok(out.one.ms < 1000, `getTargetInfo took ${out.one.ms} ms`);
    assert.ok(out.all.ms < 1000, `getTargets took ${out.all.ms} ms`);
    assert.equal(loading.targetId, targetId);
    assert.equal(loading.type, 'page');
    assert.equal(loading.attached, true);
    assert.equal(loading.url, 'about:blank');
    assert.equal(loading.title, '');
    assert.ok(out.all.result.targetInfos.some((info) => info.targetId === targetId));
    assert.equal(settled.info.url, url);
    assert.equal(settled.info.title, 'body');
  });
}
