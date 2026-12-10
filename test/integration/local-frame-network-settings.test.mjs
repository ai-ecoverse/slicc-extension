import assert from 'node:assert/strict';
import test from 'node:test';
import { networkSetting } from '../../extension/guard.js';
import { backend } from './fixtures/cdp-675-extension-backend.mjs';

const quiet = { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
const offline = { ...quiet, offline: true };
const settings = [
  ['Network.emulateNetworkConditions', offline],
  ['Network.overrideNetworkState', offline],
  [
    'Network.emulateNetworkConditionsByRule',
    { matchedNetworkConditions: [{ urlPattern: '', ...offline }] },
  ],
];
const clears = [
  ['Network.emulateNetworkConditions', quiet],
  ['Network.overrideNetworkState', quiet],
  ['Network.emulateNetworkConditionsByRule', { matchedNetworkConditions: [] }],
  [
    'Network.emulateNetworkConditionsByRule',
    { matchedNetworkConditions: [{ urlPattern: '', ...quiet }] },
  ],
  ['Network.emulateNetworkConditionsByRule', { offline: false, matchedNetworkConditions: [] }],
];
const resets = {
  'Network.emulateNetworkConditions': quiet,
  'Network.overrideNetworkState': quiet,
  'Network.emulateNetworkConditionsByRule': { offline: false, matchedNetworkConditions: [] },
};

const child = (id, url, childFrames) => ({
  frame: { id, parentId: 'root', loaderId: `${id}-doc`, url, securityOrigin: new URL(url).origin },
  ...(childFrames ? { childFrames } : {}),
});

async function page(t) {
  const f = await backend();
  t.after(f.close);
  const local = { frames: [], during: undefined, tree: undefined };
  const send = f.api.debugger.sendCommand;
  f.api.debugger.sendCommand = async (source, method, params) => {
    if (method === 'Page.getFrameTree' && !source?.sessionId) {
      if (local.tree) return local.tree();
      const tree = await send(source, method, params);
      return { frameTree: { ...tree.frameTree, childFrames: local.frames } };
    }
    const result = await send(source, method, params);
    if (local.during?.(method, params)) local.during = undefined;
    return result;
  };
  return { f, local };
}

const sent = (f, before, method) => f.calls.slice(before).filter((call) => call.method === method);

test('only settings that turn emulation on count as network settings', () => {
  for (const [method, params] of settings) assert.equal(networkSetting(method, params), true);
  for (const [method, params] of clears) assert.equal(networkSetting(method, params), false);
  assert.equal(networkSetting('Network.setCacheDisabled', { cacheDisabled: true }), false);
  assert.equal(networkSetting('Network.emulateNetworkConditions', { ...quiet, latency: 40 }), true);
  assert.equal(
    networkSetting('Network.overrideNetworkState', { ...quiet, connectionType: 'cellular3g' }),
    true
  );
  assert.equal(
    networkSetting('Network.emulateNetworkConditionsByRule', {
      emulateOfflineServiceWorker: true,
      matchedNetworkConditions: [],
    }),
    true
  );
  assert.equal(
    networkSetting('Network.emulateNetworkConditionsByRule', {
      matchedNetworkConditions: [{ ...quiet }],
    }),
    true
  );
});

for (const [method, params] of settings) {
  test(`${method} is refused while a same-process frame is protected`, async (t) => {
    const { f, local } = await page(t);
    local.frames = [child('seven', 'https://seven.sliccy.ai/')];
    const before = f.calls.length;
    const reply = await f.command(method, params);
    assert.match(reply.error ?? '', /^slicc: refused:/);
    assert.equal(sent(f, before, method).length, 0);
  });

  test(`${method} is refused while a nested same-process frame is protected`, async (t) => {
    const { f, local } = await page(t);
    local.frames = [
      child('apex', 'https://sliccy.ai/', [child('vault', 'https://vault.sliccy.ai/private')]),
    ];
    const reply = await f.command(method, params);
    assert.match(reply.error ?? '', /^slicc: refused:/);
  });

  test(`${method} reaches a page whose same-process frames are ordinary`, async (t) => {
    const { f, local } = await page(t);
    local.frames = [child('plain', 'https://ordinary.test/frame')];
    const before = f.calls.length;
    const reply = await f.command(method, params);
    assert.equal(reply.error, undefined);
    assert.deepEqual(
      sent(f, before, method).map((call) => call.params),
      [params]
    );
  });

  test(`${method} is reset when a protected frame commits in the page's process`, async (t) => {
    const { f, local } = await page(t);
    assert.equal((await f.command(method, params)).error, undefined);
    const before = f.calls.length;
    await f.emit('Page.frameNavigated', {
      frame: {
        id: 'plain',
        parentId: 'root',
        loaderId: 'plain-doc',
        url: 'https://ordinary.test/',
      },
    });
    assert.equal(sent(f, before, method).length, 0);
    local.frames = [child('seven', 'https://seven.sliccy.ai/')];
    await f.emit('Page.frameNavigated', { frame: local.frames[0].frame });
    assert.deepEqual(
      sent(f, before, method).map((call) => call.params),
      [resets[method]]
    );
    assert.match((await f.command(method, params)).error ?? '', /^slicc: refused:/);
    local.frames = [];
    const again = f.calls.length;
    assert.equal((await f.command(method, params)).error, undefined);
    assert.equal(sent(f, again, method).length, 1);
  });

  test(`${method} is reset when a protected frame commits while it runs`, async (t) => {
    const { f, local } = await page(t);
    local.during = (name) => {
      if (name !== method) return false;
      local.frames = [child('vault', 'https://vault.sliccy.ai/private')];
      return true;
    };
    const before = f.calls.length;
    const reply = await f.command(method, params);
    assert.match(reply.error ?? '', /^slicc: refused:/);
    assert.deepEqual(
      sent(f, before, method).map((call) => call.params),
      [params, resets[method]]
    );
  });
}

for (const [index, [method, params]] of clears.entries()) {
  test(`${method} that only turns emulation off reaches a page with a protected frame (${index})`, async (t) => {
    const { f, local } = await page(t);
    local.frames = [child('seven', 'https://seven.sliccy.ai/')];
    const before = f.calls.length;
    const reply = await f.command(method, params);
    assert.equal(reply.error, undefined);
    assert.equal(sent(f, before, method).length, 1);
  });
}

test('Network.setCacheDisabled reaches a page with a protected frame and is never reset', async (t) => {
  const { f, local } = await page(t);
  local.frames = [child('seven', 'https://seven.sliccy.ai/')];
  const before = f.calls.length;
  const reply = await f.command('Network.setCacheDisabled', { cacheDisabled: true });
  assert.equal(reply.error, undefined);
  await f.emit('Page.frameNavigated', { frame: local.frames[0].frame });
  assert.deepEqual(
    sent(f, before, 'Network.setCacheDisabled').map((call) => call.params),
    [{ cacheDisabled: true }]
  );
});

test('every applied setting of the tab is reset once, whichever session made it', async (t) => {
  const { f, local } = await page(t);
  f.connection.handle({
    id: 900,
    method: 'Target.attachToTarget',
    params: { targetId: '11', flatten: true },
  });
  await f.connection.settled();
  const second = f.messages.find((message) => message.id === 900)?.result?.sessionId;
  assert.ok(second && second !== f.sessionId);
  for (const [index, [method, params]] of settings.entries())
    assert.equal((await f.command(method, params, index ? second : f.sessionId)).error, undefined);
  const before = f.calls.length;
  local.frames = [child('seven', 'https://seven.sliccy.ai/')];
  await f.emit('Page.frameNavigated', { frame: local.frames[0].frame });
  await f.emit('Page.frameNavigated', { frame: local.frames[0].frame });
  for (const [method] of settings)
    assert.deepEqual(
      sent(f, before, method).map((call) => call.params),
      [resets[method]]
    );
});

for (const [name, tree] of [
  ['fails', () => Promise.reject(new Error('Inspected target navigated or closed'))],
  ['has no root', () => ({})],
]) {
  test(`a network setting is not sent while the frame tree read ${name}`, async (t) => {
    const { f, local } = await page(t);
    local.tree = tree;
    const before = f.calls.length;
    const reply = await f.command(...settings[1]);
    assert.match(reply.error ?? '', /^slicc: refused:/);
    assert.equal(sent(f, before, settings[1][0]).length, 0);
  });
}

test('a restored page whose same-process frames include a protected one resets network emulation', async (t) => {
  const { f, local } = await page(t);
  const [method, params] = settings[1];
  assert.equal((await f.command(method, params)).error, undefined);
  const before = f.calls.length;
  const root = { id: 'root', loaderId: 'ordinary-document', url: 'https://ordinary.test/' };
  await f.emit('Page.frameNavigated', { frame: root, type: 'BackForwardCacheRestore' });
  assert.equal(sent(f, before, method).length, 0);
  local.frames = [child('vault', 'https://vault.sliccy.ai/private')];
  await f.emit('Page.frameNavigated', { frame: root, type: 'BackForwardCacheRestore' });
  assert.deepEqual(
    sent(f, before, method).map((call) => call.params),
    [resets[method]]
  );
});

test('an unreadable frame tree after a page commit resets network emulation', async (t) => {
  const { f, local } = await page(t);
  const [method, params] = settings[0];
  assert.equal((await f.command(method, params)).error, undefined);
  const before = f.calls.length;
  local.tree = () => Promise.reject(new Error('Inspected target navigated or closed'));
  await f.emit('Page.frameNavigated', {
    frame: { id: 'root', loaderId: 'ordinary-document', url: 'https://ordinary.test/' },
  });
  assert.deepEqual(
    sent(f, before, method).map((call) => call.params),
    [resets[method]]
  );
});
