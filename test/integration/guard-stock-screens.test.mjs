import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stockScreens } from './guard/run.mjs';

for (const transport of ['seven'])
  test(`stock Puppeteer browser.screens() answers through ${transport}'s page session`, {
    timeout: 180000,
  }, async () => {
    const { screens, failure, sent, clean } = await stockScreens(transport);
    assert.equal(failure, undefined);
    assert.deepEqual(sent, [
      {
        method: 'Emulation.getScreenInfos',
        route: 'page session',
        answer: `${screens.length} screens`,
      },
    ]);
    assert.ok(Array.isArray(screens) && screens.length > 0);
    for (const screen of screens) {
      assert.equal(typeof screen.id, 'string');
      assert.ok(screen.width > 0 && screen.height > 0, JSON.stringify(screen));
    }
    assert.equal(clean, true);
  });
