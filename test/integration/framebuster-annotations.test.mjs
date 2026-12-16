import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';

const slicc = 'https://seven.sliccy.ai/';
const probe = (name, host = 'other.test') => `https://${host}/framebuster/${name}`;

let chrome;
before(async () => {
  chrome = await launch({ hosts: ['mcpcat.sliccy.ai'] });
});
after(() => chrome?.close());

async function seven(t, url = slicc) {
  const tab = await chrome.visit(t, url);
  await tab.evaluate(() => {
    globalThis.__frames = [];
    globalThis.__heard = [];
    globalThis.__busters = [];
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
    globalThis.__ask = (index) =>
      new Promise((resolve) => {
        const iframe = globalThis.__frames[index];
        const deadline = Date.now() + 1500;
        const heard = ({ source, data }) => {
          if (source !== iframe.contentWindow || !data?.probe) return;
          if (data.oai || Date.now() > deadline) {
            removeEventListener('message', heard);
            clearInterval(timer);
            resolve(data);
          }
        };
        addEventListener('message', heard);
        const timer = setInterval(() => {
          if (Date.now() > deadline + 500) {
            removeEventListener('message', heard);
            clearInterval(timer);
            resolve({ silent: true });
            return;
          }
          iframe.contentWindow.postMessage({ ask: 'oai' }, '*');
        }, 100);
      });
    globalThis.__open = async (url) => {
      const frame = await globalThis.sliccExtension.framebuster.open(url);
      frame.annotations.on((event) => globalThis.__heard.push(event));
      globalThis.__busters.push(frame);
      return frame.src;
    };
  });
  return tab;
}

async function registered(t) {
  const tab = await seven(t);
  const src = await tab.evaluate((url) => globalThis.__open(url), probe('probe'));
  const index = await tab.evaluate((src) => globalThis.__frame(src), src);
  return { tab, src, index };
}

function ask(tab, index) {
  return tab.evaluate((index) => globalThis.__ask(index), index);
}

