import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';
import { openExtensionPage } from './extension-page.mjs';

const slicc = 'https://seven.sliccy.ai/';
const fixture = (name, host = 'other.test') => `https://${host}/framebuster/${name}`;
const vault = 'https://vault.sliccy.ai/frame-body?who=vault&n=1';

let chrome;
before(async () => {
  chrome = await launch({ args: ['--isolate-origins=https://vault.sliccy.ai'] });
});
after(() => chrome?.close());

async function seven(t) {
  const tab = await chrome.visit(t, slicc);
  await tab.evaluate(() => {
    globalThis.__events = [];
    globalThis.sliccExtension.cdp.on((message) => globalThis.__events.push(message));
    globalThis.__send = (method, params, sessionId) =>
      globalThis.sliccExtension.cdp.send(method, params, sessionId).then(
        (result) => ({ result }),
        (error) => ({ error: error.message })
      );
    globalThis.__frames = [];
    globalThis.__frame = (src) =>
      new Promise((resolve) => {
        const iframe = document.createElement('iframe');
        iframe.addEventListener('load', () => resolve(globalThis.__frames.length - 1), {
          once: true,
        });
        iframe.src = src;
        document.body.append(iframe);
        globalThis.__frames.push(iframe);
      });
    globalThis.__move = (index, src) =>
      new Promise((resolve) => {
        const iframe = globalThis.__frames[index];
        iframe.addEventListener('load', () => resolve(true), { once: true });
        iframe.src = src;
      });
    globalThis.__busters = [];
    globalThis.__open = async (url) => {
      try {
        const frame = await globalThis.sliccExtension.framebuster.open(url);
        globalThis.__busters.push(frame);
        return { src: frame.src, index: globalThis.__busters.length - 1 };
      } catch (error) {
        return { error: error.message };
      }
    };
    globalThis.__close = (index) => globalThis.__busters[index].close().then(() => true);
  });
  return { tab };
}

function send(tab, method, params, sessionId) {
  return tab.evaluate(
    (method, params, sessionId) =>
      globalThis.__send(method, params ?? undefined, sessionId ?? undefined),
    method,
    params ?? null,
    sessionId ?? null
  );
}

async function iframes(tab) {
  const { result, error } = await send(tab, 'Target.getTargets');
  assert.equal(error, undefined);
  return result.targetInfos.filter((info) => info.type === 'iframe');
}

