import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { readBaselineManifest } from '../../scripts/check-live-permissions.mjs';
import { launch } from './chrome.mjs';
import { openExtensionPage } from './extension-page.mjs';
import { waitErrorFrame } from './frame-observer.mjs';

let chrome;
before(async () => {
  chrome = await launch();
});
after(() => chrome?.close());

const slicc = 'https://seven.sliccy.ai/';
const extId = 'akjjllgokmbgpbdbmafpiefnhidlmbgf';
const refused = 'slicc: refused: this page or frame is protected and cannot be read or controlled.';
const unsettled = 'slicc: refused: navigation not settled, retry';

function extClose(page, targetId) {
  return page
    .evaluate(
      async (tid) => globalThis.sliccExtension.cdp.send('Target.closeTarget', { targetId: tid }),
      targetId
    )
    .catch(() => undefined);
}

test('B24-1 seven: a navigation to the vault fails before it commits and the session stays', async (t) => {
  const page = await chrome.visit(t, slicc);
  const answer = await page.evaluate(async () => {
    const created = await globalThis.sliccExtension.cdp.send('Target.createTarget', {
      url: 'https://other.test/',
    });
    const attached = await globalThis.sliccExtension.cdp.send('Target.attachToTarget', {
      targetId: created.targetId,
      flatten: true,
    });
    const tree = await globalThis.sliccExtension.cdp.send(
      'Page.getFrameTree',
      {},
      attached.sessionId
    );
    const href = (expression) =>
      globalThis.sliccExtension.cdp
        .send('Runtime.evaluate', { expression, returnByValue: true }, attached.sessionId)
        .then(
          (r) => r.result?.value,
          (error) => `error ${error.message}`
        );
    const loaded = 'https://other.test/ complete';
    let ready = '';
    for (let i = 0; i < 200 && ready !== loaded; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 50));
      ready = await href('`${location.href} ${document.readyState}`');
    }
    if (ready !== loaded) throw new Error(`not loaded: ${ready}`);
    await href('location.href = "https://vault.sliccy.ai/"');
    const hops = [];
    for (
      let i = 0;
      i < 200 && !/^error slicc: refused: (?!navigation not settled)/.test(hops.at(-1) ?? '');
      i++
    ) {
      if (i > 0) await new Promise((r) => setTimeout(r, 50));
      hops.push(await href('location.href'));
    }
    return { hops, raw: tree.frameTree.frame.id, targetId: created.targetId };
  });
  await waitErrorFrame(chrome, answer.raw, 'https://vault.sliccy.ai/');
  await extClose(page, answer.targetId);
  assert.equal(answer.hops.at(-1), `error ${refused}`, 'reply');
  assert.deepEqual(
    answer.hops.filter(
      (href) =>
        href !== 'https://other.test/' &&
        href !== 'chrome-error://chromewebdata/' &&
        href !== `error ${refused}` &&
        href !== `error ${unsettled}`
    ),
    [],
    'the session stays and the vault never commits'
  );
});