async function inIsolatedWorld(url, expression) {
  const deadline = Date.now() + 10000;
  let target;
  while (!target) {
    const { targetInfos } = await chrome.cdp.send('Target.getTargets');
    target = targetInfos.find((info) => info.type === 'iframe' && info.url.startsWith(url));
    if (!target && Date.now() > deadline) throw new Error(`no iframe target for ${url}`);
    if (!target) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const { sessionId } = await chrome.cdp.send('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: true,
  });
  const contexts = [];
  const off = chrome.cdp.on((message) => {
    if (message.sessionId === sessionId && message.method === 'Runtime.executionContextCreated')
      contexts.push(message.params.context);
  });
  try {
    await chrome.cdp.send('Runtime.enable', {}, sessionId);
    for (;;) {
      for (const context of contexts.filter((c) => c.auxData?.isDefault === false)) {
        const answer = await chrome.cdp.send(
          'Runtime.evaluate',
          { expression, contextId: context.id, returnByValue: true, awaitPromise: true },
          sessionId
        );
        if (answer.result?.value !== undefined && answer.result?.value !== null)
          return answer.result.value;
      }
      if (Date.now() > deadline)
        throw new Error(`no extension isolated world among ${JSON.stringify(contexts)}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  } finally {
    off();
    await chrome.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
  }
}

test('the registered frame gets the polyfill', async (t) => {
  const { tab, index } = await registered(t);
  const answer = await ask(tab, index);
  assert.equal(answer.oai, true, JSON.stringify(answer));
  assert.equal(answer.href, probe('probe'));
});

test("SLICC's document, unregistered frames, a second frame with the same src and other tabs get nothing", async (t) => {
  const { tab, src } = await registered(t);
  assert.equal(await tab.evaluate(() => 'oai' in document), false);
  const plain = await tab.evaluate((url) => globalThis.__frame(url), probe('plainprobe'));
  assert.equal((await ask(tab, plain)).oai, false);
  const twin = await tab.evaluate((src) => globalThis.__frame(src), src);
  assert.equal((await ask(tab, twin)).oai, false);
  const other = await seven(t, `${slicc}?other`);
  await other.evaluate((url) => globalThis.__open(url), probe('probe'));
  const elsewhere = await other.evaluate((url) => globalThis.__frame(url), probe('plainprobe'));
  assert.equal((await ask(other, elsewhere)).oai, false);
});

test('a navigation of the registered frame re-injects into ordinary documents only', async (t) => {
  const { tab, index } = await registered(t);
  assert.equal((await ask(tab, index)).oai, true);
  await tab.evaluate(
    (index, url) => globalThis.__move(index, url),
    index,
    probe('plainprobe', 'ordinary.test')
  );
  const moved = await ask(tab, index);
  assert.equal(moved.href, probe('plainprobe', 'ordinary.test'));
  assert.equal(moved.oai, true, JSON.stringify(moved));
  await tab.evaluate(
    (index, url) => globalThis.__move(index, url),
    index,
    probe('plainprobe', 'vault.sliccy.ai')
  );
  const vault = await ask(tab, index);
  assert.equal(vault.href, probe('plainprobe', 'vault.sliccy.ai'));
  assert.equal(vault.oai, false);
  for (const host of ['sliccy.ai', 'get.sliccy.ai', 'mcpcat.sliccy.ai']) {
    await tab.evaluate(
      (index, url) => globalThis.__move(index, url),
      index,
      probe('plainprobe', host)
    );
    const excluded = await ask(tab, index);
    assert.equal(excluded.href, probe('plainprobe', host));
    assert.equal(excluded.oai, false, host);
  }
  const hop = `https://ordinary.test/redirect?to=${encodeURIComponent(probe('plainprobe', 'get.sliccy.ai'))}`;
  await tab.evaluate((index, url) => globalThis.__move(index, url), index, hop);
  const redirected = await ask(tab, index);
  assert.equal(redirected.href, probe('plainprobe', 'get.sliccy.ai'));
  assert.equal(redirected.oai, false);
  await tab.evaluate((index, url) => globalThis.__move(index, url), index, probe('plainprobe'));
  assert.equal((await ask(tab, index)).oai, true);
});

test('a registered frame on an ordinary sliccy.ai host is shown without annotations', async (t) => {
  const tab = await seven(t);
  for (const host of ['sliccy.ai', 'get.sliccy.ai', 'mcpcat.sliccy.ai']) {
    const src = await tab.evaluate((url) => globalThis.__open(url), probe('probe', host));
    const index = await tab.evaluate((src) => globalThis.__frame(src), src);
    const seen = await ask(tab, index);
    assert.equal(seen.href, probe('probe', host), host);
    assert.equal(seen.oai, false, host);
  }
});

test('mode reaches the editor and its answer comes back', async (t) => {
  const { tab, index } = await registered(t);
  assert.equal((await ask(tab, index)).oai, true);
  assert.equal(await tab.evaluate(() => globalThis.__busters[0].annotations.mode(true)), true);
  const heard = await tab.until(() => globalThis.__heard.find((event) => event.kind === 'mode'));
  assert.deepEqual(heard, { kind: 'mode', active: true });
});

test('only schema annotations from the registered document leave, as one batch on submit', async (t) => {
  const { tab, index } = await registered(t);
  assert.equal((await ask(tab, index)).oai, true);
  const sent = await inIsolatedWorld(
    probe('probe'),
    `(async () => {
      const key = Object.keys(globalThis).find((k) => k.startsWith('__mcpcat_annotations_'));
      if (!key || typeof chrome?.runtime?.sendMessage !== 'function') return null;
      const channel = key.slice('__mcpcat_annotations_'.length);
      const send = (payload) => chrome.runtime.sendMessage({ type: 'slicc-annotations', channel, payload });
      await send({ type: 'annotation', annotation: { id: 'a1', kind: 'element', url: location.href, comment: 'kept', script: 'alert(1)' } });
      await send({ type: 'annotation', annotation: { id: 'a2', kind: 'script', url: location.href } });
      await send({ type: 'run', source: 'alert(1)' });
      await send({ type: 'submit', ids: ['a1', 'a2'] });
      return channel;
    })()`
  );
  assert.equal(typeof sent, 'string');
  const batch = await tab.until(() => globalThis.__heard.find((event) => event.kind === 'batch'));
  assert.deepEqual(
    batch.annotations.map((a) => [a.id, a.comment, a.status, a.origin, 'script' in a]),
    [['a1', 'kept', 'sent', 'https://other.test', false]]
  );
  assert.deepEqual(batch.documents, [{ url: probe('probe'), origin: 'https://other.test' }]);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(
    await tab.evaluate(() => globalThis.__heard.filter((e) => e.kind === 'batch').length),
    1
  );
});
