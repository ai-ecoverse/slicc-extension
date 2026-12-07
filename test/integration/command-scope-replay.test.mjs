import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { run } from '@ai-ecoverse/slicc-browsers/guard-runner';
import { openCommandScopeReplay } from './guard/command-scope.mjs';
import { capabilities, targets } from './guard/guard.mjs';

const full = JSON.parse(
  await readFile(
    new URL('../../node_modules/@ai-ecoverse/slicc-browsers/guard-vectors.json', import.meta.url)
  )
);

test('the offline command scope row passes on the seven transport through the extension connection', async () => {
  const set = {
    ...full,
    variants: { prompt: 0 },
    vectors: full.vectors.filter((vector) => vector.id === 'E8.scope-escape'),
  };
  assert.equal(set.vectors.length, 1);
  const execution = await run(set, {
    clientFactory: () => assert.fail('the offline row must not open a browser client'),
    fixture: { log: async () => [], commandScopeTransport: 'seven', openCommandScopeReplay },
    targets: targets('seven'),
    capabilities: capabilities('seven'),
    settleScale: 0.01,
  });
  const [row] = execution.results;
  assert.deepEqual(
    [row.transport, row.control, row.guarded, row.live],
    ['seven', 'pass', 'pass', 'pass'],
    JSON.stringify(row)
  );
  assert.deepEqual(row.evidence?.guarded, { scope: { wire: 'synthetic' } });
});
