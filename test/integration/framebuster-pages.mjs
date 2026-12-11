import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extId } from './extension-page.mjs';

export const os = 'https://www.sliccy.ai/os/';
export const bios = 'https://www.sliccy.ai/7/';
export const fixture = (name, host = 'other.test') => `https://${host}/framebuster/${name}`;

export function open(page, url, options) {
  return page.evaluate(
    async (url, options) => {
      try {
        const frame = await globalThis.sliccExtension.framebuster.open(url, options ?? undefined);
        globalThis.__framebusters ??= [];
        globalThis.__framebusters.push(frame);
        return { src: frame.src, index: globalThis.__framebusters.length - 1 };
      } catch (error) {
        return { error: error.message };
      }
    },
    url,
    options
  );
}

export function close(page, index) {
  return page.evaluate(async (index) => {
    const frame = globalThis.__framebusters[index];
    let ended = false;
    void frame.closed.then(() => {
      ended = true;
    });
    await frame.close();
    return ended || (await frame.closed.then(() => true));
  }, index);
}

export async function framing(src, wait) {
  const iframe = document.createElement('iframe');
  let report = null;
  const heard = ({ source, data }) => {
    if (source === iframe.contentWindow && data?.framebuster) report = data;
  };
  addEventListener('message', heard);
  const loaded = new Promise((resolve) => iframe.addEventListener('load', resolve, { once: true }));
  iframe.src = src;
  document.body.append(iframe);
  await loaded;
  const until = Date.now() + (wait ?? 1500);
  while (!report && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
  removeEventListener('message', heard);
  iframe.remove();
  return report ?? { refused: true };
}

export function frame(page, src, wait) {
  return page.evaluate(framing, src, wait ?? 1500);
}

export function isolation(page) {
  return page.evaluate(async () => {
    const response = await fetch(location.href, { cache: 'no-store' });
    await response.body?.cancel();
    const header = (name) => response.headers.get(name);
    return {
      href: location.href,
      crossOriginIsolated,
      controlled: Boolean(navigator.serviceWorker?.controller),
      servedFrom: header('x-served-from'),
      coop: header('cross-origin-opener-policy'),
      coep: header('cross-origin-embedder-policy'),
      corp: header('cross-origin-resource-policy'),
    };
  });
}

const pin = new URL('fixtures/slicc-bios/pin.json', import.meta.url);

export async function pinned() {
  const { repository, commit, files } = JSON.parse(await readFile(pin, 'utf8'));
  const blobs = {};
  for (const name of Object.keys(files)) {
    const bytes = await readFile(new URL(`fixtures/slicc-bios/${name}`, import.meta.url));
    blobs[name] = createHash('sha1')
      .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]))
      .digest('hex');
  }
  return { repository, commit, files, blobs };
}

export const sevenDocument = `<!doctype html><title>seven</title><p>seven os</p><script>if (parent !== window) parent.postMessage({ type: 'slicc-seven-panel', role: 'follower', stalled: false, skew: false }, 'chrome-extension://${extId}');</script>`;

export async function isolate(chrome, t) {
  const tab = await chrome.visit(t, bios);
  const installed = await tab.evaluate(async (html) => {
    try {
      const registration = await navigator.serviceWorker.register('/7/sw.js', {
        type: 'module',
        scope: '/',
      });
      const worker = registration.installing ?? registration.waiting ?? registration.active;
      if (worker.state !== 'activated') {
        await new Promise((resolve, reject) => {
          worker.addEventListener('statechange', () => {
            if (worker.state === 'activated') resolve();
            if (worker.state === 'redundant') reject(new Error('the bios worker became redundant'));
          });
        });
      }
      const { openIntegrity, sha256 } = await import('/7/sw/integrity.js');
      const bytes = new TextEncoder().encode(html);
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('os', { create: true });
      const file = await dir.getFileHandle('index.html', { create: true });
      const writable = await file.createWritable();
      await writable.write(bytes);
      await writable.close();
      const store = await openIntegrity();
      const entry = { path: '/os/index.html', size: bytes.byteLength, sha256: await sha256(bytes) };
      await store.record('framebuster-isolation', [entry]);
      await store.bump('os');
      return { scope: registration.scope, script: worker.scriptURL };
    } catch (error) {
      return { error: `${error.name}: ${error.message}` };
    }
  }, sevenDocument);
  return { tab, installed };
}

async function targets(chrome, match) {
  const { targetInfos } = await chrome.cdp.send('Target.getTargets');
  return targetInfos.filter(match);
}

export async function panel(chrome, t, start) {
  const opener = await (await chrome.visit(t, start)).tab();
  const helper = `chrome-extension://${extId}/manifest.json`;
  await opener.send('Page.navigate', { url: helper });
  await opener.until(
    (href) => location.href === href && document.readyState === 'complete',
    helper
  );
  const frameOf = (info) => info.type === 'iframe' && info.url === os;
  const before = new Set((await targets(chrome, frameOf)).map((info) => info.targetId));
  await opener.send('Runtime.evaluate', {
    expression:
      'chrome.windows.getCurrent().then((w) => chrome.sidePanel.open({ windowId: w.id })).then(() => true)',
    awaitPromise: true,
    userGesture: true,
  });
  let target;
  for (const deadline = Date.now() + 15000; !target; ) {
    [target] = (await targets(chrome, frameOf)).filter((info) => !before.has(info.targetId));
    if (!target && Date.now() > deadline) throw new Error('the side panel never framed /os/');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const { sessionId } = await chrome.cdp.send('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: true,
  });
  t.after(() =>
    opener
      .send('Runtime.evaluate', {
        expression:
          'chrome.windows.getCurrent().then((w) => chrome.sidePanel.close({ windowId: w.id }))',
        awaitPromise: true,
      })
      .catch(() => undefined)
  );
  const run = async (fn, ...args) => {
    const answer = await chrome.cdp.send(
      'Runtime.evaluate',
      {
        expression: `(${fn})(...${JSON.stringify(args)})`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId
    );
    return answer.result.value;
  };
  return {
    frame: (src, wait) => run(framing, src, wait ?? 1500),
    isolation: () =>
      run(async () => {
        const response = await fetch(location.href, { cache: 'no-store' });
        await response.body?.cancel();
        return {
          href: location.href,
          crossOriginIsolated,
          controlled: Boolean(navigator.serviceWorker?.controller),
          servedFrom: response.headers.get('x-served-from'),
          coep: response.headers.get('cross-origin-embedder-policy'),
        };
      }),
  };
}
