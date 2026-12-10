import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
import { launch } from './chrome.mjs';
import { playwrightBridge } from './playwright-bridge.mjs';

const quiet = { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
const offline = { ...quiet, offline: true };
const on = [
  ['Network.emulateNetworkConditions', offline],
  ['Network.overrideNetworkState', offline],
  [
    'Network.emulateNetworkConditionsByRule',
    { matchedNetworkConditions: [{ urlPattern: '', ...offline }] },
  ],
];
const off = [
  ['Network.emulateNetworkConditions', quiet],
  ['Network.overrideNetworkState', quiet],
  ['Network.emulateNetworkConditionsByRule', { matchedNetworkConditions: [] }],
];
const cache = [
  ['Network.setCacheDisabled', { cacheDisabled: true }],
  ['Network.setCacheDisabled', { cacheDisabled: false }],
];
const SITE = 'if (networkSetting(method, params))';

async function unscoped(paths) {
  const path = join(paths[0], 'cdp.js');
  const source = await readFile(path, 'utf8');
  assert.ok(source.includes(SITE), 'network setting site');
  await writeFile(path, source.replace(SITE, 'if (false)'));
}

const browsers = {};
before(async () => {
  [browsers.scoped, browsers.unscoped] = await Promise.all([
    launch(),
    launch({ prepare: unscoped }),
  ]);
});
after(() => Promise.all(Object.values(browsers).map((browser) => browser?.close())));

async function within(check, ms = 15000) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return last;
}

async function localFrames(target) {
  const { frameTree } = await target.send('Page.getFrameTree');
  const found = [];
  const pending = [frameTree];
  while (pending.length) {
    const node = pending.pop();
    found.push(node.frame);
    pending.push(...(node.childFrames ?? []));
  }
  return found;
}

async function embed(target, src) {
  await target.evaluate(async (src) => {
    const iframe = document.createElement('iframe');
    const loaded = new Promise((resolve) => {
      iframe.onload = resolve;
    });
    iframe.src = src;
    document.body.append(iframe);
    await loaded;
    return true;
  }, src);
}

async function local(target, url) {
  return within(async () =>
    (await localFrames(target)).find((frame) => frame.url === url && frame.parentId)
  );
}

async function inFrame(target, url, expression) {
  const frame = await local(target, url);
  assert.ok(frame, `${url} is a same-process frame`);
  const { executionContextId } = await target.send('Page.createIsolatedWorld', {
    frameId: frame.id,
    worldName: 'local-frame-settings-probe',
  });
  const { result, exceptionDetails } = await target.send('Runtime.evaluate', {
    expression,
    contextId: executionContextId,
    awaitPromise: true,
    returnByValue: true,
  });
  return exceptionDetails ? { error: exceptionDetails.exception?.description } : result.value;
}

function apply(seven, url, calls) {
  return seven.evaluate(
    async (url, calls) => {
      const { targetInfos } = await sliccExtension.cdp.send('Target.getTargets');
      const info = targetInfos.find((entry) => entry.url === url);
      if (!info) return [{ error: 'target not listed' }];
      const { sessionId } = await sliccExtension.cdp.send('Target.attachToTarget', {
        targetId: info.targetId,
        flatten: true,
      });
      const out = [];
      for (const [method, params] of calls) {
        try {
          await sliccExtension.cdp.send(method, params, sessionId);
          out.push({ method });
        } catch (error) {
          out.push({ method, error: String(error?.message ?? error) });
        }
      }
      return out;
    },
    url,
    calls
  );
}

async function page(browser, t, top, child) {
  const seven = await browser.visit(t, 'https://seven.sliccy.ai/');
  const target = await browser.visit(t, top);
  if (child) await embed(target, child);
  return { seven, target };
}

const admitted = (rows) =>
  assert.deepEqual(
    rows.filter((row) => row.error),
    []
  );
const onLine = (target) => target.evaluate(() => navigator.onLine);

