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
  url: 'chrome-error://chromewebdata/',
  securityOrigin: '://',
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

test('an ordinary revision change discards the sampled resource reply and publishes a fresh one', async (t) => {
  const f = await backend();
  t.after(f.close);
  const send = f.api.debugger.sendCommand;
  const url = 'https://ordinary.test/';
  const current = {
    id: 'root',
    loaderId: 'ordinary-document',
    url,
    securityOrigin: new URL(url).origin,
  };
  const stale = { ...resource, url: url + 'before.png' };
  let reads = 0;
  let moved = false;
  let publishing = false;
  const ordinary = f.connection.ordinarySessionCommand.bind(f.connection);
  f.connection.ordinarySessionCommand = async (...args) => {
    const result = await ordinary(...args);
    publishing = true;
    return result;
  };
  f.api.debugger.sendCommand = async (source, method, params) => {
    if (method === 'Page.getResourceTree') {
      return { frameTree: { frame: current, resources: [++reads === 1 ? stale : resource] } };
    }
    const result = await send(source, method, params);
    if (publishing && method === 'Page.getFrameTree' && !moved) {
      moved = true;
      await f.api.webNavigation.onCommitted.emit({ tabId: 11, frameId: 0, url });
    }
    return result;
  };
  const reply = await f.command('Page.getResourceTree');
  assert.equal(reply.error, undefined);
  assert.equal(reply.result.frameTree.frame.url, url);
  assert.deepEqual(reply.result.frameTree.resources, [resource]);
  assert.ok(moved);
  assert.equal(reads, 2);
});

test('a live sealed root projects frame and resource trees before the commit notification arrives', async (t) => {
  const f = await backend();
  t.after(f.close);
  const tab = f.connection.tabState(11);
  const previous = tab.documents.frames.get('root').loaderId;
  f.api.tabs.get = async () => ({ id: 11, url: failed, status: 'complete' });
  f.api.debugger.sendCommand = async (_, method) => ({
    frameTree: {
      frame: { ...root },
      ...(method === 'Page.getResourceTree' ? { resources: [{ url: failed, type: 'Image' }] } : {}),
    },
    private: 'root document fields',
  });
  for (const method of ['Page.getFrameTree', 'Page.getResourceTree']) {
    const reply = await f.command(method);
    assert.equal(reply.error, undefined);
    assert.deepEqual(reply.result, {
      frameTree: { frame: safe, ...(method === 'Page.getResourceTree' ? { resources: [] } : {}) },
    });
    assert.match((await f.command(method, { depth: 1 })).error, /refused/);
  }
  assert.equal(tab.documents.frames.get('root').loaderId, previous);
  assert.match(
    (await f.command('Runtime.evaluate', { expression: 'document.title' })).error,
    /refused/
  );
});

test('an ordinary resource-tree read that crosses a live seal refuses the queued result without a commit notification', async (t) => {
  const f = await backend();
  t.after(f.close);
  const send = f.api.debugger.sendCommand;
  let sealed = false;
  f.api.debugger.sendCommand = async (source, method, params) => {
    if (method === 'Page.getResourceTree') {
      const before = await send(source, 'Page.getFrameTree', {});
      sealed = true;
      f.api.tabs.get = async () => ({ id: 11, url: failed, status: 'complete' });
      return { frameTree: { ...before.frameTree, resources: [resource] } };
    }
    if (sealed && method === 'Page.getFrameTree') return { frameTree: { frame: { ...root } } };
    return send(source, method, params);
  };
  const reply = await f.command('Page.getResourceTree');
  assert.equal(sealed, true);
  assert.match(reply.error, /slicc: refused:/);
  assert.equal(reply.result, undefined);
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
