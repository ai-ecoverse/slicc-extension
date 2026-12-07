import assert from 'node:assert/strict';
import test from 'node:test';
import { backend } from './fixtures/cdp-675-extension-backend.mjs';

const conditions = { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
const writes = [
  ['Network.setCacheDisabled', { cacheDisabled: true }],
  ['Network.emulateNetworkConditions', conditions],
  ['Network.overrideNetworkState', conditions],
  ['Network.emulateNetworkConditionsByRule', { offline: true, matchedNetworkConditions: [] }],
];

async function page(t, history) {
  const f = await backend();
  t.after(f.close);
  const send = f.api.debugger.sendCommand;
  f.api.debugger.sendCommand = async (source, method, params) =>
    method === 'Page.getNavigationHistory'
      ? { currentIndex: 0, entries: [{ url: history }] }
      : send(source, method, params);
  f.connection.tabState(11).setupLock = true;
  return f;
}

for (const [method, params] of writes) {
  test(`${method} stays refused while a protected history entry holds the setup lock`, async (t) => {
    const f = await page(t, 'https://vault.sliccy.ai/private');
    const before = f.calls.length;
    const reply = await f.command(method, params);
    assert.match(reply.error ?? '', /^slicc: refused:/);
    assert.equal(reply.result, undefined);
    assert.ok(!f.calls.slice(before).some((call) => call.method === method));
  });

  test(`${method} reaches an ordinary page once its history is ordinary`, async (t) => {
    const f = await page(t, 'https://ordinary.test/');
    const before = f.calls.length;
    const reply = await f.command(method, params);
    assert.equal(reply.error, undefined);
    assert.ok(f.calls.slice(before).some((call) => call.method === method));
  });
}
