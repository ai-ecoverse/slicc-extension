import assert from 'node:assert/strict';
import test from 'node:test';
import { backend } from './fixtures/cdp-675-extension-backend.mjs';

const failed = 'https://vault.sliccy.ai/private?secret';
const origin = new URL(failed).origin;
const root = {
  id: 'root',
  loaderId: 'sealed',
  url: 'chrome-error://chromewebdata/',
  securityOrigin: '://',
  unreachableUrl: failed,
  name: 'private name',
};
const safe = {
  id: 'root',
  loaderId: 'sealed',
  url: origin,
  securityOrigin: '',
  unreachableUrl: origin,
};
const child = {
  id: 'child',
  parentId: 'root',
  loaderId: 'child-loader',
  url: 'https://ordinary.test/child',
  securityOrigin: 'https://ordinary.test',
  name: 'private parent name',
};
const resource = { url: 'https://ordinary.test/image.png', type: 'Image' };

async function sealed(t) {
  const f = await backend();
  t.after(f.close);
  f.api.tabs.get = async () => ({ id: 11, url: failed, status: 'complete' });
  await f.emit('Page.frameNavigated', { frame: { ...root } });
  return f;
}

test('sealed page tree reads project both replies without releasing root resources or fields', async (t) => {
  const f = await sealed(t);
  const sent = [];
  f.api.debugger.sendCommand = async (_, method) => {
    sent.push(method);
    const resources = method === 'Page.getResourceTree';
    return {
      frameTree: {
        frame: { ...root },
        ...(resources ? { resources: [{ url: failed }] } : {}),
        childFrames: [
          {
            frame: { ...child },
            ...(resources ? { resources: [resource, { url: failed, type: 'Image' }] } : {}),
          },
        ],
      },
      private: 'extra',
    };
  };
  for (const method of ['Page.getFrameTree', 'Page.getResourceTree']) {
    const reply = await f.command(method);
    assert.equal(reply.error, undefined, method);
    assert.deepEqual(reply.result.frameTree.frame, safe);
    assert.doesNotMatch(JSON.stringify(reply.result), /private|secret/);
    const node = reply.result.frameTree.childFrames[0];
    assert.equal(node.frame.url, child.url);
    if (method === 'Page.getResourceTree') {
      assert.deepEqual(reply.result.frameTree.resources, []);
      assert.deepEqual(node.resources, [resource]);
    } else assert.ok(!Object.hasOwn(reply.result.frameTree, 'resources'));
    const before = sent.length;
    assert.match((await f.command(method, { depth: -1 })).error, /refused/);
    assert.equal(sent.slice(before).includes('Page.getResourceTree'), false);
  }
});

for (const moved of ['loader', 'session', 'unplaced', 'child', 'protected'])
  test(
    'sealed resource tree refuses a stale or unverified ' + moved + ' before publication',
    async (t) => {
      const f = await sealed(t);
      let sampled = { frame: { ...root } };
      f.api.debugger.sendCommand = async (_, method) => {
        if (method === 'Page.getFrameTree') return { frameTree: structuredClone(sampled) };
        assert.equal(method, 'Page.getResourceTree');
        const result = { frameTree: { frame: { ...root }, resources: [{ url: failed }] } };
        if (moved === 'loader') sampled = { frame: { ...root, loaderId: 'new' } };
        if (moved === 'session') f.connection.state.sessions.delete(f.sessionId);
        if (moved === 'unplaced')
          result.frameTree.childFrames = [{ frame: { ...child }, resources: [] }];
        if (moved === 'child') sampled.childFrames = [{ frame: { ...child } }];
        if (moved === 'protected') sampled.frame = { ...root, url: failed, securityOrigin: origin };
        return result;
      };
      const reply = await f.command('Page.getResourceTree');
      assert.match(reply.error, /refused/);
      assert.equal(reply.result, undefined);
    }
  );