test('B24-1 seven: an ordinary request paused before a navigation to the vault can still be continued', async (t) => {
  const page = await chrome.visit(t, slicc);
  const answer = await page.evaluate(async () => {
    const cdp = globalThis.sliccExtension.cdp;
    const events = [];
    cdp.on((event) => events.push(event));
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const created = await cdp.send('Target.createTarget', { url: 'https://other.test/' });
    const { sessionId } = await cdp.send('Target.attachToTarget', {
      targetId: created.targetId,
      flatten: true,
    });
    const tree = await cdp.send('Page.getFrameTree', {}, sessionId);
    const run = (expression) =>
      cdp.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId).then(
        (r) => r.result?.value,
        (error) => `error ${error.message}`
      );
    for (let i = 0; i < 200 && (await run('document.readyState')) !== 'complete'; i++) {
      await sleep(50);
    }
    await cdp.send(
      'Fetch.enable',
      { patterns: [{ urlPattern: 'https://upstream.test/held*' }] },
      sessionId
    );
    await run('navigator.sendBeacon("https://upstream.test/held?n=1", "x")');
    let paused;
    for (let i = 0; i < 200 && !paused; i++) {
      await sleep(50);
      paused = events.find((event) => event.method === 'Fetch.requestPaused');
    }
    await run('location.href = "https://vault.sliccy.ai/held"');
    const continued = await cdp
      .send('Fetch.continueRequest', { requestId: paused?.params.requestId }, sessionId)
      .then(
        () => 'continued',
        (error) => error.message
      );
    let href = '';
    for (
      let i = 0;
      i < 200 && !/^error slicc: refused: (?!navigation not settled)/.test(href);
      i++
    ) {
      if (i > 0) await sleep(50);
      href = await run('location.href');
    }
    return {
      paused: paused?.params.request.url,
      continued,
      href,
      raw: tree.frameTree.frame.id,
      targetId: created.targetId,
    };
  });
  await waitErrorFrame(chrome, answer.raw, 'https://vault.sliccy.ai/held');
  await extClose(page, answer.targetId);
  assert.equal(answer.paused, 'https://upstream.test/held?n=1', 'the ordinary beacon is paused');
  assert.equal(answer.continued, 'continued', 'the paused ordinary request is continued');
  assert.equal(answer.href, `error ${refused}`, 'reply');
  for (let i = 0; i < 100 && !chrome.upstream.seen.some((s) => s.path === '/held'); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(
    chrome.upstream.seen.some((s) => s.path === '/held'),
    'the beacon reaches upstream'
  );
  assert.equal(
    chrome.site.seen.some((s) => s.host === 'vault.sliccy.ai' && s.path === '/held'),
    false,
    'the vault is never served'
  );
});

test('the built manifest adds only the warning-free scripting and cookies permissions and no install warning over the pinned baseline, and the control proves an added permission is caught', async (t) => {
  const read = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url)));
  const built = await read('../../extension/manifest.json');
  const baseline = readBaselineManifest();
  const allowed = await read('../../scripts/warning-free-permissions.json');
  assert.deepEqual(allowed, ['scripting', 'cookies']);
  for (const field of ['permissions', 'host_permissions', 'optional_permissions']) {
    const have = [...(baseline[field] ?? []), ...(field === 'permissions' ? allowed : [])];
    assert.deepEqual(
      (built[field] ?? []).filter((p) => !have.includes(p)),
      [],
      `${field} adds nothing over the baseline and the warning-free allowlist`
    );
  }
  assert.deepEqual(
    built.permissions.filter((p) => !baseline.permissions.includes(p)),
    ['scripting', 'cookies'],
    'scripting and cookies are the only permissions over the baseline'
  );
  assert.equal(built.permissions.includes('notifications'), false, 'no notifications');
  assert.equal(built.externally_connectable, undefined, 'no externally_connectable');
  assert.equal(built.options_ui, undefined, 'no options page');
  const control = { ...built, permissions: [...built.permissions, 'tabGroups'] };
  const page = await chrome.visit(t, slicc);
  const ext = await openExtensionPage(page, 'manifest.json');
  const manifests = [baseline, control, built].map((m) =>
    JSON.stringify({ ...m, manifest_version: 3, name: 'x', version: '1' })
  );
  const [base, controlled, current] = await ext.evaluate(
    `Promise.all(${JSON.stringify(manifests)}.map((m) => chrome.management.getPermissionWarningsByManifest(m)))`
  );
  const added = (w) => w.filter((x) => !base.includes(x));
  assert.ok(base.length > 0, `the baseline has warnings: ${JSON.stringify(base)}`);
  assert.ok(
    added(controlled).length > 0,
    `control: tabGroups adds a warning: ${JSON.stringify(controlled)}`
  );
  assert.deepEqual(added(current), [], 'the built manifest adds no warning over the baseline');
  await ext.close();
});
