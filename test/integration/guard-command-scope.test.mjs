import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { listen } from '../../extension/cdp.js';
import { neverForward, admittedOnPageSessions as shipped } from '../../extension/command-scope.js';
import { admittedOnPageSessions, neverForwardOf } from '../../scripts/build-seven.mjs';

const catalog = JSON.parse(
  await readFile(
    new URL('../../node_modules/@ai-ecoverse/slicc-browsers/catalog.json', import.meta.url)
  )
);
const listed = catalog.commandScope.neverForward;
const ADMITTED = ['Emulation.getScreenInfos'];
const refused = listed.filter((entry) => !ADMITTED.includes(entry));

const MISSING = 'sliccNoSuchCommand';
const DOMAIN_METHODS = {
  Cast: [
    'enable',
    'disable',
    'setSinkToUse',
    'startDesktopMirroring',
    'startTabMirroring',
    'stopCasting',
  ],
  Extensions: [
    'loadUnpacked',
    'uninstall',
    'getExtensions',
    'getStorageItems',
    'setStorageItems',
    'removeStorageItems',
    'clearStorageItems',
    'triggerAction',
  ],
  Tethering: ['bind', 'unbind'],
  Tracing: [
    'start',
    'end',
    'getCategories',
    'getTrackEventDescriptor',
    'recordClockSyncMarker',
    'requestMemoryDump',
  ],
};

function expand(entry) {
  if (!entry.endsWith('.*')) return [entry];
  const domain = entry.slice(0, -2);
  const names = new Set(['enable', 'disable', ...(DOMAIN_METHODS[domain] ?? []), MISSING]);
  return [...names].map((name) => `${domain}.${name}`);
}

const methods = [...new Set(refused.flatMap(expand))];

const PARAMS = {
  'Extensions.loadUnpacked': { path: '/extension' },
  'Extensions.uninstall': { id: 'abcdefghijklmnopabcdefghijklmnop' },
  'Extensions.getStorageItems': { id: 'abcdefghijklmnopabcdefghijklmnop', storageArea: 'local' },
  'Cast.setSinkToUse': { sinkName: 'sink' },
  'Cast.startTabMirroring': { sinkName: 'sink' },
  'PWA.install': { manifestId: 'https://ordinary.test/app' },
  'PWA.launch': { manifestId: 'https://ordinary.test/app' },
  'Security.setOverrideCertificateErrors': { override: true },
  'Security.setIgnoreCertificateErrors': { ignore: true },
  'SystemInfo.getProcessInfo': {},
  'Memory.startSampling': { samplingInterval: 1024 },
  'Memory.setPressureNotificationsSuppressed': { suppressed: true },
  'Memory.simulatePressureNotification': { level: 'critical' },
};

const KEPT = new Map([
  ['Tracing.start', "slicc: refused: Tracing.start records every target, seven's included"],
  ['Extensions.loadUnpacked', "slicc: refused: Extensions.loadUnpacked can reach seven's origin"],
  [
    'Security.setIgnoreCertificateErrors',
    "slicc: refused: Security.setIgnoreCertificateErrors would weaken TLS for seven's tabs",
  ],
  [
    'Target.exposeDevToolsProtocol',
    'slicc: refused: Target.exposeDevToolsProtocol would give a page the whole browser',
  ],
  [
    'Target.sendMessageToTarget',
    'slicc: refused: Target.sendMessageToTarget is refused: attach with flatten: true instead',
  ],
]);

const PAGE_WIDE = new Set([
  'BackgroundService.clearEvents',
  'Emulation.addScreen',
  'Emulation.removeScreen',
  'Emulation.setPrimaryScreen',
  'Emulation.updateScreen',
  'Network.clearBrowserCache',
  'Network.deleteDeviceBoundSession',
  'Network.enableDeviceBoundSessions',
  'Page.setDownloadBehavior',
  'ServiceWorker.stopAllWorkers',
  'Storage.getPrivateVerificationTokens',
  'Storage.getTrustTokens',
]);

function onPage(method) {
  return (
    PAGE_WIDE.has(method) ||
    ['Browser.', 'Target.', 'Tethering.', 'Tracing.'].some((d) => method.startsWith(d))
  );
}