const embeds = [
  ['apex', 'https://sliccy.ai/local-settings?n=apex', 'https://vault.sliccy.ai/doc?n=apex'],
  ['label', 'https://echo.sliccy.ai/local-settings?n=label', 'https://seven.sliccy.ai/doc?n=label'],
];

for (const [name, top, child] of embeds) {
  for (const variant of ['scoped', 'unscoped']) {
    test(`${variant}: a same-site ${name} embed of a protected frame scopes network emulation`, async (t) => {
      const browser = browsers[variant];
      const { seven, target } = await page(browser, t, top, child);
      assert.ok(await local(target, child), 'the protected frame shares the page process');
      const rows = await apply(seven, top, on);
      if (variant === 'scoped') {
        assert.deepEqual(
          rows.map((row) => row.error?.startsWith('slicc: refused:')),
          [true, true, true]
        );
        assert.equal(await onLine(target), true);
      } else {
        admitted(rows);
        assert.equal(await onLine(target), false);
      }
      admitted(await apply(seven, top, [...off, ...cache]));
      assert.equal(await onLine(target), true);
    });
  }
}

test('scoped: a nested same-process protected frame scopes network emulation', async (t) => {
  const top = 'https://sliccy.ai/local-settings?n=nested';
  const vault = 'https://vault.sliccy.ai/doc?n=nested';
  const middle = `https://echo.sliccy.ai/frame?src=${encodeURIComponent(vault)}`;
  const { seven, target } = await page(browsers.scoped, t, top, middle);
  assert.ok(await local(target, vault), 'the nested protected frame shares the page process');
  const rows = await apply(seven, top, on);
  assert.ok(rows.every((row) => row.error?.startsWith('slicc: refused:')));
  admitted(await apply(seven, top, off));
});

test('scoped: an ordinary page with an ordinary frame keeps network emulation', async (t) => {
  const top = 'https://ordinary.test/local-settings?n=plain';
  const child = 'https://ordinary.test/doc?n=plain';
  const { seven, target } = await page(browsers.scoped, t, top, child);
  assert.ok(await local(target, child));
  admitted(await apply(seven, top, on));
  assert.equal(await onLine(target), false);
  assert.equal(await inFrame(target, child, 'navigator.onLine'), false);
  admitted(await apply(seven, top, [...off, ...cache]));
  assert.equal(await onLine(target), true);
});

test('scoped: a cross-process protected frame keeps network emulation', async (t) => {
  const top = 'https://ordinary.test/local-settings?n=remote';
  const child = 'https://seven.sliccy.ai/doc?n=remote';
  const { seven, target } = await page(browsers.scoped, t, top, child);
  const { targetInfos } = await browsers.scoped.cdp.send('Target.getTargets', { filter: [{}] });
  assert.ok(targetInfos.some((info) => info.type === 'iframe' && info.url === child));
  assert.equal(
    (await localFrames(target)).some((frame) => frame.url === child),
    false,
    'the protected frame runs in its own process'
  );
  admitted(await apply(seven, top, on));
  assert.equal(await onLine(target), false);
  admitted(await apply(seven, top, off));
  assert.equal(await onLine(target), true);
});

const request =
  "fetch('https://upstream.test/hello', { mode: 'no-cors' }).then(() => true, () => false)";
const topRequest = (target) =>
  target.evaluate(() =>
    fetch('https://upstream.test/hello', { mode: 'no-cors' }).then(
      () => true,
      () => false
    )
  );
const upstreamOffline = [
  'Network.emulateNetworkConditionsByRule',
  { matchedNetworkConditions: [{ urlPattern: 'https://upstream.test/*', ...offline }] },
];
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quietly = (work) => work().catch(() => undefined);

