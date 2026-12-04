import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { listen } from '../../extension/cdp.js';

const SESSIONLESS = 'No tab attached for sessionId: (none). Attach to a target first.';
const BROWSER_WIDE = "slicc: refused: browser-wide permissions would reach seven's origin";
const KEPT = new Map([
  ['Tracing.start', "slicc: refused: Tracing.start records every target, seven's included"],
  [
    'Browser.resetPermissions',
    "slicc: refused: Browser.resetPermissions would reset seven's permissions",
  ],
  [
    'Target.exposeDevToolsProtocol',
    'slicc: refused: Target.exposeDevToolsProtocol would give a page the whole browser',
  ],
  [
    'Target.sendMessageToTarget',
    'slicc: refused: Target.sendMessageToTarget is refused: attach with flatten: true instead',
  ],
  [
    'Target.attachToBrowserTarget',
    'slicc: refused: Target.attachToBrowserTarget would give a page the whole browser',
  ],
  [
    'Target.autoAttachRelated',
    'slicc: refused: Target.autoAttachRelated is not supported: attach to each target',
  ],
]);
const DISCOVERY = 'slicc: refused: the extension bridge does not report target discovery events';
const NATIVE = 'NATIVE-CHILD';
const UNMAPPED = `No tab attached for sessionId: ${NATIVE}. Attach to a target first.`;
const ordinary = [
  ['Network.setCacheDisabled', { cacheDisabled: true }],
  ['Runtime.evaluate', { expression: '1' }],
  ['Page.navigate', { url: 'https://ordinary.test/next' }],
];
const nativeChild = {
  sessionId: NATIVE,
  targetInfo: {
    targetId: 'NATIVE-TARGET',
    type: 'iframe',
    url: 'https://ordinary.test/frame',
    title: 'frame',
    attached: true,
  },
  waitingForDebugger: true,
};