function expected(method, session) {
  if (KEPT.has(method)) return KEPT.get(method);
  if (session && onPage(method))
    return `slicc: refused: ${method} is not supported on a page session`;
  return `slicc: refused: ${method} is not supported on this connection`;
}

const neighbours = [
  ['Memory.getDOMCounters', {}],
  ['Memory.forciblyPurgeJavaScriptMemorySoon', {}],
  ['Security.enable', {}],
  ['Security.disable', {}],
  ['SystemInfo.getFeatureState', { featureState: 'ordinary' }],
  ['Network.setCacheDisabled', { cacheDisabled: true }],
  ['Network.enable', {}],
  ['Page.bringToFront', {}],
  [
    'Emulation.setDeviceMetricsOverride',
    { width: 800, height: 600, deviceScaleFactor: 1, mobile: false },
  ],
  ['Emulation.clearDeviceMetricsOverride', {}],
  ['Storage.getUsageAndQuota', { origin: 'https://ordinary.test' }],
  ['Accessibility.enable', {}],
];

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

const CHILDREN = ['iframe', 'worker', 'service_worker', 'shared_worker', 'other'].map((type) => ({
  sessionId: `NATIVE-${type}`,
  targetInfo: {
    targetId: `NATIVE-TARGET-${type}`,
    type,
    url: 'https://ordinary.test/child',
    title: type,
    attached: true,
  },
  waitingForDebugger: true,
}));