async function restored(browser, t, variant, attempt) {
  const top = `https://sliccy.ai/local-settings?n=gained-${variant}-${attempt}`;
  const away = `https://sliccy.ai/local-settings?n=away-${variant}-${attempt}`;
  const child = `https://vault.sliccy.ai/doc?n=gained-${variant}-${attempt}`;
  const { seven, target } = await page(browser, t, top, child);
  assert.ok(await local(target, child), 'the protected frame shares the page process');
  await target.evaluate(() => {
    window.__kept = true;
    return true;
  });
  await target.goto(away);
  admitted(await apply(seven, away, [upstreamOffline]));
  const blocked = await topRequest(target);
  await target.send('Runtime.evaluate', { expression: 'setTimeout(() => history.back())' });
  const back = await within(() =>
    quietly(() =>
      target.evaluate(
        (top) =>
          location.href === top && document.readyState === 'complete' && (window.__kept ?? false),
        top
      )
    )
  );
  return { seven, target, top, child, blocked, back };
}

for (const variant of ['scoped', 'unscoped']) {
  test(`${variant}: a protected frame that joins the page process resets network emulation`, async (t) => {
    let found;
    const misses = [];
    for (let attempt = 0; attempt < 3 && !found; attempt++) {
      const tried = await restored(browsers[variant], t, variant, attempt);
      assert.equal(tried.blocked, false, 'the request rule is applied before the frame returns');
      if (tried.back === true && (await local(tried.target, tried.child))) found = tried;
      else misses.push(tried.back);
    }
    assert.ok(found, `setup: back-forward cache restore unavailable ${JSON.stringify(misses)}`);
    const { seven, target, top, child } = found;
    if (variant === 'scoped') {
      assert.equal(await within(() => quietly(() => topRequest(target))), true);
      assert.equal(await inFrame(target, child, request), true);
      assert.equal(await inFrame(target, child, 'navigator.onLine'), true);
      const again = await apply(seven, top, [upstreamOffline]);
      assert.match(again[0].error ?? '', /^slicc: refused:/);
      await target.evaluate(() => {
        document.querySelector('iframe').remove();
        return true;
      });
      assert.equal(
        await within(async () => !(await localFrames(target)).some((frame) => frame.parentId)),
        true
      );
      admitted(await apply(seven, top, [upstreamOffline]));
      assert.equal(await topRequest(target), false);
    } else {
      await settle(1500);
      assert.equal(await topRequest(target), false);
      assert.equal(await inFrame(target, child, request), false);
    }
    admitted(await apply(seven, top, off));
  });
}

test('scoped: stock Playwright routes requests on a page with a same-process protected frame', async (t) => {
  const top = 'https://sliccy.ai/local-settings?n=playwright';
  const child = 'https://vault.sliccy.ai/doc?n=playwright';
  const { seven, target } = await page(browsers.scoped, t, top, child);
  assert.ok(await local(target, child), 'the protected frame shares the page process');
  const bridge = await playwrightBridge(seven, top);
  t.after(() => bridge.close());
  const browser = await chromium.connectOverCDP(bridge.url, { timeout: 30000 });
  t.after(() => browser.close().catch(() => undefined));
  const [context] = browser.contexts();
  const routed = context.pages()[0] ?? (await context.waitForEvent('page', { timeout: 15000 }));
  await routed.route('**/data-routed', (route) =>
    route.fulfill({ status: 200, contentType: 'text/plain', body: 'routed' })
  );
  const read = () =>
    target.evaluate(() =>
      fetch('/data-routed', { cache: 'no-store' }).then((response) => response.text())
    );
  assert.equal(await read(), 'routed');
  await routed.unroute('**/data-routed');
  assert.notEqual(await read(), 'routed');
  await assert.rejects(context.setOffline(true), /slicc: refused:/);
  await context.setOffline(false);
  assert.equal(await onLine(target), true);
  assert.deepEqual(
    bridge.softened.filter((row) => /^(Network|Fetch)\./.test(row.method)),
    [],
    JSON.stringify(bridge.softened)
  );
});