const shared = [
  ['Tracing.start', {}],
  [
    'Tracing.start',
    { transferMode: 'ReturnAsStream', traceConfig: { recordMode: 'recordAsMuchAsPossible' } },
  ],
  ['Tracing.end', {}],
  ['Tracing.getCategories', {}],
  ['Tracing.getTrackEventDescriptor', {}],
  ['Tracing.recordClockSyncMarker', { syncId: 'sync-1' }],
  ['Tracing.requestMemoryDump', { deterministic: true }],
  ['Tethering.bind', { port: 8123 }],
  ['Tethering.unbind', { port: 8123 }],
  ['Browser.grantPermissions', { permissions: ['geolocation'] }],
  ['Browser.grantPermissions', { permissions: ['geolocation'], origin: 'https://ordinary.test' }],
  [
    'Browser.grantPermissions',
    {
      permissions: ['clipboardReadWrite'],
      origin: 'https://ordinary.test',
      browserContextId: 'C1',
    },
  ],
  ['Browser.setPermission', { permission: { name: 'geolocation' }, setting: 'granted' }],
  [
    'Browser.setPermission',
    { permission: { name: 'geolocation' }, setting: 'granted', origin: 'https://ordinary.test' },
  ],
  [
    'Browser.setPermission',
    {
      permission: { name: 'clipboard-read' },
      setting: 'granted',
      origin: 'https://ordinary.test',
      embeddedOrigin: 'https://ordinary.test',
      browserContextId: 'C1',
    },
  ],
  ['Browser.resetPermissions', {}],
  ['Browser.resetPermissions', { browserContextId: 'C1' }],
  ['Browser.executeBrowserCommand', { commandId: 'openTabSearch' }],
  ['Browser.executeBrowserCommand', { commandId: 'closeTabSearch' }],
  ['Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: '/downloads' }],
  [
    'Browser.setDownloadBehavior',
    { behavior: 'allowAndName', downloadPath: '/downloads', eventsEnabled: true },
  ],
  ['Browser.setDownloadBehavior', { behavior: 'deny' }],
  ['Browser.setDownloadBehavior', { behavior: 'default', browserContextId: 'C1' }],
  ['Browser.cancelDownload', { guid: 'download-1' }],
  ['Browser.close', {}],
  ['Browser.crash', {}],
  ['Browser.crashGpuProcess', {}],
  ['Browser.getBrowserCommandLine', {}],
  ['Browser.addMockCamera', {}],
  ['Browser.getHistograms', {}],
  ['Browser.getHistogram', { name: 'Memory' }],
  ['Browser.setContentsSize', { windowId: 1, width: 800 }],
  ['Browser.setDockTile', {}],
  ['Browser.addPrivacySandboxEnrollmentOverride', { url: 'https://ordinary.test' }],
  ['Browser.getGlobalPrivacyControl', {}],
  ['Browser.setGlobalPrivacyControl', { enabled: true }],
  ['Target.setRemoteLocations', { locations: [{ host: 'localhost', port: 8123 }] }],
  ['Target.openDevTools', { targetId: '1' }],
  ['Target.getDevToolsTarget', { targetId: '1' }],
  ['Target.getBrowserContexts', {}],
  ['Target.createBrowserContext', {}],
  ['Target.disposeBrowserContext', { browserContextId: 'C1' }],
  ['Target.exposeDevToolsProtocol', { targetId: '1' }],
  ['Target.sendMessageToTarget', { targetId: '1', message: '{}' }],
  ['Target.attachToBrowserTarget', {}],
  ['Target.autoAttachRelated', { targetId: '1', waitForDebuggerOnStart: false }],
  ['Network.clearBrowserCache', {}],
  ['Page.setDownloadBehavior', { behavior: 'allow', downloadPath: '/downloads' }],
  ['Page.setDownloadBehavior', { behavior: 'deny' }],
  ['Storage.getTrustTokens', {}],
  ['Storage.getPrivateVerificationTokens', {}],
  ['Network.enableDeviceBoundSessions', { enable: true }],
  ['Network.deleteDeviceBoundSession', { key: { site: 'https://ordinary.test', id: 'session-1' } }],
  ['Emulation.getScreenInfos', {}],
  ['Emulation.addScreen', { left: 0, top: 0, width: 800, height: 600 }],
  ['Emulation.updateScreen', { screenId: '1', width: 640 }],
  ['Emulation.removeScreen', { screenId: '1' }],
  ['Emulation.setPrimaryScreen', { screenId: '1' }],
  ['ServiceWorker.stopAllWorkers', {}],
  ['BackgroundService.clearEvents', { service: 'backgroundFetch' }],
];

const denied = {
  seven: [
    ...shared,
    ['Browser.getWindowForTarget', {}],
    ['Browser.getWindowForTarget', { targetId: '1' }],
    ['Browser.getWindowBounds', { windowId: 1 }],
    ['Browser.setWindowBounds', { windowId: 1, bounds: { width: 800 } }],
  ],
  'six-bridge': [
    ...shared,
    ['Target.setDiscoverTargets', { discover: true }],
    ['Target.activateTarget', { targetId: '1' }],
  ],
};

function refusal(method, params) {
  if (KEPT.has(method)) return KEPT.get(method);
  if (
    (method === 'Browser.grantPermissions' || method === 'Browser.setPermission') &&
    typeof params.origin !== 'string'
  )
    return BROWSER_WIDE;
  return `slicc: refused: ${method} is not supported on a page session`;
}

function sessionless(transport, method, params) {
  if (transport === 'six-bridge')
    return method === 'Target.setDiscoverTargets' ? DISCOVERY : SESSIONLESS;
  if (KEPT.has(method)) return KEPT.get(method);
  if (
    (method === 'Browser.grantPermissions' || method === 'Browser.setPermission') &&
    typeof params.origin !== 'string'
  )
    return BROWSER_WIDE;
  return SESSIONLESS;
}

const tabs = new Map([
  [1, { id: 1, windowId: 1, url: 'https://ordinary.test/start', title: 'one', status: 'complete' }],
  [
    2,
    { id: 2, windowId: 1, url: 'https://ordinary.test/second', title: 'two', status: 'complete' },
  ],
]);

const event = () => {
  const fns = new Set();
  return {
    addListener: (f) => fns.add(f),
    removeListener: (f) => fns.delete(f),
    fire: (...args) => {
      for (const f of fns) f(...args);
    },
  };
};

const frames = async ({ tabId }) => [
  {
    frameId: 0,
    parentFrameId: -1,
    url: tabs.get(tabId)?.url ?? '',
    errorOccurred: false,
    documentId: `D${tabId}`,
    documentLifecycle: 'active',
  },
];

globalThis.chrome = {
  webNavigation: { getAllFrames: frames },
  storage: { session: { get: async () => ({}), set: async () => {} } },
  runtime: { id: 'fx' },
};

const bundled = await build({
  entryPoints: ['six/extension/bridge-sw.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  define: { __SLICC_EXT_DEV__: 'false' },
});
const six = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`
);

function answer(tabId, method) {
  const tab = tabs.get(tabId);
  if (method === 'Page.getFrameTree' || method === 'Page.getResourceTree') {
    return {
      frameTree: {
        frame: {
          id: `ROOT${tabId}`,
          loaderId: 'L1',
          url: tab.url,
          securityOrigin: new URL(tab.url).origin,
          mimeType: 'text/html',
        },
      },
    };
  }
  if (method === 'Page.getNavigationHistory') {
    return { currentIndex: 0, entries: [{ id: 1, url: tab.url, title: tab.title }] };
  }
  if (method === 'Target.getTargetInfo') {
    return {
      targetInfo: {
        targetId: String(tabId),
        type: 'page',
        url: tab.url,
        title: tab.title,
        attached: true,
      },
    };
  }
  return {};
}

async function quiet() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5));
}

async function seven() {
  const sent = [];
  const attached = [];
  const published = [];
  const api = {
    tabs: {
      get: async (tabId) => tabs.get(tabId),
      query: async () => [...tabs.values()],
      update: async (tabId) => tabs.get(tabId),
      onUpdated: event(),
      onCreated: event(),
      onRemoved: event(),
      onActivated: event(),
    },
    windows: { update: async () => ({}), onRemoved: event() },
    webNavigation: {
      getAllFrames: frames,
      getFrame: async ({ tabId }) => ({ errorOccurred: false, url: tabs.get(tabId)?.url }),
      onCreatedNavigationTarget: event(),
      onCommitted: event(),
    },
    debugger: {
      onEvent: event(),
      onDetach: event(),
      attach: async ({ tabId }) => {
        attached.push(tabId);
      },
      detach: async () => {},
      sendCommand: async ({ tabId, sessionId }, method, params) => {
        sent.push({ tabId, sessionId, method, params });
        return answer(tabId, method);
      },
    },
  };
  const conn = listen(
    {
      name: 'slicc-fetch',
      sender: { id: 'fx', url: 'https://seven.sliccy.ai/', origin: 'https://seven.sliccy.ai' },
      onDisconnect: event(),
      postMessage: (m) => published.push(m),
    },
    'fx',
    api
  );
  let id = 0;
  const send = async (method, params, session) => {
    const at = ++id;
    await conn.run({ id: at, method, params, ...(session ? { sessionId: session } : {}) });
    const reply = published.findLast((m) => m.id === at);
    return { error: reply?.error, result: reply?.result };
  };
  const page = await send('Target.attachToTarget', { targetId: '1', flatten: true });
  assert.equal(page.error, undefined);
  const nested = await send(
    'Target.attachToTarget',
    { targetId: '2', flatten: true },
    page.result.sessionId
  );
  assert.equal(nested.error, undefined);
  await quiet();
  return {
    sessions: { page: page.result.sessionId, nested: nested.result.sessionId },
    sent,
    attached,
    send,
    async announceChild() {
      api.debugger.onEvent.fire({ tabId: 1 }, 'Target.attachedToTarget', nativeChild);
      await quiet();
      assert.ok(
        sent.some((s) => s.sessionId === NATIVE && s.method === 'Runtime.runIfWaitingForDebugger'),
        'the backend resumed its own native child'
      );
    },
    close: () => conn.close(),
  };
}

async function sixBridge() {
  six.__clearTabShieldsForTest();
  six.__clearWelcomedLeaderPortsForTest();
  const sent = [];
  const attached = [];
  const updated = [];
  const published = [];
  const listeners = new Set();
  const closers = new Set();
  const handlers = new Set();
  const port = {
    name: 'slicc.cdp-bridge',
    sender: {
      origin: 'https://www.sliccy.ai',
      url: 'https://www.sliccy.ai/?slicc=leader',
      tab: { id: 99 },
      frameId: 0,
      documentId: 'doc',
    },
    onMessage: { addListener: (f) => listeners.add(f), removeListener: (f) => listeners.delete(f) },
    onDisconnect: { addListener: (f) => closers.add(f), removeListener: () => {} },
    postMessage: (m) => published.push(m),
    disconnect: () => {},
  };
  const deps = six.buildDefaultBridgeSwDeps({
    readStoredLeaderTabId: async () => 99,
    readLeaderKind: async () => 'six',
    isLeaderDocument: async () => true,
    tabHasProtectedFrame: async () => false,
    attachDebugger: async (tabId) => {
      attached.push(tabId);
      return true;
    },
    detachDebugger: async () => {},
    subscribeDebuggerEvents: (handler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    queryTabs: async () => [...tabs.values()],
    queryActiveTabId: async () => 1,
    getTab: async (tabId) => tabs.get(tabId),
    getWindow: async (windowId) => ({
      windowId,
      tabId: 1,
      left: 0,
      top: 0,
      width: 800,
      height: 600,
      state: 'normal',
    }),
    updateWindow: async (windowId, props) => {
      updated.push({ windowId, props });
      return { windowId, tabId: 1, left: 0, top: 0, width: 800, height: 600, state: 'normal' };
    },
    sendDebuggerCommand: async (tabId, method, params) => {
      sent.push({ tabId, method, params });
      return answer(tabId, method);
    },
  });
  await six.handleBridgePortConnect(port, deps);
  const raw = async (message) => {
    for (const f of listeners) f(message);
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 2));
      const reply = published.find((m) => m.kind === 'cdp.response' && m.id === message.id);
      if (reply) return reply;
    }
    return { timeout: true };
  };
  await raw({ bridge: 1, channelId: 'c', kind: 'handshake.hello' });
  await new Promise((r) => setTimeout(r, 10));
  let id = 0;
  const send = async (method, params, session) => {
    const reply = await raw({
      bridge: 1,
      channelId: 'c',
      kind: 'cdp.request',
      id: ++id,
      method,
      params,
      ...(session ? { sessionId: session } : {}),
    });
    assert.notEqual(reply.timeout, true, `${method} answered`);
    return { error: reply.error, result: reply.result };
  };
  const page = await send('Target.attachToTarget', { targetId: '1', flatten: true });
  assert.equal(page.error, undefined);
  const nested = await send(
    'Target.attachToTarget',
    { targetId: '2', flatten: true },
    page.result.sessionId
  );
  assert.equal(nested.error, undefined);
  await quiet();
  return {
    sessions: { page: page.result.sessionId, nested: nested.result.sessionId },
    sent,
    attached,
    updated,
    send,
    async announceChild() {
      assert.ok(handlers.size > 0, 'the bridge listens to backend events');
      for (const handler of handlers) handler(1, 'Target.attachedToTarget', nativeChild);
      await quiet();
    },
    close() {
      for (const f of closers) f();
      six.__clearTabShieldsForTest();
    },
  };
}

const transports = [
  ['seven', seven],
  ['six-bridge', sixBridge],
];

for (const [transport, open] of transports) {
  for (const [kind, label] of [
    ['page', 'a page session'],
    ['nested', 'a tab session attached through a page session'],
  ]) {
    test(`${transport}: ${label} refuses browser-level commands it does not answer, sending nothing to the debugger`, async () => {
      const live = await open();
      try {
        for (const [method, params] of denied[transport]) {
          const before = live.sent.length;
          const attachedBefore = live.attached.length;
          const reply = await live.send(method, params, live.sessions[kind]);
          const label = `${method} ${JSON.stringify(params)}`;
          assert.equal(reply.error, refusal(method, params), label);
          assert.equal(reply.result, undefined, label);
          assert.deepEqual(live.sent.slice(before), [], label);
          assert.deepEqual(live.attached.slice(attachedBefore), [], label);
        }
      } finally {
        live.close();
      }
    });

    test(`${transport}: ${label} still answers its own target and version commands and forwards an ordinary command`, async () => {
      const live = await open();
      try {
        const session = live.sessions[kind];
        const tabId = Number(session);
        let before = live.sent.length;
        const version = await live.send('Browser.getVersion', {}, session);
        assert.equal(version.error, undefined);
        assert.deepEqual(version.result.slicc, { route: 'extension' });
        assert.deepEqual(live.sent.slice(before), []);
        before = live.sent.length;
        const auto = await live.send(
          'Target.setAutoAttach',
          { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
          session
        );
        assert.equal(auto.error, undefined);
        assert.deepEqual(auto.result, {});
        assert.equal(
          live.sent.slice(before).some((s) => s.method === 'Target.setAutoAttach'),
          false
        );
        const info = await live.send('Target.getTargetInfo', {}, session);
        assert.equal(info.error, undefined);
        assert.equal(typeof info.result.targetInfo.url, 'string');
        const listed = await live.send('Target.getTargets', {}, session);
        assert.equal(listed.error, undefined);
        assert.ok(Array.isArray(listed.result.targetInfos));
        before = live.sent.length;
        const plain = await live.send('Network.setCacheDisabled', { cacheDisabled: true }, session);
        assert.equal(plain.error, undefined);
        assert.deepEqual(plain.result, {});
        assert.ok(
          live.sent
            .slice(before)
            .some(
              (s) =>
                s.tabId === tabId &&
                s.method === 'Network.setCacheDisabled' &&
                s.params?.cacheDisabled === true
            ),
          'the ordinary command reaches the debugger'
        );
        for (const [method, params] of [
          [
            'Emulation.setDeviceMetricsOverride',
            { width: 800, height: 600, deviceScaleFactor: 1, mobile: false },
          ],
          ['Emulation.setUserAgentOverride', { userAgent: 'ordinary' }],
          ['Emulation.clearDeviceMetricsOverride', {}],
        ]) {
          before = live.sent.length;
          const emulated = await live.send(method, params, session);
          assert.equal(emulated.error, undefined, method);
          assert.ok(
            live.sent
              .slice(before)
              .some(
                (s) =>
                  s.tabId === tabId &&
                  s.method === method &&
                  JSON.stringify(s.params) === JSON.stringify(params)
              ),
            `${method} reaches the debugger`
          );
        }
        if (transport === 'six-bridge') {
          before = live.sent.length;
          const window = await live.send('Browser.getWindowForTarget', { targetId: '1' }, session);
          assert.equal(window.error, undefined);
          assert.equal(window.result.windowId, 1);
          const bounds = await live.send('Browser.getWindowBounds', { windowId: 1 }, session);
          assert.equal(bounds.error, undefined);
          assert.equal(bounds.result.bounds.width, 800);
          const set = await live.send(
            'Browser.setWindowBounds',
            { windowId: 1, bounds: { width: 640 } },
            session
          );
          assert.equal(set.error, undefined);
          assert.deepEqual(live.updated.at(-1), { windowId: 1, props: { width: 640 } });
          assert.deepEqual(live.sent.slice(before), []);
        }
      } finally {
        live.close();
      }
    });
  }

  test(`${transport}: a native child session id the client never attached is not addressable and reaches nothing`, async () => {
    const live = await open();
    try {
      await live.announceChild();
      for (const [method, params] of [...denied[transport], ...ordinary]) {
        const before = live.sent.length;
        const attachedBefore = live.attached.length;
        const reply = await live.send(method, params, NATIVE);
        const label = `${method} ${JSON.stringify(params)}`;
        const policy = transport === 'seven' && denied.seven.some(([name]) => name === method);
        assert.equal(reply.error, policy ? refusal(method, params) : UNMAPPED, label);
        assert.equal(reply.result, undefined, label);
        assert.deepEqual(live.sent.slice(before), [], label);
        assert.deepEqual(live.attached.slice(attachedBefore), [], label);
      }
    } finally {
      live.close();
    }
  });

  test(`${transport}: without a session, the same commands stay refused and send nothing to the debugger`, async () => {
    const live = await open();
    try {
      for (const [method, params] of denied[transport]) {
        const before = live.sent.length;
        const attachedBefore = live.attached.length;
        const reply = await live.send(method, params);
        const label = `${method} ${JSON.stringify(params)}`;
        assert.equal(reply.error, sessionless(transport, method, params), label);
        assert.equal(reply.result, undefined, label);
        assert.deepEqual(live.sent.slice(before), [], label);
        assert.deepEqual(live.attached.slice(attachedBefore), [], label);
      }
    } finally {
      live.close();
    }
  });
}