async function listed(tab, match, ms = 10000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = (await iframes(tab)).find(match);
    if (found || Date.now() > deadline) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function heard(tab, match, ms = 10000) {
  return tab.evaluate(
    async (source, ms) => {
      const test = new Function('m', `return (${source})(m)`);
      const deadline = Date.now() + ms;
      for (;;) {
        const found = globalThis.__events.find(test);
        if (found || Date.now() > deadline) return found ?? null;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
    String(match),
    ms
  );
}

async function framed(t) {
  const { tab } = await seven(t);
  const opened = await tab.evaluate((url) => globalThis.__open(url), fixture('deny'));
  assert.equal(opened.error, undefined, opened.error);
  const index = await tab.evaluate((src) => globalThis.__frame(src), opened.src);
  const child = await listed(tab, (info) => info.url === fixture('deny'));
  assert.ok(child, JSON.stringify(await iframes(tab)));
  return { tab, tabId: child.parentId, child, buster: opened.index, index };
}

async function attached(tab, child) {
  const { result, error } = await send(tab, 'Target.attachToTarget', {
    targetId: child.targetId,
    flatten: true,
  });
  assert.equal(error, undefined, error);
  return result.sessionId;
}

async function context(tab, sessionId, origin) {
  await tab.evaluate(() => {
    globalThis.__events.length = 0;
  });
  const enabled = await send(tab, 'Runtime.enable', {}, sessionId);
  assert.equal(enabled.error, undefined, enabled.error);
  const created = await tab.evaluate(
    async (sessionId, origin) => {
      const deadline = Date.now() + 10000;
      for (;;) {
        const found = globalThis.__events.find(
          (m) =>
            m.sessionId === sessionId &&
            m.method === 'Runtime.executionContextCreated' &&
            m.params.context.origin === origin &&
            m.params.context.auxData?.isDefault === true
        );
        if (found || Date.now() > deadline) return found?.params.context ?? null;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
    sessionId,
    origin
  );
  assert.ok(created, `no ${origin} context`);
  return created;
}

async function href(tab, sessionId, contextId) {
  const answer = await send(
    tab,
    'Runtime.evaluate',
    { expression: 'location.href', contextId, returnByValue: true },
    sessionId
  );
  return answer.result?.result?.value ?? answer.error;
}

async function probe(t) {
  const page = await chrome.visit(t, 'https://ordinary.test/');
  const ext = await openExtensionPage(page, 'manifest.json');
  return {
    tabId: () => ext.evaluate(`chrome.tabs.query({ url: '${slicc}' }).then((tabs) => tabs[0].id)`),
    free: (tabId) =>
      ext.evaluate(
        `chrome.debugger.attach({ tabId: ${tabId} }, '1.3').then(() => chrome.debugger.detach({ tabId: ${tabId} })).then(() => true, () => false)`
      ),
    hold: (tabId) =>
      ext.evaluate(
        `chrome.debugger.attach({ tabId: ${tabId} }, '1.3').then(() => true, (e) => e.message)`
      ),
    release: (tabId) =>
      ext.evaluate(`chrome.debugger.detach({ tabId: ${tabId} }).then(() => true, () => false)`),
    until: ext.until,
  };
}

test('without a framebuster nothing under the SLICC tab is listed', async (t) => {
  const { tab } = await seven(t);
  await tab.evaluate((src) => globalThis.__frame(src), fixture('open'));
  await tab.evaluate((src) => globalThis.__frame(src), vault);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.deepEqual(await iframes(tab), []);
});

test('a framebuster frame is listed under its tab and attachable', async (t) => {
  const { tab, child } = await framed(t);
  assert.match(child.parentId, /^\d+$/);
  const page = await send(tab, 'Target.getTargetInfo', { targetId: child.parentId });
  assert.equal(page.result?.targetInfo.type, 'page', JSON.stringify(page));
  assert.equal(typeof child.parentFrameId, 'string');
  assert.equal(child.url.includes('slicc-framebuster'), false);
  const info = await send(tab, 'Target.getTargetInfo', { targetId: child.targetId });
  assert.equal(info.result.targetInfo.targetId, child.targetId);
  const sessionId = await attached(tab, child);
  const created = await context(tab, sessionId, 'https://other.test');
  assert.equal(await href(tab, sessionId, created.id), fixture('deny'));
  const tree = await send(tab, 'Page.getFrameTree', {}, sessionId);
  assert.equal(tree.result.frameTree.frame.url, fixture('deny'));
  const world = await send(
    tab,
    'Page.createIsolatedWorld',
    { frameId: tree.result.frameTree.frame.id, worldName: 'annotations' },
    sessionId
  );
  assert.equal(world.error, undefined, world.error);
});

test('the child session refuses everything outside the narrow surface', async (t) => {
  const { tab, child } = await framed(t);
  const sessionId = await attached(tab, child);
  await context(tab, sessionId, 'https://other.test');
  for (const [method, params] of [
    ['DOM.getDocument', {}],
    ['Network.getCookies', { urls: ['https://vault.sliccy.ai/'] }],
    ['Storage.getCookies', {}],
    ['Runtime.addBinding', { name: 'x' }],
    ['Page.addScriptToEvaluateOnNewDocument', { source: '1' }],
    ['Page.navigate', { url: 'https://vault.sliccy.ai/' }],
    ['Runtime.evaluate', { expression: 'location.href' }],
    ['Runtime.evaluate', { expression: 'location.href', contextId: 987654 }],
  ]) {
    const answer = await send(tab, method, params, sessionId);
    assert.match(answer.error ?? '', /^slicc: refused: /, `${method} ${JSON.stringify(answer)}`);
  }
});

test('the SLICC root session cannot be obtained', async (t) => {
  const { tab, tabId } = await framed(t);
  const root = await send(tab, 'Target.attachToTarget', { targetId: tabId, flatten: true });
  assert.match(root.error ?? '', /refused/);
  for (const method of [
    'Runtime.evaluate',
    'DOM.getDocument',
    'Page.getFrameTree',
    'Input.dispatchKeyEvent',
  ]) {
    const answer = await send(tab, method, { expression: '1' }, tabId);
    assert.ok(answer.error, `${method} ${JSON.stringify(answer)}`);
  }
  const unlisted = await send(tab, 'Target.attachToTarget', {
    targetId: 'F'.repeat(32),
    flatten: true,
  });
  assert.ok(unlisted.error);
});

test('a protected-origin child stays invisible next to a framebuster frame', async (t) => {
  const { tab, child } = await framed(t);
  await tab.evaluate((src) => globalThis.__frame(src), vault);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.deepEqual(
    (await iframes(tab)).map((info) => info.targetId),
    [child.targetId]
  );
});

test('navigation is re-checked and the frame stays bound', async (t) => {
  const { tab, child, index } = await framed(t);
  const sessionId = await attached(tab, child);
  await send(tab, 'Page.enable', {}, sessionId);
  await tab.evaluate(
    (index, src) => globalThis.__move(index, src),
    index,
    fixture('open', 'ordinary.test')
  );
  const moved = await listed(tab, (info) => info.url === fixture('open', 'ordinary.test'));
  assert.equal(moved?.targetId, child.targetId, JSON.stringify(await iframes(tab)));
  await tab.evaluate((index, src) => globalThis.__move(index, src), index, vault);
  const cut = await heard(
    tab,
    (m) => m.method === 'Target.detachedFromTarget' && m.params.targetId !== undefined
  );
  assert.ok(cut);
  assert.deepEqual(await iframes(tab), []);
  await tab.evaluate((index, src) => globalThis.__move(index, src), index, fixture('open'));
  const back = await listed(tab, (info) => info.url === fixture('open'));
  assert.equal(back?.targetId, child.targetId, JSON.stringify(await iframes(tab)));
  const again = await attached(tab, back);
  const created = await context(tab, again, 'https://other.test');
  assert.equal(await href(tab, again, created.id), fixture('open'));
});

test('the debugger detaches when the last framebuster closes', async (t) => {
  const { tab, child } = await framed(t);
  const sessionId = await attached(tab, child);
  const second = await tab.evaluate((url) => globalThis.__open(url), fixture('none'));
  const ext = await probe(t);
  const tabId = await ext.tabId();
  assert.equal(await ext.free(tabId), false, 'the extension holds the tab while frames are open');
  await tab.evaluate(() => globalThis.__close(0));
  assert.equal(
    (await heard(tab, (m) => m.method === 'Target.detachedFromTarget'))?.params.sessionId,
    sessionId
  );
  assert.deepEqual(await iframes(tab), []);
  assert.equal(await ext.free(tabId), false, 'one framebuster is still open');
  await tab.evaluate((index) => globalThis.__close(index), second.index);
  assert.ok(
    await ext.until(
      `chrome.debugger.attach({ tabId: ${tabId} }, '1.3').then(() => chrome.debugger.detach({ tabId: ${tabId} })).then(() => true, () => false)`
    )
  );
});

test('a refused debugger attach rejects open and leaves the tab alone', async (t) => {
  const { tab } = await seven(t);
  const ext = await probe(t);
  const tabId = await ext.tabId();
  assert.equal(await ext.hold(tabId), true);
  const refused = await tab.evaluate((url) => globalThis.__open(url), fixture('deny'));
  assert.match(
    refused.error ?? '',
    /^slicc-extension: the framebuster could not attach the debugger: /
  );
  assert.equal(await ext.release(tabId), true, 'the holder kept its session');
  const retried = await tab.evaluate((url) => globalThis.__open(url), fixture('deny'));
  assert.equal(retried.error, undefined, retried.error);
});
