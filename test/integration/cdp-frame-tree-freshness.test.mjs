import assert from 'node:assert/strict';
import test from 'node:test';
import { backend } from './fixtures/cdp-675-extension-backend.mjs';
import { initialNavigation } from './fixtures/cdp-initial-navigation.mjs';

const root = {
  id: 'root',
  loaderId: 'ordinary-document',
  url: 'https://ordinary.test/',
  securityOrigin: 'https://ordinary.test',
};
const ordinaryChild = {
  id: 'child',
  parentId: 'root',
  loaderId: 'child-document',
  url: 'https://ordinary.test/iframe',
  securityOrigin: 'https://ordinary.test',
};
const unplaced = () => ({
  frameTree: {
    frame: { ...root },
    childFrames: [
      {
        frame: {
          id: 'child',
          parentId: 'root',
          loaderId: 'child-document',
          url: '',
          securityOrigin: '',
        },
      },
    ],
  },
});

test('seven re-inventories a root that commits during the initial attach origin probe', async (t) => {
  const f = await initialNavigation(t);
  const { sessionId } = await f.attach();
  assert.deepEqual(f.reads.slice(0, 3), ['initial', 'committed', 'committed']);
  await f.cdp.send('DOM.enable', {}, sessionId);
  const { root } = await f.cdp.send('DOM.getDocument', { depth: 0 }, sessionId);
  assert.equal(root.documentURL, f.url);
  assert.equal(
    (await f.cdp.send('Page.getFrameTree', {}, sessionId)).frameTree.frame.loaderId,
    'committed'
  );
});

test('a protected root replacement during attach publishes no session', async (t) => {
  const f = await initialNavigation(t, 'https://vault.sliccy.ai/');
  await assert.rejects(f.attach(), /refused|detached/i);
  assert.ok(!f.replies.some(({ method }) => method === 'Target.attachedToTarget'));
});

test('popup titles are sampled from the guarded document, never inferred from the opener tab', async (t) => {
  const f = await backend();
  t.after(f.close);
  const page = { id: 11, openerTabId: 10, url: 'about:blank', title: 'unverified' };
  f.api.tabs.query = async () => [page];
  f.api.tabs.get = async (id) => (id === page.id ? page : { id, url: 'https://ordinary.test' });
  let securityOrigin = '://',
    principal = 'https://ordinary.test';
  f.connection.frameOf = async () => ({
    id: 'root',
    loaderId: 'sample',
    url: 'about:blank',
    securityOrigin,
  });
  f.connection.readWorld = async () => [principal, 'verified title'];
  const list = async () => (await f.connection.targets()).targetInfos[0];
  assert.equal((await list()).title, 'verified title');
  principal = 'https://vault.sliccy.ai';
  assert.notEqual((await list()).title, 'verified title');
  securityOrigin = principal;
  principal = 'https://ordinary.test';
  assert.notEqual(
    (await f.connection.targetInfo({ targetId: '11' })).targetInfo.title,
    'verified title'
  );
  await f.connection.discover({ discover: true });
  assert.ok(!JSON.stringify(f.messages.at(-1)).includes('unverified'));
});

for (const method of ['Runtime.bindingCalled', 'Runtime.consoleAPICalled']) {
  test(
    method + ' from a new ordinary document survives a concurrent native load notification',
    async (t) => {
      const f = await backend();
      t.after(f.close);
      await f.command('Runtime.enable');
      await f.emit('Page.frameNavigated', { frame: root });
      await f.emit('Runtime.executionContextCreated', {
        context: {
          id: 24,
          uniqueId: 'new-default',
          origin: root.securityOrigin,
          auxData: { isDefault: true, frameId: root.id },
        },
      });
      const send = f.api.debugger.sendCommand;
      let reads = 0;
      f.api.debugger.sendCommand = async (source, name, params) => {
        const result = await send(source, name, params);
        if (name === 'Page.getFrameTree' && ++reads === 2)
          await f.api.webNavigation[
            method === 'Runtime.bindingCalled' ? 'onDOMContentLoaded' : 'onCompleted'
          ].emit({ tabId: 11, frameId: 0, documentId: 'ordinary-document' });
        return result;
      };
      const params =
        method === 'Runtime.bindingCalled'
          ? { name: 'probeBinding', payload: 'ordinary', executionContextId: 24 }
          : { type: 'log', args: [{ type: 'string', value: 'ordinary' }], executionContextId: 24 };
      await f.emit(method, params);
      assert.equal(reads, 2);
      assert.equal(
        f.messages.filter(
          (event) => event.method === method && event.params.executionContextId === 24
        ).length,
        1
      );
    }
  );
}

