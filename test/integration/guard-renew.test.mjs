import assert from 'node:assert/strict';
import { test } from 'node:test';
import { secondClient } from './guard/run.mjs';

for (const transport of ['seven'])
  test(`guard harness: a renewed ${transport} client gets a working session`, {
    timeout: 120000,
  }, async () => {
    const { targetInfos } = await secondClient(transport, 'guarded');
    assert.ok(Array.isArray(targetInfos));
  });
