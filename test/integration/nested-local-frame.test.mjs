import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { listen } from '../../extension/cdp.js';

const ORDINARY = 'https://ordinary.test/';
const CHILD = 'https://ordinary.test/child';
const GRAND = 'https://ordinary.test/grand';
const SIBLING = 'https://ordinary.test/sibling';
const VAULT = 'https://vault.sliccy.ai/mid';
const SRCDOC = 'about:srcdoc';

const bundled = await build({
  entryPoints: ['six/extension/cdp-shield.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
});
const { TabShield, Bounded } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`
);

function bus() {
  const listeners = new Set();
  return {
    addListener(listener) {
      listeners.add(listener);
    },
    removeListener(listener) {
      listeners.delete(listener);
    },
    async emit(...args) {
      for (const listener of listeners) await listener(...args);
    },
  };
}

function frame(id, url, parentId) {
  return {
    id,
    ...(parentId ? { parentId } : {}),
    loaderId: `${id}-loader`,
    url,
    securityOrigin: url.startsWith('about:') ? 'null' : new URL(url).origin,
    mimeType: 'text/html',
  };
}

function node(id, url, parentId, children = [], resources = []) {
  return {
    frame: frame(id, url, parentId),
    childFrames: children,
    resources,
  };
}

function rootOnly() {
  return node('root', ORDINARY, undefined, [], [{ url: ORDINARY, type: 'Document' }]);
}

function nested(grandUrl = GRAND) {
  const grand = node('grand', grandUrl, 'mid', [], [{ url: grandUrl, type: 'Document' }]);
  const src = node('src', SRCDOC, 'mid', [], [{ url: SRCDOC, type: 'Document' }]);
  src.frame.securityOrigin = new URL(VAULT).origin;
  const mid = node('mid', VAULT, 'root', [grand, src], [{ url: VAULT, type: 'Document' }]);
  return node('root', ORDINARY, undefined, [mid], [{ url: ORDINARY, type: 'Document' }]);
}

function ordinaryNest() {
  const grand = node('grand', GRAND, 'child', [], [{ url: GRAND, type: 'Document' }]);
  const child = node('child', CHILD, 'root', [grand], [{ url: CHILD, type: 'Document' }]);
  return node('root', ORDINARY, undefined, [child], [{ url: ORDINARY, type: 'Document' }]);
}

function names(tree) {
  const found = [];
  const walk = (entry) => {
    if (!entry || typeof entry !== 'object') return;
    if (typeof entry.frame?.id === 'string') found.push(entry.frame.id);
    if (typeof entry.frame?.url === 'string') found.push(entry.frame.url);
    for (const resource of entry.resources ?? []) {
      if (typeof resource.url === 'string') found.push(resource.url);
    }
    for (const child of entry.childFrames ?? []) walk(child);
  };
  walk(tree);
  return found;
}

function sent(requestId, frameId, url, type) {
  return {
    requestId,
    frameId,
    loaderId: `${frameId}-loader`,
    documentURL: url,
    type,
    request: { url, method: 'GET', headers: {} },
    initiator: { type: 'other' },
  };
}

function received(requestId, frameId, url, type) {
  return {
    requestId,
    frameId,
    loaderId: `${frameId}-loader`,
    type,
    response: { url, status: 200, headers: { 'content-type': 'text/html' } },
  };
}

function extra(requestId) {
  return {
    requestId,
    statusCode: 200,
    headers: { 'content-type': 'text/html' },
  };
}

function context(id, frameId, origin) {
  return {
    context: {
      id,
      uniqueId: `${frameId}-context`,
      origin,
      auxData: { isDefault: true, frameId },
    },
  };
}

function paused(requestId, frameId, url, type = 'Script') {
  return {
    requestId,
    frameId,
    networkId: `${requestId}-net`,
    resourceType: type,
    request: { url, method: 'GET', headers: {} },
  };
}

async function open(
  transport,
  initial,
  worldOrigin = () => 'https://ordinary.test',
  tabUrl = () => ORDINARY
) {
  const published = [];
  const continued = [];
  const forwarded = [];
  let tree = initial;
  const events = bus();
  const readTab = async () => ({ id: 1, url: tabUrl(), status: 'complete' });
  const readFrames = async () => [
    { frameId: 0, parentFrameId: -1, url: ORDINARY, errorOccurred: false },
  ];
  const send = async (method, params = {}) => {
    forwarded.push(method);
    if (['Fetch.continueRequest', 'Fetch.continueWithAuth', 'Fetch.failRequest'].includes(method)) {
      continued.push({ method, ...(params ?? {}) });
      return {};
    }
    if (method === 'Page.getFrameTree' || method === 'Page.getResourceTree') {
      return { frameTree: structuredClone(tree) };
    }
    if (method === 'Page.getNavigationHistory') {
      return { currentIndex: 0, entries: [{ id: 1, url: ORDINARY }] };
    }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
    if (method === 'Runtime.evaluate') {
      if (params.expression === 'self.origin') return { result: { value: await worldOrigin() } };
      if (
        params.expression === '({})' &&
        ['inner-context', 'root-context'].includes(params.uniqueContextId)
      )
        return { result: { type: 'object', objectId: '1.7.1' } };
      if (
        params.expression === '6 * 7' &&
        ['inner-context', 'root-context'].includes(params.uniqueContextId)
      )
        return { result: { type: 'number', value: 42 } };
      return { result: { type: 'string', value: 'https://ordinary.test' } };
    }
    if (method === 'DOM.getDocument') return { root: { nodeId: 1, backendNodeId: 1 } };
    if (method === 'Accessibility.getFullAXTree') return { nodes: [] };
    if (method === 'DOMSnapshot.captureSnapshot') return { documents: [], strings: [] };
    return {};
  };
  let command;
  let emit;
  let prepareChild = () => {};
  let close = () => {};
  let session;
  if (transport === 'seven') {
    const connection = listen(
      {
        name: 'slicc-fetch',
        sender: {
          id: 'fixture',
          url: 'https://seven.sliccy.ai/',
          origin: 'https://seven.sliccy.ai',
        },
        onDisconnect: bus(),
        postMessage(message) {
          published.push(message);
        },
      },
      'fixture',
      {
        tabs: {
          get: readTab,
          query: async () => [],
          onUpdated: bus(),
          onCreated: bus(),
          onRemoved: bus(),
          onActivated: bus(),
        },
        windows: { onRemoved: bus() },
        webNavigation: {
          getAllFrames: readFrames,
          getFrame: async () => ({ url: ORDINARY, errorOccurred: false }),
          onCreatedNavigationTarget: bus(),
          onCommitted: bus(),
          onCompleted: bus(),
          onDOMContentLoaded: bus(),
          onErrorOccurred: bus(),
          onHistoryStateUpdated: bus(),
          onReferenceFragmentUpdated: bus(),
          onTabReplaced: bus(),
        },
        debugger: {
          onEvent: events,
          onDetach: bus(),
          attach: async () => {},
          detach: async () => {},
          sendCommand: async (_target, method, params) => send(method, params),
        },
      }
    );
    assert.ok(connection);
    ({ sessionId: session } = await connection.attach({ targetId: '1', flatten: true }));
    let id = 1;
    command = async (method, params = {}) => {
      const next = ++id;
      await connection.run({ id: next, method, params, sessionId: session });
      await connection.settled();
      return published.findLast((message) => message.id === next);
    };
    emit = async (method, params) => {
      await events.emit({ tabId: 1 }, method, params);
      await connection.settled();
    };
    prepareChild = (frameId) => {
      const tab = connection.tabState(1);
      tab.mainFrameId = 'root';
      tab.frames.set('root', false);
      tab.frames.set(frameId, true);
      tab.pendingFrames.add(frameId);
    };
    close = () => connection.close();
  } else {
    const failedDocuments = new Bounded(200);
    const shield = new TabShield(send, () => {}, failedDocuments, readTab, readFrames);
    await shield.install();
    command = async (method, params = {}) => {
      try {
        return { result: await shield.command(method, params, send) };
      } catch (error) {
        return { error: String(error.message ?? error) };
      }
    };
    emit = async (method, params) => {
      const delivered = await shield.onEvent(method, params);
      for (const message of delivered ?? []) {
        const params = shield.eventParams(message.method, message.params);
        if (params) published.push({ ...message, params });
      }
    };
    close = () => {};
  }
  await command('Page.enable');
  await command('Runtime.enable');
  await command('Page.setLifecycleEventsEnabled', { enabled: true });
  const hit = (method, pred = () => true) =>
    published.some((message) => message.method === method && pred(message.params ?? {}));
  return {
    command,
    emit,
    close,
    hit,
    prepareChild,
    continued,
    forwarded,
    setTree(next) {
      tree = next;
    },
  };
}

const ERROR_DOCUMENT = 'chrome-error://chromewebdata/';
const recoverySubscription = {
  patterns: [
    { urlPattern: '*', requestStage: 'Request' },
    { urlPattern: '*', requestStage: 'Response' },
  ],
  handleAuthRequests: true,
};

async function errorCommit(fixture, failedUrl, loaderId) {
  const tree = rootOnly();
  tree.frame = {
    ...tree.frame,
    url: ERROR_DOCUMENT,
    securityOrigin: '://',
    unreachableUrl: failedUrl,
    loaderId,
  };
  fixture.setTree(tree);
  await fixture.emit('Page.frameNavigated', { frame: tree.frame });
}

async function checkFetchVisibility(fixture, stage, failedUrl) {
  const cases = [
    ['other-protected', 'https://seven.sliccy.ai/doc'],
    ['failed', failedUrl],
    ['ordinary', SIBLING],
  ];
  for (const [name, url] of cases) {
    for (const kind of ['request', 'response', 'auth', 'document']) {
      const id = `${stage}-${name}-${kind}`;
      const event = kind === 'auth' ? 'Fetch.authRequired' : 'Fetch.requestPaused';
      const params = paused(id, 'root', url, kind === 'document' ? 'Document' : 'Script');
      if (kind === 'auth')
        params.authChallenge = {
          source: 'Server',
          origin: ORDINARY,
          scheme: 'basic',
          realm: 'test',
        };
      if (kind === 'response') params.responseStatusCode = 200;
      const start = fixture.continued.length;
      await fixture.emit(event, params);
      const ordinary = name === 'ordinary';
      assert.equal(
        fixture.hit(event, (p) => p.requestId === id),
        ordinary,
        id
      );
      const actions = fixture.continued.slice(start).filter((p) => p.requestId === id);
      const expected =
        kind === 'auth'
          ? { method: 'Fetch.continueWithAuth', authChallengeResponse: { response: 'Default' } }
          : kind === 'document'
            ? { method: 'Fetch.failRequest', errorReason: 'BlockedByClient' }
            : { method: 'Fetch.continueRequest' };
      assert.deepEqual(actions, ordinary ? [] : [{ ...expected, requestId: id }], id);
    }
  }
}

for (const transport of ['seven', 'six-bridge']) {
  test(`${transport}: a pre-existing event subscription cannot publish sealed content and recovers on navigation`, async (t) => {
    let live = ORDINARY;
    const f = await open(transport, rootOnly(), undefined, () => live);
    t.after(f.close);
    assert.equal((await f.command('Log.enable')).error, undefined);
    await f.emit('Log.entryAdded', { entry: { text: 'before' } });
    assert.ok(f.hit('Log.entryAdded', (p) => p.entry.text === 'before'));
    live = VAULT;
    await errorCommit(f, live, 'sealed');
    const before = f.forwarded.length;
    for (const domain of [
      'Page',
      'Runtime',
      'Network',
      'DOM',
      'CSS',
      'Log',
      'Performance',
      'Audits',
    ])
      assert.deepEqual((await f.command(domain + '.enable')).result, {}, domain);
    for (const domain of ['Network', 'DOM', 'CSS', 'Log', 'Performance', 'Audits'])
      assert.ok(f.forwarded.slice(before).includes(domain + '.enable'), domain);
    for (const method of [
      'Runtime.bindingCalled',
      'Audits.issueAdded',
      'CSS.styleSheetAdded',
      'Log.entryAdded',
      'Accessibility.nodesUpdated',
      'Debugger.scriptParsed',
    ]) {
      await f.emit(method, { marker: 'sealed' });
      assert.equal(
        f.hit(method, (p) => p.marker === 'sealed'),
        false,
        method
      );
    }
    const afterSetup = f.forwarded.length;
    const ordinary = rootOnly();
    ordinary.frame.url = new URL('/blank?burst=recovery', ORDINARY).href;
    const doc = sent('recovery-doc', ordinary.frame.id, ordinary.frame.url, 'Document');
    doc.loaderId = ordinary.frame.loaderId;
    doc.request.headers = { 'X-Sealed': 'sealed-marker' };
    doc.initiator = { type: 'other', url: ORDINARY + 'sealed-marker' };
    await f.emit('Network.requestWillBeSent', doc);
    assert.ok(
      f.hit(
        'Network.requestWillBeSent',
        (p) =>
          p.requestId === doc.requestId &&
          p.request.url === new URL(ORDINARY).origin &&
          !JSON.stringify(p).includes('sealed-marker')
      ),
      'the navigation is observable, but only as origin-only metadata'
    );
    live = ordinary.frame.url;
    f.setTree(ordinary);
    await f.emit('Page.frameNavigated', { frame: ordinary.frame });
    assert.ok(f.hit('Page.frameNavigated', (p) => p.frame.url === live));
    for (const [method, params] of [
      [
        'Runtime.executionContextCreated',
        context(15, ordinary.frame.id, ordinary.frame.securityOrigin),
      ],
      ['DOM.documentUpdated', {}],
      [
        'CSS.styleSheetAdded',
        { header: { styleSheetId: 'after', frameId: ordinary.frame.id, sourceURL: live } },
      ],
      ['Log.entryAdded', { entry: { text: 'after' } }],
      [
        'Audits.issueAdded',
        { issue: { code: 'ContentSecurityPolicyIssue', details: { url: live } } },
      ],
    ]) {
      await f.emit(method, params);
      assert.ok(
        f.hit(method, (p) => JSON.stringify(p) === JSON.stringify(params)),
        method
      );
    }
    assert.match(
      (await f.command('Network.getRequestPostData', { requestId: doc.requestId })).error ?? '',
      /slicc: refused:/,
      'projected request IDs grant no body access after recovery'
    );
    assert.ok(
      !f.forwarded.slice(afterSetup).some((method) => method.endsWith('.enable')),
      'the client did not re-enable a domain'
    );
  });

  test(`${transport}: sealed error Fetch setup keeps protected pauses and auth private across reload`, async (t) => {
    for (const failedUrl of [VAULT, 'https://[']) {
      let live = ORDINARY;
      const f = await open(transport, rootOnly(), undefined, () => live);
      t.after(f.close);
      live = failedUrl;
      await errorCommit(f, failedUrl, 'failed-L1');
      assert.match(
        String((await f.command('Runtime.evaluate', { expression: '1' })).error),
        /slicc: refused:/
      );
      assert.equal((await f.command('Fetch.enable', recoverySubscription)).error, undefined);
      await checkFetchVisibility(f, 'before-reload', failedUrl);
      assert.equal((await f.command('Page.reload')).error, undefined);
      await errorCommit(f, failedUrl, 'failed-L2');
      assert.match(String((await f.command('Page.captureScreenshot')).error), /slicc: refused:/);
      await checkFetchVisibility(f, 'after-reload', failedUrl);
    }
  });

  if (transport === 'six-bridge')
    test('Six rebinds a reused numeric ID on a cross-process commit without a contexts-cleared event', async (t) => {
      const f = await open(transport, rootOnly());
      t.after(f.close);
      await errorCommit(f, VAULT, 'sealed');
      await f.emit('Runtime.executionContextCreated', {
        context: {
          id: 5,
          uniqueId: 'old-extension',
          origin: 'chrome-extension://fixture',
          name: 'foreign',
          auxData: { isDefault: false, frameId: 'root' },
        },
      });
      const root = rootOnly();
      f.setTree(root);
      await f.emit('Page.frameNavigated', { frame: root.frame });
      await f.emit('Runtime.executionContextCreated', {
        context: {
          id: 5,
          uniqueId: 'root-context',
          origin: 'https://ordinary.test',
          name: '',
          auxData: { isDefault: true, frameId: 'root' },
        },
      });
      assert.ok(
        f.hit('Runtime.executionContextCreated', (p) => p.context?.uniqueId === 'root-context')
      );
      await f.emit('Runtime.executionContextDestroyed', {
        executionContextId: 5,
        executionContextUniqueId: 'old-extension',
      });
      assert.equal(
        f.hit(
          'Runtime.executionContextDestroyed',
          (p) => p.executionContextUniqueId === 'old-extension'
        ),
        false
      );
      const input = { expression: '6 * 7', contextId: 5, returnByValue: true };
      assert.equal((await f.command('Runtime.evaluate', input)).result?.result?.value, 42);
      const hidden = await f.command('Runtime.evaluate', {
        expression: '1',
        uniqueContextId: 'old-extension',
      });
      assert.match(hidden.error ?? '', /extension/);
      assert.match((await f.command('Profiler.enable')).error ?? '', /extension/);
    });

  test(`${transport}: failed-read dialogs and requests disclose only metadata, including after recovery`, async (t) => {
    const f = await open(transport, rootOnly(), () => {
      throw new Error('origin unavailable');
    });
    t.after(f.close);
    const tree = rootOnly();
    tree.frame = {
      ...tree.frame,
      url: 'about:srcdoc',
      securityOrigin: '',
      loaderId: 'sealed-blank',
    };
    f.setTree(tree);
    await f.emit('Page.frameNavigated', { frame: tree.frame });
    const frameId = tree.frame.id;
    const requestId = 'sealed-q';
    const url = SIBLING + '/private';
    for (const [method, params] of [
      [
        'Page.javascriptDialogOpening',
        { frameId, type: 'prompt', url, message: 'private', defaultPrompt: 'private' },
      ],
      [
        'Network.requestWillBeSent',
        {
          frameId,
          requestId,
          loaderId: tree.frame.loaderId,
          request: { url, method: 'POST', postData: 'private', headers: { private: 'private' } },
        },
      ],
      [
        'Network.responseReceived',
        {
          frameId,
          requestId,
          response: {
            url,
            headers: { private: 'private' },
            securityDetails: { subjectName: 'private' },
          },
        },
      ],
      [
        'Network.responseReceivedExtraInfo',
        {
          requestId,
          statusCode: 200,
          headersText: 'private',
          blockedCookies: [{ cookieLine: 'private' }],
        },
      ],
      ['Network.loadingFinished', { requestId, timestamp: 1 }],
    ]) {
      await f.emit(method, params);
      assert.ok(
        f.hit(
          method,
          (p) =>
            (p.requestId === requestId || p.frameId === frameId) &&
            !JSON.stringify(p).includes('private')
        ),
        method
      );
    }
    assert.deepEqual(
      (await f.command('Page.handleJavaScriptDialog', { accept: false })).result,
      {}
    );
    for (const recovered of [false, true]) {
      if (recovered) {
        const next = rootOnly();
        f.setTree(next);
        await f.emit('Page.frameNavigated', { frame: next.frame });
      }
      for (const method of [
        'Network.getResponseBody',
        'Network.getRequestPostData',
        'Network.streamResourceContent',
        'Audits.getEncodedResponse',
      ]) {
        const before = f.forwarded.length;
        assert.match(
          (await f.command(method, { requestId })).error ?? '',
          /slicc: refused:/,
          method
        );
        assert.ok(!f.forwarded.slice(before).includes(method));
      }
    }
  });

  test(`${transport}: a failed origin read or held sign-in does not gain Fetch setup`, async (t) => {
    let live = ORDINARY;
    const f = await open(
      transport,
      rootOnly(),
      () => {
        throw new Error('origin unavailable');
      },
      () => live
    );
    t.after(f.close);
    live = 'about:blank';
    const tree = rootOnly();
    tree.frame = { ...tree.frame, url: live, securityOrigin: '', loaderId: 'blank-L1' };
    f.setTree(tree);
    await f.emit('Page.frameNavigated', { frame: tree.frame });
    assert.match(
      String((await f.command('Fetch.enable', recoverySubscription)).error),
      /slicc: refused:/
    );
    live = VAULT + '?client_id=fixture';
    await errorCommit(f, live, 'held-L2');
    assert.match(
      String((await f.command('Fetch.enable', recoverySubscription)).error),
      /slicc: refused:/
    );
  });
}

async function showMid(fixture) {
  await fixture.emit('Page.frameNavigated', { frame: frame('mid', VAULT, 'root') });
  assert.equal(
    fixture.hit('Page.frameNavigated', (params) => params.frame?.id === 'mid'),
    false
  );
  await fixture.emit('Page.frameAttached', { frameId: 'mid', parentFrameId: 'root' });
  assert.equal(
    fixture.hit('Page.frameAttached', (params) => params.frameId === 'mid'),
    false
  );
}

for (const transport of ['seven', 'six-bridge']) {
  test(`${transport}: inventory protects a vault document, not its ordinary descendant`, async (t) => {
    if (transport === 'six-bridge') {
      await assert.rejects(() => open(transport, nested()), /slicc: refused:/);
      return;
    }
    const f = await open(transport, nested());
    t.after(f.close);
    for (const method of ['Page.getFrameTree', 'Page.getResourceTree']) {
      const reply = await f.command(method);
      const mid = reply.result.frameTree.childFrames[0];
      assert.deepEqual(mid.frame, { url: new URL(VAULT).origin });
      assert.deepEqual(Object.keys(mid).sort(), ['childFrames', 'frame']);
      assert.deepEqual(
        mid.childFrames.map((n) => n.frame.id),
        ['grand']
      );
      assert.ok(!JSON.stringify(reply.result).includes(VAULT));
    }
  });

  for (const [label, url, origin, hidden] of [
    ['ordinary web', GRAND, 'https://ordinary.test', false],
    ['inherited srcdoc', SRCDOC, new URL(VAULT).origin, true],
    ['inherited blank', 'about:blank', new URL(VAULT).origin, true],
    ['opaque blank', 'about:blank', 'null', false],
    ['sandboxed srcdoc', SRCDOC, 'null', false],
    ['opaque data', 'data:text/plain,fixture', 'null', false],
    ['ordinary error', 'chrome-error://chromewebdata/', '://', false],
    ['failed protected destination', 'chrome-error://chromewebdata/', '://', true],
  ]) {
    test(`${transport}: ${label} in a vault frame follows its own security origin`, async (t) => {
      const f = await open(transport, rootOnly());
      t.after(f.close);
      await showMid(f);
      await f.emit('Page.frameAttached', { frameId: 'inner', parentFrameId: 'mid' });
      assert.equal(
        f.hit('Page.frameAttached', (p) => p.frameId === 'inner'),
        false
      );
      const tree = nested();
      const child = node('inner', url, 'mid');
      child.frame.securityOrigin = origin;
      if (label === 'failed protected destination') child.frame.unreachableUrl = VAULT;
      child.frame.name = 'iframe label';
      tree.childFrames[0].childFrames = [child];
      f.setTree(tree);
      await f.emit('Page.frameNavigated', { frame: child.frame });
      await f.emit('Runtime.executionContextCreated', context(7, 'inner', origin));
      await f.emit('Network.requestWillBeSent', sent('subresource', 'inner', SIBLING, 'Script'));
      await f.emit('Network.responseReceived', received('subresource', 'inner', SIBLING, 'Script'));
      await f.emit('Network.responseReceivedExtraInfo', extra('subresource'));
      assert.equal(
        f.hit('Page.frameNavigated', (p) => p.frame?.id === 'inner'),
        !hidden
      );
      assert.equal(
        f.hit('Runtime.executionContextCreated', (p) => p.context?.id === 7),
        !hidden
      );
      for (const method of [
        'Network.requestWillBeSent',
        'Network.responseReceived',
        'Network.responseReceivedExtraInfo',
      ])
        assert.equal(
          f.hit(method, (p) => p.requestId === 'subresource'),
          !hidden,
          method
        );
      const scoped = await f.command('Page.createIsolatedWorld', { frameId: 'inner' });
      assert.equal(scoped.error !== undefined, hidden);
      const realm = await f.command('Runtime.evaluate', {
        contextId: 7,
        expression: '6 * 7',
        returnByValue: true,
      });
      assert.equal(realm.error !== undefined, hidden, JSON.stringify(realm));
      if (!hidden) {
        assert.equal(realm.result.result.value, 42);
        await f.emit('Page.frameAttached', { frameId: 'inner', parentFrameId: 'mid' });
        assert.equal(
          f.hit('Page.frameAttached', (p) => p.frameId === 'inner' && !('parentFrameId' in p)),
          true
        );
      }
      for (const method of ['Page.getFrameTree', 'Page.getResourceTree']) {
        const reply = await f.command(method);
        if (label === 'failed protected destination') {
          assert.match(String(reply.error), /slicc: refused:/);
          continue;
        }
        assert.equal(reply.error, undefined, method);
        const mid = reply.result.frameTree.childFrames[0];
        if (hidden) assert.equal(mid, undefined);
        else {
          assert.deepEqual(mid.frame, { url: new URL(VAULT).origin });
          assert.ok(!JSON.stringify(reply.result).includes('"mid"'));
          assert.equal(
            f.hit('Page.frameNavigated', (p) => p.frame?.id === 'inner' && 'parentId' in p.frame),
            false
          );
          assert.deepEqual(Object.keys(mid).sort(), ['childFrames', 'frame']);
          assert.deepEqual(
            mid.childFrames.map((n) => n.frame.name),
            ['iframe label']
          );
        }
      }
    });
  }

  for (const reported of ['', '://']) {
    test(
      transport +
        ': a committed inheriting document uses the same fallback as a later tree read (' +
        reported +
        ')',
      async (t) => {
        let origin = 'https://ordinary.test';
        const f = await open(transport, rootOnly(), () => origin);
        t.after(f.close);
        const child = node('live', 'about:srcdoc', 'root');
        child.frame.securityOrigin = reported;
        const tree = rootOnly();
        tree.childFrames = [child];
        f.setTree(tree);
        await f.emit('Page.frameNavigated', { frame: child.frame });
        assert.equal(
          f.hit(
            'Page.frameNavigated',
            (p) => p.frame?.id === 'live' && p.frame.securityOrigin === origin
          ),
          true
        );
        origin = undefined;
        child.frame.securityOrigin = '';
        child.frame.loaderId = 'unreadable';
        f.setTree(tree);
        await f.emit('Page.frameNavigated', { frame: child.frame });
        assert.ok((await f.command('Page.createIsolatedWorld', { frameId: 'live' })).error);
        origin = 'https://ordinary.test';
        const seen = await f.command('Page.getFrameTree');
        assert.equal(seen.result.frameTree.childFrames[0].frame.securityOrigin, origin);
        assert.ok((await f.command('Page.createIsolatedWorld', { frameId: 'live' })).result);
        origin = new URL(VAULT).origin;
        child.frame.securityOrigin = '://';
        child.frame.loaderId = 'verified-vault';
        f.setTree(tree);
        await f.emit('Page.frameNavigated', { frame: child.frame });
        assert.ok((await f.command('Page.createIsolatedWorld', { frameId: 'live' })).error);
      }
    );
  }

  test(
    transport +
      ': an ordinary response with a sensitive callback header is paused but its body remains refused',
    async (t) => {
      const f = await open(transport, rootOnly());
      t.after(f.close);
      const req = 'ordinary-owner',
        pauseId = 'sensitive-response';
      await f.command('Fetch.enable', {
        patterns: [{ urlPattern: '*', requestStage: 'Response' }],
      });
      await f.emit('Network.requestWillBeSent', sent(req, 'root', SIBLING, 'Script'));
      const response = received(req, 'root', SIBLING, 'Script');
      response.response.headers.location = VAULT;
      await f.emit('Network.responseReceived', response);
      await f.emit('Fetch.requestPaused', {
        ...paused(pauseId, 'root', SIBLING),
        networkId: req,
        responseStatusCode: 302,
        responseHeaders: [{ name: 'Location', value: VAULT }],
      });
      assert.equal(
        f.hit('Fetch.requestPaused', (p) => p.requestId === pauseId),
        true
      );
      assert.ok((await f.command('Fetch.getResponseBody', { requestId: pauseId })).error);
      assert.ok((await f.command('Network.getResponseBody', { requestId: req })).error);
    }
  );

  test(
    transport +
      ': a socket payload requires an observed ordinary request even when the endpoint is ordinary',
    async (t) => {
      const f = await open(transport, rootOnly());
      t.after(f.close);
      const packet = { opcode: 1, mask: false, payloadData: 'ordinary message' };
      for (const method of ['Network.webSocketFrameReceived', 'Network.webSocketFrameSent']) {
        await f.emit(method, { requestId: 'pre-existing', response: packet });
        assert.equal(
          f.hit(method, (p) => p.requestId === 'pre-existing'),
          false
        );
      }
      await f.emit('Network.webSocketCreated', {
        requestId: 'observed',
        url: 'wss://ordinary.test/echo',
        initiator: { type: 'script', url: GRAND },
      });
      for (const method of ['Network.webSocketFrameReceived', 'Network.webSocketFrameSent']) {
        await f.emit(method, { requestId: 'observed', response: packet });
        assert.equal(
          f.hit(
            method,
            (p) => p.requestId === 'observed' && p.response.payloadData === packet.payloadData
          ),
          true
        );
      }
    }
  );

  test(
    transport + ': a new context binds to the new loader while the inheriting frame origin is read',
    async (t) => {
      let enter, finish;
      const entered = new Promise((r) => {
        enter = r;
      });
      const answer = new Promise((r) => {
        finish = r;
      });
      const f = await open(transport, rootOnly(), () => {
        enter();
        return answer;
      });
      t.after(f.close);
      const tree = rootOnly();
      tree.frame = {
        ...tree.frame,
        url: 'about:blank',
        securityOrigin: '://',
        loaderId: 'fresh-blank',
      };
      f.setTree(tree);
      const committing = f.emit('Page.frameNavigated', { frame: tree.frame });
      await entered;
      await f.emit('Runtime.executionContextCreated', context(12, 'root', 'https://ordinary.test'));
      finish('https://ordinary.test');
      await committing;
      const result = await f.command('Runtime.evaluate', {
        contextId: 12,
        expression: '6 * 7',
        returnByValue: true,
      });
      assert.equal(result.result?.result?.value, 42, JSON.stringify(result));
    }
  );

  test(
    transport + ': Fetch-only pauses match on an ordinary page without a prior Network observation',
    async (t) => {
      const f = await open(transport, rootOnly());
      t.after(f.close);
      await f.command('Fetch.enable', {
        patterns: [{ urlPattern: '*', requestStage: 'Response' }],
      });
      for (const [i, frameId] of ['root', 'unseen', undefined].entries()) {
        const p = { ...paused('fetch-only-' + i, frameId, SIBLING), responseStatusCode: 200 };
        if (!frameId) delete p.frameId;
        await f.emit('Fetch.requestPaused', p);
        assert.equal(
          f.hit('Fetch.requestPaused', (q) => q.requestId === p.requestId),
          true
        );
      }
    }
  );

  for (const owner of ['prior protected document', 'unseen', 'absent']) {
    test(
      transport +
        ': ' +
        owner +
        ' does not authorize a subresource response, ExtraInfo, pause or body',
      async (t) => {
        const f = await open(transport, rootOnly());
        t.after(f.close);
        await showMid(f);
        const id = 'ownership',
          frameId = owner === 'absent' ? undefined : 'inner';
        if (owner === 'prior protected document') {
          await f.emit('Page.frameAttached', { frameId, parentFrameId: 'mid' });
          await f.emit('Network.requestWillBeSent', sent(id, frameId, SIBLING, 'Script'));
          await f.emit('Page.frameNavigated', { frame: frame(frameId, GRAND, 'mid') });
        }
        await f.command('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
        const response = received(id, frameId, SIBLING, 'Script');
        const pause = {
          ...paused('pause', frameId, SIBLING),
          networkId: owner === 'prior protected document' ? id : 'independent-pause',
        };
        if (!frameId) {
          delete response.frameId;
          delete pause.frameId;
        }
        await f.emit('Fetch.requestPaused', pause);
        await f.emit('Network.responseReceivedExtraInfo', extra(id));
        await f.emit('Network.responseReceived', response);
        assert.equal(
          f.hit('Fetch.requestPaused', (p) => p.requestId === 'pause'),
          false
        );
        for (const method of ['Network.responseReceived', 'Network.responseReceivedExtraInfo'])
          assert.equal(
            f.hit(method, (p) => p.requestId === id),
            false,
            method
          );
        assert.ok((await f.command('Network.getResponseBody', { requestId: id })).error);
        assert.ok((await f.command('Fetch.getResponseBody', { requestId: 'pause' })).error);
      }
    );
  }

  test(`${transport}: an observed child does not wait for parent classification`, async (t) => {
    const f = await open(transport, rootOnly());
    t.after(f.close);
    await showMid(f);
    await f.emit('Page.frameStartedNavigating', { frameId: 'later', url: VAULT });
    await f.emit('Page.frameNavigated', { frame: frame('grand', GRAND, 'later') });
    await f.emit('Runtime.executionContextCreated', context(8, 'grand', 'https://ordinary.test'));
    await f.emit('Network.responseReceived', received('now', 'grand', SIBLING, 'Script'));
    assert.equal(
      f.hit('Page.frameNavigated', (p) => p.frame?.id === 'grand'),
      true
    );
    assert.equal(
      f.hit('Runtime.executionContextCreated', (p) => p.context?.id === 8),
      true
    );
    assert.equal(
      f.hit('Network.responseReceived', (p) => p.requestId === 'now'),
      true
    );
    await f.emit('Page.frameNavigated', { frame: frame('later', VAULT, 'root') });
    assert.equal(
      f.hit('Page.frameNavigated', (p) => p.frame?.id === 'later'),
      false
    );
  });

  test(`${transport}: an ordinary parent and its local child stay visible`, async (t) => {
    const fixture = await open(transport, rootOnly());
    t.after(fixture.close);
    await fixture.emit('Network.requestWillBeSent', sent('early', 'early', SIBLING, 'Script'));
    await fixture.emit('Network.responseReceived', received('early', 'early', SIBLING, 'Script'));
    assert.equal(
      fixture.hit('Network.responseReceived', (params) => params.requestId === 'early'),
      true
    );
    await fixture.emit('Page.frameAttached', { frameId: 'child', parentFrameId: 'root' });
    await fixture.emit('Page.frameNavigated', { frame: frame('child', CHILD, 'root') });
    await fixture.emit('Page.frameAttached', { frameId: 'grand', parentFrameId: 'child' });
    await fixture.emit('Page.frameNavigated', { frame: frame('grand', GRAND, 'child') });
    await fixture.emit('Network.requestWillBeSent', sent('grand-doc', 'grand', GRAND, 'Document'));
    await fixture.emit(
      'Network.responseReceived',
      received('grand-doc', 'grand', GRAND, 'Document')
    );
    await fixture.emit('Network.responseReceivedExtraInfo', extra('grand-doc'));
    await fixture.emit(
      'Runtime.executionContextCreated',
      context(3, 'grand', 'https://ordinary.test')
    );
    fixture.setTree(ordinaryNest());
    assert.equal(
      fixture.hit('Page.frameAttached', (params) => params.frameId === 'child'),
      true
    );
    assert.equal(
      fixture.hit(
        'Page.frameNavigated',
        (params) =>
          params.frame?.id === 'grand' &&
          params.frame?.url === GRAND &&
          params.frame?.securityOrigin === 'https://ordinary.test' &&
          params.frame?.parentId === 'child'
      ),
      true
    );
    assert.equal(
      fixture.hit('Network.responseReceived', (params) => params.requestId === 'grand-doc'),
      true
    );
    assert.equal(
      fixture.hit(
        'Network.responseReceivedExtraInfo',
        (params) => params.requestId === 'grand-doc'
      ),
      true
    );
    assert.equal(
      fixture.hit(
        'Runtime.executionContextCreated',
        (params) => params.context?.auxData?.frameId === 'grand'
      ),
      true
    );
    for (const method of ['Page.getFrameTree', 'Page.getResourceTree']) {
      const reply = await fixture.command(method);
      assert.equal(reply.error, undefined, method);
      const listed = names(reply.result?.frameTree);
      assert.equal(listed.includes('grand'), true, method);
      assert.equal(listed.includes(GRAND), true, method);
    }
  });

  test(`${transport}: an ordinary child document still reaches the client`, async (t) => {
    const fixture = await open(transport, rootOnly());
    t.after(fixture.close);
    await fixture.emit('Page.frameAttached', { frameId: 'child', parentFrameId: 'root' });
    await fixture.emit('Network.requestWillBeSent', sent('child-doc', 'child', CHILD, 'Document'));
    fixture.prepareChild('child');
    await fixture.emit(
      'Network.responseReceived',
      received('child-doc', 'child', CHILD, 'Document')
    );
    await fixture.emit('Network.responseReceivedExtraInfo', extra('child-doc'));
    if (transport === 'seven') {
      assert.equal(
        fixture.hit('Network.responseReceived', (params) => params.requestId === 'child-doc'),
        false
      );
    }
    await fixture.emit('Page.frameNavigated', { frame: frame('child', CHILD, 'root') });
    assert.equal(
      fixture.hit('Network.responseReceived', (params) => params.requestId === 'child-doc'),
      true
    );
    assert.equal(
      fixture.hit(
        'Network.responseReceivedExtraInfo',
        (params) => params.requestId === 'child-doc'
      ),
      true
    );
    assert.equal(
      fixture.hit(
        'Page.frameNavigated',
        (params) => params.frame?.id === 'child' && params.frame?.parentId === 'root'
      ),
      true
    );
  });
}

test('six-bridge: an isolated extension world stays hidden and the tab stays open', async (t) => {
  const fixture = await open('six-bridge', rootOnly());
  t.after(fixture.close);
  await fixture.emit('Runtime.executionContextCreated', {
    context: {
      id: 21,
      origin: 'chrome-extension://abcdefghijklmnop',
      name: 'ext',
      auxData: { isDefault: false, frameId: 'root' },
    },
  });
  assert.equal(
    fixture.hit('Runtime.executionContextCreated', (params) => params.context?.id === 21),
    false
  );
  const enabled = await fixture.command('Page.enable');
  assert.equal(enabled.error, undefined);
});

for (const transport of ['seven', 'six-bridge']) {
  test(`${transport}: an ordinary child's attach still reaches the client`, async (t) => {
    const fixture = await open(transport, rootOnly());
    t.after(fixture.close);
    await fixture.emit('Page.frameAttached', { frameId: 'child', parentFrameId: 'root' });
    await fixture.emit('Page.frameNavigated', { frame: frame('child', CHILD, 'root') });
    assert.equal(
      fixture.hit('Page.frameAttached', (params) => params.frameId === 'child'),
      true
    );
    assert.equal(
      fixture.hit('Page.frameNavigated', (params) => params.frame?.id === 'child'),
      true
    );
  });

  test(`${transport}: a never-committing ordinary iframe's attach is delivered`, async (t) => {
    const fixture = await open(transport, rootOnly());
    t.after(fixture.close);
    await fixture.emit('Page.frameAttached', { frameId: 'hung', parentFrameId: 'root' });
    assert.equal(
      fixture.hit('Page.frameAttached', (params) => params.frameId === 'hung'),
      true
    );
  });

  test(`${transport}: a slow-commit ordinary iframe stays consistent`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    const fixture = await open(transport, rootOnly());
    t.after(fixture.close);
    await fixture.emit('Page.frameAttached', { frameId: 'slow', parentFrameId: 'root' });
    assert.equal(
      fixture.hit('Page.frameAttached', (params) => params.frameId === 'slow'),
      true
    );
    t.mock.timers.tick(10_001);
    await fixture.emit('Page.frameNavigated', { frame: frame('slow', CHILD, 'root') });
    assert.equal(
      fixture.hit('Page.frameAttached', (params) => params.frameId === 'slow'),
      true
    );
    assert.equal(
      fixture.hit('Page.frameNavigated', (params) => params.frame?.id === 'slow'),
      true
    );
  });

  test(`${transport}: a hidden context's console, exception and script stay hidden`, async (t) => {
    const fixture = await open(transport, rootOnly());
    t.after(fixture.close);
    await showMid(fixture);
    await fixture.emit('Page.frameAttached', { frameId: 'grand', parentFrameId: 'mid' });
    await fixture.emit('Page.frameNavigated', {
      frame: { ...frame('grand', SRCDOC, 'mid'), securityOrigin: new URL(VAULT).origin },
    });
    await fixture.emit(
      'Runtime.executionContextCreated',
      context(3, 'grand', new URL(VAULT).origin)
    );
    assert.equal(
      fixture.hit(
        'Runtime.executionContextCreated',
        (params) => params.context?.auxData?.frameId === 'grand'
      ),
      false
    );
    await fixture.emit('Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ type: 'string', value: 'secret' }],
      executionContextId: 3,
    });
    await fixture.emit('Runtime.exceptionThrown', {
      exceptionDetails: {
        text: 'boom',
        executionContextId: 3,
        url: `${GRAND}/x.js`,
      },
    });
    await fixture.emit('Debugger.scriptParsed', {
      scriptId: '1',
      url: `${GRAND}/x.js`,
      executionContextId: 3,
    });
    assert.equal(
      fixture.hit('Runtime.consoleAPICalled', (params) => params.executionContextId === 3),
      false
    );
    assert.equal(
      fixture.hit(
        'Runtime.exceptionThrown',
        (params) => params.exceptionDetails?.executionContextId === 3
      ),
      false
    );
    assert.equal(
      fixture.hit('Debugger.scriptParsed', (params) => params.executionContextId === 3),
      false
    );
    const evaluated = await fixture.command('Runtime.evaluate', {
      expression: '1',
      contextId: 3,
      returnByValue: true,
    });
    assert.equal(evaluated.error !== undefined, true);
  });

  test(`${transport}: an unattributed subresource response does not acquire an ordinary initiator retroactively`, async (t) => {
    const f = await open(transport, rootOnly());
    t.after(f.close);
    await showMid(f);
    await f.emit('Network.responseReceived', received('unattributed', 'unseen', SIBLING, 'Script'));
    await f.emit('Network.responseReceivedExtraInfo', extra('unattributed'));
    await f.emit('Page.frameNavigated', { frame: frame('unseen', GRAND, 'mid') });
    assert.equal(
      f.hit('Network.responseReceived', (p) => p.requestId === 'unattributed'),
      false
    );
    assert.equal(
      f.hit('Network.responseReceivedExtraInfo', (p) => p.requestId === 'unattributed'),
      false
    );
  });

  test(`${transport}: DOM, AX, Fetch and evaluate into a hidden grandchild are refused`, async (t) => {
    const fixture = await open(transport, rootOnly());
    t.after(fixture.close);
    await showMid(fixture);
    await fixture.emit('Page.frameAttached', { frameId: 'grand', parentFrameId: 'mid' });
    await fixture.emit('Page.frameNavigated', {
      frame: { ...frame('grand', SRCDOC, 'mid'), securityOrigin: new URL(VAULT).origin },
    });
    await fixture.emit(
      'Runtime.executionContextCreated',
      context(3, 'grand', new URL(VAULT).origin)
    );
    fixture.setTree(nested());
    const doc = await fixture.command('DOM.getDocument', { frameId: 'grand', depth: -1 });
    assert.equal(doc.error !== undefined, true);
    const ax = await fixture.command('Accessibility.getFullAXTree', { frameId: 'grand' });
    assert.equal(ax.error !== undefined, true);
    const evaluated = await fixture.command('Runtime.evaluate', {
      expression: '1',
      contextId: 3,
      returnByValue: true,
    });
    assert.equal(evaluated.error !== undefined, true);
    await fixture.command('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    fixture.continued.length = 0;
    await fixture.emit('Fetch.requestPaused', paused('grand-fetch', 'grand', SIBLING));
    assert.equal(
      fixture.hit('Fetch.requestPaused', (params) => params.requestId === 'grand-fetch'),
      false
    );
    assert.equal(
      fixture.continued.some((item) => item.requestId === 'grand-fetch'),
      true
    );
  });
}

test('six-bridge: an ordinary iframe present at attach stays live after an opaque child', async (t) => {
  const fixture = await open('six-bridge', ordinaryNest());
  t.after(fixture.close);
  await fixture.command('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  fixture.continued.length = 0;
  await fixture.emit('Fetch.requestPaused', paused('child-fetch', 'child', CHILD));
  assert.equal(
    fixture.hit('Fetch.requestPaused', (params) => params.requestId === 'child-fetch'),
    true
  );
  await fixture.emit('Runtime.executionContextCreated', context(9, 'blank', 'null'));
  fixture.continued.length = 0;
  await fixture.emit('Fetch.requestPaused', paused('child-fetch-2', 'child', `${CHILD}/2`));
  assert.equal(
    fixture.hit('Fetch.requestPaused', (params) => params.requestId === 'child-fetch-2'),
    true
  );
  assert.equal(
    fixture.continued.some((item) => item.requestId === 'child-fetch-2'),
    false
  );
  await fixture.emit('Network.responseReceived', received('child-net', 'child', CHILD, 'Script'));
  assert.equal(
    fixture.hit('Network.responseReceived', (params) => params.requestId === 'child-net'),
    true
  );
});
