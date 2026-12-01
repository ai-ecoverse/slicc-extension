import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { protectedOrigins } from '../../extension/protected.mjs';
import { protectedRules } from '../../extension/protected-rules.js';
import { strictGuard } from '../../extension/shield.js';

const vectors = JSON.parse(
  await readFile(new URL(import.meta.resolve('@ai-ecoverse/slicc-browsers/protected.json')))
);

test('the extension classifier judges every shared premise origin and page as the corpus does', () => {
  const guard = strictGuard(protectedOrigins(protectedRules, vectors.origins), protectedRules);
  const cases = vectors.urls.filter((vector) => vector.url.endsWith('/cdp-premise'));
  assert.equal(cases.length, 12);
  const ordinary = cases.filter((item) => !item.protected).map((item) => item.url);
  assert.deepEqual(ordinary.sort(), [
    'http://sliccy.ai/cdp-premise',
    'https://sliccy.ai/cdp-premise',
  ]);
  for (const item of cases) {
    assert.equal(guard.url(item.url), item.protected, item.url);
    assert.equal(guard.target({ url: item.url, type: 'page' }), item.protected, item.url);
  }
});
