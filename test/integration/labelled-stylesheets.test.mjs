import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';
import { install } from './client.mjs';
import { extId } from './extension-page.mjs';

let chrome;
before(async () => {
  chrome = await launch();
});
after(() => chrome?.close());

let serial = 0;
const sheet = (host, label, n) =>
  `https://${host}/labelled-sheet?${new URLSearchParams({ label, n })}`;
const page = (href, n) => `https://ordinary.test/labelled-page?${new URLSearchParams({ href, n })}`;

async function read({ url, n }) {
  const start = h.messages.length;
  const { targetId, sessionId } = await h.open(url);
  const from = h.events.length;
  for (const method of ['DOM.enable', 'CSS.enable']) await h.attempt(method, {}, sessionId);
  const added = () =>
    h.events
      .slice(from)
      .filter((event) => event.sessionId === sessionId && event.method === 'CSS.styleSheetAdded')
      .map((event) => event.params.header);
  const marker = await h.until(() => added().some((header) => header.isInline === true));
  await h.sleep(1500);
  const labelled = added().filter(
    (header) => header.hasSourceURL === true && header.isInline === false
  );
  const texts = [];
  for (const { styleSheetId } of labelled)
    texts.push(await h.attempt('CSS.getStyleSheetText', { styleSheetId }, sessionId));
  await h.close(targetId);
  const rule = `.labelled-${n} {`;
  return {
    marker: Boolean(marker),
    labelled,
    texts,
    carried: h.messages.slice(start).filter((text) => text.includes(rule)).length,
  };
}

async function observe(t, make) {
  const n = `s${++serial}`;
  const seven = await chrome.visit(t, 'https://seven.sliccy.ai/');
  await seven.evaluate(install, 'seven', extId);
  const seen = await seven.evaluate(read, { url: page(make(n), n), n });
  assert.ok(seen.marker, 'the page’s inline sheet reaches the client');
  return { n, ...seen };
}

test('a style sheet named by a sourceURL comment on an ordinary page reaches the client and reads, even when the comment names a protected origin', async (t) => {
  const seen = await observe(t, (n) =>
    sheet('ordinary.test', 'https://vault.sliccy.ai/label.css', n)
  );
  assert.equal(seen.labelled.length, 1, JSON.stringify(seen.labelled));
  assert.match(seen.labelled[0].sourceURL, /^https:\/\/vault\.sliccy\.ai/);
  assert.match(seen.texts[0].result?.text ?? '', new RegExp(`\\.labelled-${seen.n} \\{`));
});

for (const [name, make] of [
  [
    'served by a protected origin',
    (n) => sheet('vault.sliccy.ai', 'https://ordinary.test/x.css', n),
  ],
  [
    'redirected to a protected origin',
    (n) =>
      `https://ordinary.test/redirect?${new URLSearchParams({ to: sheet('vault.sliccy.ai', 'https://ordinary.test/x.css', n) })}`,
  ],
]) {
  test(`a style sheet named by a sourceURL comment on an ordinary page reaches the client and reads when it is ${name}`, async (t) => {
    const seen = await observe(t, make);
    assert.equal(seen.labelled.length, 1, JSON.stringify(seen.labelled));
    assert.equal(seen.labelled[0].sourceURL, 'https://ordinary.test/x.css');
    assert.match(seen.texts[0].result?.text ?? '', new RegExp(`\\.labelled-${seen.n} \\{`));
  });
}
