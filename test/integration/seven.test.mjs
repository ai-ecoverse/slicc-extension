import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { protectedRules } from '../../extension/protected-rules.js';
import { excludesOf, sevenOf } from '../../scripts/build-seven.mjs';
import { launch } from './chrome.mjs';

const extId = 'akjjllgokmbgpbdbmafpiefnhidlmbgf';
const refused = 'slicc: refused: this page or frame is protected and cannot be read or controlled.';
const root = new URL('../../node_modules/@ai-ecoverse/slicc-browsers/', import.meta.url);
const catalog = JSON.parse(await readFile(new URL('catalog.json', root)));
const manifest = JSON.parse(
  await readFile(new URL('../../extension/manifest.json', import.meta.url))
);

let chrome;
before(async () => {
  chrome = await launch();
});
after(() => chrome?.close());

test('the host pattern, excluded labels and prefixes come from the pinned slicc-browsers catalog', () => {
  const seven = sevenOf(catalog);
  const { refusal, unparseableRefusal, extensionFrames, ...rules } = protectedRules;
  assert.deepEqual(
    {
      ...rules,
      refusal: catalog.protectedOrigins.refusal,
      unparseableRefusal: catalog.protectedOrigins.unparseableRefusal,
      extensionFrames: {
        ...extensionFrames,
        shownRefusal: catalog.protectedOrigins.extensionFrames.shownRefusal,
        presentRefusal: catalog.protectedOrigins.extensionFrames.presentRefusal,
      },
    },
    catalog.protectedOrigins
  );
  assert.equal(refusal, catalog.refusals['surface.protected']);
  assert.equal(unparseableRefusal, catalog.refusals['url.invalid']);
  assert.ok(seven.excludedLabels.includes('echo'), 'the pinned catalog excludes echo');
  assert.ok(
    seven.excludedLabels.includes('lease-pilot'),
    'the pinned catalog excludes lease-pilot'
  );
});

test('every content script carries the catalog excludes and loads a generated gate first', () => {
  const expected = excludesOf(sevenOf(catalog));
  assert.ok(expected.exclude_matches.includes('https://echo.sliccy.ai/*'));
  assert.ok(!expected.exclude_matches.includes('https://www.sliccy.ai/*'), 'www keeps seven');
  assert.equal(manifest.content_scripts.length, 2);
  for (const entry of manifest.content_scripts) {
    assert.deepEqual(entry.exclude_matches, expected.exclude_matches);
    assert.deepEqual(entry.exclude_globs, expected.exclude_globs);
    assert.match(entry.js[0], /^seven-gate(-main)?\.js$/);
  }
});

test('no extension source hand-codes an excluded label list', async () => {
  const dir = new URL('../../extension/', import.meta.url);
  const generated = new Set(['seven-gate.js', 'seven-gate-main.js', 'protected-rules.js']);
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.js') || generated.has(name)) continue;
    const source = await readFile(new URL(name, dir), 'utf8');
    for (const label of ['mcpcat', 'vault-preview', 'echo']) {
      assert.ok(!source.includes(`'${label}'`), `${name} hand-codes ${label}`);
    }
  }
});

async function worlds(href) {
  const { targetInfos } = await chrome.cdp.send('Target.getTargets');
  const target = targetInfos.find((info) => info.type === 'page' && info.url === href);
  assert.ok(target, `tab for ${href}`);
  const { sessionId } = await chrome.cdp.send('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: true,
  });
  const contexts = [];
  const off = chrome.cdp.on(({ method, params, sessionId: from }) => {
    if (from === sessionId && method === 'Runtime.executionContextCreated') {
      contexts.push(params.context);
    }
  });
  try {
    await chrome.cdp.send('Runtime.enable', {}, sessionId);
    await new Promise((resolve) => setTimeout(resolve, 250));
  } finally {
    off();
    await chrome.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
  }
  return contexts.filter((c) => c.origin === `chrome-extension://${extId}`);
}

async function scripts(t, host) {
  const href = `https://${host}/?seven=${Math.random().toString(36).slice(2)}`;
  const page = await chrome.visit(t, href);
  const main = await page.evaluate(() => 'sliccExtension' in globalThis);
  return { main, isolated: (await worlds(href)).length, page };
}

test('echo.sliccy.ai gets no extension content script while an allowed label gets relay.js', async (t) => {
  const control = await scripts(t, 'seven.sliccy.ai');
  assert.equal(control.main, true, 'control: page.js runs on seven.sliccy.ai');
  assert.equal(control.isolated, 1, 'control: relay.js runs on seven.sliccy.ai');
  const echo = await scripts(t, 'echo.sliccy.ai');
  assert.equal(echo.main, false, 'page.js must not run on echo.sliccy.ai');
  assert.equal(echo.isolated, 0, 'relay.js must not run on echo.sliccy.ai');
});

async function lifted(page, url) {
  return page.evaluate(async (url) => {
    try {
      const response = await fetch(url);
      return `${response.status} ${await response.text()}`;
    } catch (error) {
      return error.name;
    }
  }, url);
}

