import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';

let chrome;
before(async () => {
  chrome = await launch();
});
after(() => chrome?.close());

test('the manifest lets no web page connect to the extension', async () => {
  const manifest = JSON.parse(
    await readFile(new URL('../../extension/manifest.json', import.meta.url), 'utf8')
  );
  assert.equal(manifest.externally_connectable, undefined);
});

for (const url of [
  'https://www.sliccy.ai/?slicc=leader',
  'https://www.sliccy.ai/?slicc=leader&ext=akjjllgokmbgpbdbmafpiefnhidlmbgf',
  'https://www.sliccy.ai/7/',
  'https://www.sliccy.ai/os/',
  'https://www.sliccy.ai/preview/x.html',
  'localhost',
]) {
  test(`${url} gets no chrome.runtime.connect, so none of six's ports can answer it`, async (t) => {
    const target = new URL(url === 'localhost' ? chrome.url : url);
    if (url === 'localhost') target.hostname = 'localhost';
    const page = await chrome.visit(t, target.href, { expectExtension: false });
    assert.equal(
      await page.evaluate(() => typeof globalThis.chrome?.runtime?.connect),
      'undefined'
    );
  });
}