test('an actual native commit during a seal still withholds the in-flight event', async (t) => {
  const f = await backend();
  t.after(f.close);
  await f.command('Runtime.enable');
  const send = f.api.debugger.sendCommand;
  let reads = 0;
  f.api.debugger.sendCommand = async (source, method, params) => {
    const result = await send(source, method, params);
    if (method === 'Page.getFrameTree' && ++reads === 2)
      await f.api.webNavigation.onCommitted.emit({
        tabId: 11,
        frameId: 0,
        url: root.url,
        documentId: 'replacement',
      });
    return result;
  };
  await f.emit('Runtime.bindingCalled', {
    executionContextId: 1,
    name: 'probeBinding',
    payload: 'fixture',
  });
  assert.equal(f.messages.filter((e) => e.method === 'Runtime.bindingCalled').length, 0);
});

for (const newer of ['commit', 'protected context']) {
  test(
    'an inventory cannot replace a newer ' + newer + ' with its stale child-origin read',
    async (t) => {
      const f = await backend();
      t.after(f.close);
      const c = f.connection,
        tab = c.tabState(11);
      const sampled = unplaced().frameTree;
      const child = sampled.childFrames[0].frame;
      let settle, enter;
      const entered = new Promise((r) => {
        enter = r;
      });
      c.documentOrigin = () =>
        new Promise((resolve) => {
          settle = resolve;
          enter();
        });
      c.frameOf = async () => child;
      const inventory = c.indexFrames(11, tab, sampled);
      await entered;
      const origin = 'https://vault.sliccy.ai';
      if (newer === 'commit')
        await f.emit('Page.frameNavigated', {
          frame: { ...ordinaryChild, loaderId: 'next', url: origin, securityOrigin: origin },
        });
      else
        await f.emit('Runtime.executionContextCreated', {
          context: {
            id: 10,
            origin,
            uniqueId: 'vault-default',
            auxData: { isDefault: true, frameId: 'child' },
          },
        });
      settle('https://ordinary.test');
      await inventory;
      assert.equal(c.frameProtected(tab, 'child'), true);
    }
  );
}

for (const method of ['Page.getFrameTree', 'Page.getResourceTree']) {
  for (const event of ['Page.frameNavigated', 'Page.frameAttached']) {
    test(`${method} sampled before ${event} cannot prune or latch a now-placed ordinary frame`, async (t) => {
      const fixture = await backend();
      t.after(fixture.close);
      const send = fixture.api.debugger.sendCommand;
      let resolve;
      fixture.api.debugger.sendCommand = (source, name, params) => {
        if (name !== method) return send(source, name, params);
        if (resolve)
          return Promise.resolve({
            frameTree: { frame: root, childFrames: [{ frame: ordinaryChild }] },
          });
        return new Promise((done) => {
          resolve = done;
        });
      };
      const reading = fixture.connection.send(11, method, {});
      assert.equal(typeof resolve, 'function');
      await fixture.emit(
        event,
        event === 'Page.frameNavigated'
          ? { frame: ordinaryChild }
          : { frameId: 'child', parentFrameId: 'root' }
      );
      const tab = fixture.connection.tabState(11);
      fixture.connection.watchFrame(11, tab, ordinaryChild);
      assert.equal(tab.frames.get('child'), false);
      resolve(unplaced());
      const result = await reading;
      if (method === 'Page.getFrameTree') {
        await fixture.connection.learn(11, tab, method, result);
        assert.equal(result.frameTree.childFrames[0].frame.url, ordinaryChild.url);
      } else
        await assert.rejects(fixture.connection.learn(11, tab, method, result), /slicc: refused:/);
      assert.equal(
        tab.frames.get('child'),
        false,
        'stale tree must not overwrite the ordinary commit'
      );
      assert.equal(
        result.frameTree.childFrames.length,
        1,
        'stale tree must not prune after a frame event'
      );
      assert.equal(fixture.connection.frameHidden(tab, ordinaryChild), false);
    });
  }
  test(`${method} sampled while a frame really is unplaced still prunes and latches it`, async (t) => {
    const fixture = await backend();
    t.after(fixture.close);
    const send = fixture.api.debugger.sendCommand;
    fixture.api.debugger.sendCommand = (source, name, params) =>
      name === method || name === 'Page.getFrameTree'
        ? Promise.resolve(unplaced())
        : send(source, name, params);
    const tab = fixture.connection.tabState(11);
    const result = await fixture.connection.send(11, method, {});
    await fixture.connection.learn(11, tab, method, result);
    assert.equal(tab.frames.get('child'), true, 'a current unplaced frame must remain protected');
    assert.equal(result.frameTree.childFrames.length, 0);
    assert.equal(fixture.connection.frameHidden(tab, ordinaryChild), true);
  });
}