test('lease-pilot.sliccy.ai gets no page API and no lifted CORS while seven.sliccy.ai gets both', async (t) => {
  const control = await scripts(t, 'seven.sliccy.ai');
  assert.equal(control.main, true, 'control: page.js runs on seven.sliccy.ai');
  assert.equal(control.isolated, 1, 'control: relay.js runs on seven.sliccy.ai');
  assert.equal(
    await lifted(control.page, 'https://upstream.test/hello?from=seven'),
    '200 hello from upstream',
    'control: CORS is lifted for seven.sliccy.ai'
  );
  const pilot = await scripts(t, 'lease-pilot.sliccy.ai');
  assert.equal(pilot.main, false, 'page.js must not run on lease-pilot.sliccy.ai');
  assert.equal(pilot.isolated, 0, 'relay.js must not run on lease-pilot.sliccy.ai');
  assert.equal(
    await pilot.page.evaluate(() => new URL(location.href).origin),
    'https://lease-pilot.sliccy.ai'
  );
  assert.equal(await lifted(pilot.page, 'https://upstream.test/hello?from=pilot'), 'TypeError');
  const origins = Object.fromEntries(
    chrome.upstream.seen
      .filter((s) => s.path === '/hello' && s.search.startsWith('?from='))
      .map((s) => [s.search, s.headers.origin])
  );
  assert.deepEqual(origins, {
    '?from=seven': 'https://seven.sliccy.ai',
    '?from=pilot': 'https://lease-pilot.sliccy.ai',
  });
});

test('a seven page cannot open or navigate to a seven preview, while echo.sliccy.ai is an ordinary destination', async (t) => {
  const page = await chrome.visit(t, 'https://seven.sliccy.ai/');
  const answer = await page.evaluate(async () => {
    const cdp = globalThis.sliccExtension.cdp;
    const fail = async (method, params, sessionId) => {
      try {
        await cdp.send(method, params, sessionId);
        return 'ran';
      } catch (error) {
        return error.message;
      }
    };
    const opened = await fail('Target.createTarget', { url: 'https://main--seven.sliccy.ai/' });
    const created = await cdp.send('Target.createTarget', { url: 'https://other.test/' });
    const session = await cdp.send('Target.attachToTarget', {
      targetId: created.targetId,
      flatten: true,
    });
    const navigated = await fail(
      'Page.navigate',
      { url: 'https://main--seven.sliccy.ai/' },
      session.sessionId
    );
    const echoNavigated = await fail(
      'Page.navigate',
      { url: 'https://echo.sliccy.ai/' },
      session.sessionId
    );
    await cdp.send('Target.closeTarget', { targetId: created.targetId }).catch(() => undefined);
    const echo = await cdp.send('Target.createTarget', { url: 'https://echo.sliccy.ai/' }).then(
      (result) => typeof result.targetId,
      (error) => error.message
    );
    return { opened, navigated, echoNavigated, echo, control: typeof session.sessionId };
  });
  assert.equal(answer.opened, refused);
  assert.equal(answer.navigated, refused);
  assert.equal(answer.control, 'string', 'control: other.test opens and attaches');
  assert.equal(answer.echoNavigated, 'ran', 'echo.sliccy.ai is an ordinary navigation');
  assert.equal(answer.echo, 'string', 'echo.sliccy.ai opens as an ordinary tab');
  const { targetInfos } = await chrome.cdp.send('Target.getTargets');
  const preview = targetInfos.find(
    (info) => info.type === 'page' && info.url.includes('main--seven')
  );
  assert.equal(preview, undefined, 'no preview tab was opened');
  for (const info of targetInfos.filter((item) => item.url.startsWith('https://echo.sliccy.ai/'))) {
    await chrome.cdp.send('Target.closeTarget', { targetId: info.targetId }).catch(() => undefined);
  }
});

async function ntfyTargets() {
  const { targetInfos } = await chrome.cdp.send('Target.getTargets');
  return targetInfos.filter(
    (info) => info.type === 'page' && info.url.startsWith('https://ntfy.sliccy.ai/')
  ).length;
}

test('ntfy.sliccy.ai gets no extension content script, and a seven page can neither open nor navigate to it', async (t) => {
  const control = await scripts(t, 'seven.sliccy.ai');
  assert.equal(control.main, true, 'control: page.js runs on seven.sliccy.ai');
  assert.equal(control.isolated, 1, 'control: relay.js runs on seven.sliccy.ai');
  const ntfy = await scripts(t, 'ntfy.sliccy.ai');
  assert.equal(ntfy.main, false, 'page.js must not run on ntfy.sliccy.ai');
  assert.equal(ntfy.isolated, 0, 'relay.js must not run on ntfy.sliccy.ai');
  assert.equal(
    await ntfy.page.evaluate(() => new URL(location.href).origin),
    'https://ntfy.sliccy.ai'
  );
  const before = await ntfyTargets();
  const page = await chrome.visit(t, 'https://seven.sliccy.ai/');
  const answer = await page.evaluate(async () => {
    const cdp = globalThis.sliccExtension.cdp;
    const fail = async (method, params, sessionId) => {
      try {
        await cdp.send(method, params, sessionId);
        return 'ran';
      } catch (error) {
        return error.message;
      }
    };
    const opened = await fail('Target.createTarget', { url: 'https://ntfy.sliccy.ai/alerts' });
    const created = await cdp.send('Target.createTarget', { url: 'https://other.test/' });
    const session = await cdp.send('Target.attachToTarget', {
      targetId: created.targetId,
      flatten: true,
    });
    const navigated = await fail(
      'Page.navigate',
      { url: 'https://ntfy.sliccy.ai/alerts' },
      session.sessionId
    );
    await cdp.send('Target.closeTarget', { targetId: created.targetId }).catch(() => undefined);
    return { opened, navigated, control: typeof session.sessionId };
  });
  assert.equal(answer.opened, refused);
  assert.equal(answer.navigated, refused);
  assert.equal(answer.control, 'string', 'control: other.test opens and attaches');
  assert.equal(await ntfyTargets(), before, 'no ntfy tab was opened');
});
