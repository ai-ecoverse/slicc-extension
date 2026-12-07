import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backend } from './fixtures/cdp-675-extension-backend.mjs';

function lists(domains) {
  const cookies = domains.map((domain) => ({ name: 'example', value: 'value', domain }));
  return {
    cookies,
    associatedCookies: cookies.map((cookie) => ({ cookie, blockedReasons: [] })),
    exemptedCookies: cookies.map((cookie) => ({ cookie, exemptionReason: 'UserSetting' })),
    blockedCookies: cookies.map((cookie) => ({ cookie, blockedReasons: ['DomainMismatch'] })),
  };
}

for (const transport of ['seven']) {
  test(`${transport}: ordinary Network events retain sign-in cookies and filter all four structured lists`, async (t) => {
    const messages = [];
    const tab = await backend();
    t.after(tab.close);
    const emit = async (method, params) => {
      const before = tab.messages.length;
      await tab.emit(method, params);
      messages.push(...tab.messages.slice(before));
    };
    const ordinary = ['echo.sliccy.ai', 'ims-na1.adobelogin.com'];
    const mixed = ['.sliccy.ai', ordinary[0], 'vault.sliccy.ai', ordinary[1]];
    const requestId = 'ordinary-request';
    const url = 'https://ordinary.test/data';
    const headers = { 'Set-Cookie': 'ordinary=ok; Path=/' };
    await emit('Network.requestWillBeSent', { requestId, request: { url } });
    await emit('Network.responseReceivedExtraInfo', { requestId, headers, ...lists(mixed) });
    assert.equal(
      messages.some((entry) => entry.method.endsWith('ExtraInfo')),
      false
    );
    await emit('Network.responseReceived', { requestId, response: { url }, ...lists(mixed) });
    for (const method of ['Network.responseReceived', 'Network.responseReceivedExtraInfo']) {
      const delivered = messages.filter((entry) => entry.method === method);
      assert.equal(delivered.length, 1, method);
      for (const [key, keep] of Object.entries(lists(ordinary))) {
        assert.deepEqual(delivered[0].params[key], keep, `${method}.${key}`);
      }
    }
    const extra = messages.find((entry) => entry.method.endsWith('ExtraInfo'));
    assert.deepEqual(extra.params.headers, headers);
  });
}
