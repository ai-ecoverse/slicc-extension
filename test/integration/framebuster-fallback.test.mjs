import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';
import { isolate, isolation, os } from './framebuster-pages.mjs';

const slicc = 'https://seven.sliccy.ai/';
const fixture = (name) => `https://other.test/framebuster/${name}`;

async function prepare(paths) {
  const background = join(paths[0], 'background.js');
  const source = await readFile(background, 'utf8');
  const from = 'framebuster(chrome, {';
  assert.ok(source.includes(from));
  await writeFile(
    background,
    source.replace(
      from,
      `framebuster({
    runtime: chrome.runtime,
    tabs: chrome.tabs,
    declarativeNetRequest: {
      updateSessionRules(options) {
        const narrow = options.addRules?.some((rule) => rule.condition.responseHeaders);
        if (narrow) return Promise.reject(new Error('Unexpected property: responseHeaders'));
        return dnr.updateSessionRules(options);
      },
    },
  }, {`
    )
  );
}

let chrome;
before(async () => {
  chrome = await launch({ prepare });
});
after(() => chrome?.close());

function shown(page, url) {
  return page.evaluate(async (url) => {
    const frame = await globalThis.sliccExtension.framebuster.open(url);
    const iframe = document.createElement('iframe');
    let report = { refused: true };
    addEventListener('message', ({ source, data }) => {
      if (source === iframe.contentWindow && data?.framebuster) report = data;
    });
    const loaded = new Promise((resolve) =>
      iframe.addEventListener('load', resolve, { once: true })
    );
    iframe.src = frame.src;
    document.body.append(iframe);
    await loaded;
    for (const until = Date.now() + 1500; report.refused && Date.now() < until; ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    iframe.remove();
    await frame.close();
    return report;
  }, url);
}

test('without response header conditions, any CSP on the frame is removed', async (t) => {
  const tab = await chrome.visit(t, slicc);
  const deny = await shown(tab, fixture('deny'));
  assert.equal(deny.framebuster, 'deny');
  const kept = await shown(tab, fixture('kept'));
  assert.equal(kept.framebuster, 'kept');
  assert.equal(kept.unsafe, true, 'the fallback removes a CSP without frame-ancestors too');
  assert.equal((await shown(tab, fixture('none'))).framebuster, 'none');
});

test("the fallback rule also loads a frame under seven's isolation", async (t) => {
  const { installed } = await isolate(chrome, t);
  assert.equal(installed.error, undefined);
  await chrome.visit(t, 'https://other.test/framebuster-kit/set-cookies');
  const tab = await chrome.visit(t, os);
  assert.equal((await isolation(tab)).servedFrom, 'opfs');
  const signed = await shown(tab, fixture('signed'));
  assert.equal(signed.framebuster, 'signed');
  assert.equal(signed.signedIn, true);
});