async function open() {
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
      getAllFrames: async ({ tabId }) => [
        {
          frameId: 0,
          parentFrameId: -1,
          url: tabs.get(tabId)?.url ?? '',
          errorOccurred: false,
          documentId: `D${tabId}`,
          documentLifecycle: 'active',
        },
      ],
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
  const send = async (method, params, session, extra = {}) => {
    const at = ++id;
    await conn.run({
      id: at,
      method,
      params,
      ...(session ? { sessionId: session } : {}),
      ...extra,
    });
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
  conn.handle({ privateFrames: { id: 1, tabId: 1 } });
  await conn.settled();
  const lease = published.find((m) => m.privateFrames?.id === 1)?.privateFrames?.result;
  assert.ok(Number.isSafeInteger(lease?.revision), 'a frames lease was issued');
  for (const child of CHILDREN)
    api.debugger.onEvent.fire({ tabId: 1 }, 'Target.attachedToTarget', child);
  await quiet();
  for (const child of CHILDREN) {
    assert.ok(
      sent.some(
        (s) => s.sessionId === child.sessionId && s.method === 'Runtime.runIfWaitingForDebugger'
      ),
      `the backend resumed its own ${child.targetInfo.type} child`
    );
  }
  return {
    sessions: { page: page.result.sessionId, nested: nested.result.sessionId },
    lease: { framesRevision: lease.revision, rootLoaderId: lease.rootLoaderId },
    sent,
    attached,
    send,
    close: () => conn.close(),
  };
}

function routes(live) {
  return [
    ['a page session', live.sessions.page, {}],
    ['a tab session attached through a page session', live.sessions.nested, {}],
    ...CHILDREN.map((child) => [
      `a native ${child.targetInfo.type} child session`,
      child.sessionId,
      {},
    ]),
    ['no session', undefined, {}],
    ['a page session carrying a frames lease', live.sessions.page, { framesLease: live.lease }],
    ['no session carrying a frames lease', undefined, { framesLease: live.lease }],
  ];
}

test('every catalog neverForward entry but the page-session exception is refused on every route and reaches nothing', async () => {
  assert.ok(listed.length > 0);
  const live = await open();
  const reached = [];
  try {
    for (const [label, session, extra] of routes(live)) {
      for (const method of methods) {
        const before = live.sent.length;
        const attachedBefore = live.attached.length;
        const reply = await live.send(method, PARAMS[method] ?? {}, session, extra);
        const out = live.sent.slice(before).filter((s) => s.method === method);
        if (out.length || reply.error === undefined)
          reached.push(`${label}: ${method} ${reply.error ?? 'ok'}`);
        assert.match(String(reply.error), /^slicc: refused: /, `${label}: ${method}`);
        assert.equal(reply.error, expected(method, session), `${label}: ${method}`);
        assert.equal(reply.result, undefined, `${label}: ${method}`);
        assert.deepEqual(live.sent.slice(before), [], `${label}: ${method}`);
        assert.deepEqual(live.attached.slice(attachedBefore), [], `${label}: ${method}`);
      }
    }
    await quiet();
    assert.deepEqual(
      live.sent.filter((s) => methods.includes(s.method)),
      []
    );
  } finally {
    live.close();
  }
  assert.deepEqual(reached, []);
});

test('ordinary neighbours of the listed commands behave as before on every route', async () => {
  for (const [method] of neighbours) assert.equal(methods.includes(method), false, method);
  const live = await open();
  try {
    for (const [label, session, extra] of routes(live)) {
      const tabId =
        session === live.sessions.page ? 1 : session === live.sessions.nested ? 2 : undefined;
      for (const [method, params] of neighbours) {
        const before = live.sent.length;
        const reply = await live.send(method, params, session, extra);
        const out = live.sent.slice(before).filter((s) => s.method === method);
        if (tabId === undefined) {
          assert.equal(
            reply.error,
            `No tab attached for sessionId: ${session ?? '(none)'}. Attach to a target first.`,
            `${label}: ${method}`
          );
          assert.deepEqual(live.sent.slice(before), [], `${label}: ${method}`);
          continue;
        }
        assert.equal(reply.error, undefined, `${label}: ${method}`);
        assert.deepEqual(reply.result, {}, `${label}: ${method}`);
        assert.deepEqual(
          out,
          [{ tabId, sessionId: undefined, method, params }],
          `${label}: ${method}`
        );
      }
    }
  } finally {
    live.close();
  }
});

test('Emulation.getScreenInfos reaches the debugger on page and tab sessions and stays refused without a session', async () => {
  const live = await open();
  try {
    for (const [label, session, extra] of routes(live)) {
      const tabId =
        session === live.sessions.page ? 1 : session === live.sessions.nested ? 2 : undefined;
      for (const method of ADMITTED) {
        const before = live.sent.length;
        const attachedBefore = live.attached.length;
        const reply = await live.send(method, {}, session, extra);
        if (session === undefined) {
          assert.equal(
            reply.error,
            `slicc: refused: ${method} is not supported on this connection`,
            `${label}: ${method}`
          );
          assert.equal(reply.result, undefined, `${label}: ${method}`);
          assert.deepEqual(live.sent.slice(before), [], `${label}: ${method}`);
          assert.deepEqual(live.attached.slice(attachedBefore), [], `${label}: ${method}`);
          continue;
        }
        if (tabId === undefined) {
          assert.equal(
            reply.error,
            `No tab attached for sessionId: ${session}. Attach to a target first.`,
            `${label}: ${method}`
          );
          assert.deepEqual(live.sent.slice(before), [], `${label}: ${method}`);
          continue;
        }
        assert.equal(reply.error, undefined, `${label}: ${method}`);
        assert.deepEqual(reply.result, {}, `${label}: ${method}`);
        assert.deepEqual(
          live.sent.slice(before).filter((s) => s.method === method),
          [{ tabId, sessionId: undefined, method, params: {} }],
          `${label}: ${method}`
        );
      }
    }
  } finally {
    live.close();
  }
});

test('the shipped command scope is the pinned catalog list minus the one page-session exception', () => {
  assert.deepEqual(admittedOnPageSessions, ADMITTED);
  assert.deepEqual(shipped, ADMITTED);
  assert.ok(refused.length > 0);
  assert.deepEqual(neverForward, refused);
  assert.deepEqual(neverForwardOf(catalog), refused);
  for (const method of ADMITTED) assert.equal(neverForward.includes(method), false, method);
  const absent = { commandScope: { neverForward: refused } };
  assert.deepEqual(neverForwardOf(absent), refused);
  const twice = { commandScope: { neverForward: [...listed, ...ADMITTED] } };
  assert.deepEqual(neverForwardOf(twice), refused);
  const next = { commandScope: { neverForward: [...listed, 'Animation.enable', 'WebMCP.*'] } };
  assert.deepEqual(neverForwardOf(next), [...refused, 'Animation.enable', 'WebMCP.*']);
  for (const bad of [[], undefined, ['*'], ['Cast'], ['Cast.*.x'], ['cast.enable'], [7]]) {
    assert.throws(() => neverForwardOf({ commandScope: { neverForward: bad } }), /build-seven/);
  }
});
