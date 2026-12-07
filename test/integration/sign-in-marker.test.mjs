import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listen } from '../../extension/cdp.js';
import { inheritsParentDocument } from '../../extension/shield.js';

const NONCE = 'Zr3_q-8KpV0xY2mW9tLb4sNcE7hJu1aD';
const MARKER = `about:blank#slicc-sign-in-${NONCE}`;
const SEVEN = 'https://seven.sliccy.ai/';
const IMS = 'https://ims-na1.adobelogin.com/ims/authorize/v2?client_id=seven';
const POPUP = 5;

const nearMisses = [
  'about:blank',
  'about:blank#x',
  'about:blank#slicc-sign-in-',
  `about:blank#slicc-sign-in-${NONCE}.`,
  `about:blank#slicc-sign-in-${NONCE}=`,
  `about:blank#slicc-sign-in-${NONCE}%20`,
  `about:blank#slicc-sign-in-${NONCE}#x`,
  `about:blank#slicc-sign-in-${NONCE}?x`,
  `about:blank#slicc-sign-in-${'a'.repeat(65)}`,
  `about:blank#x-slicc-sign-in-${NONCE}`,
  `about:blank#SLICC-SIGN-IN-${NONCE}`,
  `about:blank?x#slicc-sign-in-${NONCE}`,
  `about:BLANK#slicc-sign-in-${NONCE}`,
  `about:srcdoc#slicc-sign-in-${NONCE}`,
];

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

async function quiet() {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 5));
}

function open({ popup, origin = 'https://ordinary.test', reads = true }) {
  const tabs = new Map([
    [1, { id: 1, windowId: 1, url: SEVEN, title: 'seven', status: 'complete' }],
    [POPUP, { id: POPUP, windowId: 2, title: 'Sign in', status: 'complete', ...popup }],
  ]);
  const published = [];
  const answer = (tabId, method, params) => {
    const tab = tabs.get(tabId);
    if (method === 'Page.getFrameTree' || method === 'Page.getResourceTree') {
      const url = tab.url ?? '';
      return {
        frameTree: {
          frame: {
            id: `ROOT${tabId}`,
            loaderId: 'L1',
            url,
            securityOrigin: tabId === POPUP ? origin : new URL(url).origin,
            mimeType: 'text/html',
          },
        },
      };
    }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 10 };
    if (method === 'Runtime.evaluate' && params?.contextId === 10) {
      if (!reads) return { exceptionDetails: { text: 'no' } };
      if (params.expression === '[self.origin, document.title]')
        return { result: { value: [origin, tab.title] } };
      if (params.expression === 'self.origin') return { result: { value: origin } };
    }
    if (method === 'Page.getNavigationHistory')
      return { currentIndex: 0, entries: [{ id: 1, url: tab.url, title: tab.title }] };
    return {};
  };
  const api = {
    tabs: {
      get: async (tabId) => tabs.get(tabId),
      query: async ({ active } = {}) => (active ? [tabs.get(1)] : [...tabs.values()]),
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
      attach: async () => {},
      detach: async () => {},
      sendCommand: async ({ tabId }, method, params) => answer(tabId, method, params),
    },
  };
  const conn = listen(
    {
      name: 'slicc-fetch',
      sender: { id: 'fx', url: SEVEN, origin: 'https://seven.sliccy.ai' },
      onDisconnect: event(),
      postMessage: (m) => published.push(m),
    },
    'fx',
    api
  );
  let id = 0;
  const send = async (method, params = {}) => {
    const at = ++id;
    await conn.run({ id: at, method, params });
    const reply = published.findLast((m) => m.id === at);
    return { error: reply?.error, result: reply?.result };
  };
  const popupOf = (infos) => infos.find((info) => info.targetId === String(POPUP));
  const announced = (method) =>
    popupOf(published.filter((m) => m.method === method).map((m) => m.params.targetInfo));
  return {
    api,
    tabs,
    published,
    send,
    announced,
    async listed() {
      const { result, error } = await send('Target.getTargets');
      assert.equal(error, undefined);
      return popupOf(result.targetInfos);
    },
    async info() {
      const { result, error } = await send('Target.getTargetInfo', { targetId: String(POPUP) });
      assert.equal(error, undefined);
      return result.targetInfo;
    },
    async discovered() {
      const { error } = await send('Target.setDiscoverTargets', { discover: true });
      assert.equal(error, undefined);
      return announced('Target.targetCreated');
    },
    async created() {
      published.length = 0;
      api.tabs.onCreated.fire(tabs.get(POPUP));
      await quiet();
      return announced('Target.targetCreated');
    },
    async changed() {
      published.length = 0;
      const tab = tabs.get(POPUP);
      api.tabs.onUpdated.fire(POPUP, { url: tab.url }, tab);
      await quiet();
      return announced('Target.targetInfoChanged');
    },
    async sourced() {
      published.length = 0;
      api.webNavigation.onCreatedNavigationTarget.fire({
        tabId: POPUP,
        sourceTabId: 1,
        sourceFrameId: 0,
        url: tabs.get(POPUP).url,
      });
      await quiet();
      return announced('Target.targetInfoChanged');
    },
    async attached() {
      published.length = 0;
      const { result, error } = await send('Target.attachToTarget', {
        targetId: String(POPUP),
        flatten: true,
      });
      assert.equal(error, undefined);
      assert.equal(typeof result.sessionId, 'string');
      return announced('Target.attachedToTarget');
    },
    close: () => conn.close(),
  };
}

async function unattached(popup) {
  const live = open({ popup });
  try {
    const seen = {
      'Target.getTargets': await live.listed(),
      'Target.getTargetInfo': await live.info(),
      'Target.setDiscoverTargets targetCreated': await live.discovered(),
      'tabs.onCreated targetCreated': await live.created(),
      'tabs.onUpdated targetInfoChanged': await live.changed(),
      'onCreatedNavigationTarget targetInfoChanged': await live.sourced(),
    };
    for (const [path, info] of Object.entries(seen)) {
      assert.ok(info, `${path} lists the popup`);
      assert.equal(info.attached, false, path);
    }
    return seen;
  } finally {
    live.close();
  }
}

async function attached(popup, reads) {
  const live = open({ popup, reads });
  try {
    await live.send('Target.setDiscoverTargets', { discover: true });
    const seen = { 'Target.attachedToTarget': await live.attached() };
    seen['Target.getTargets'] = await live.listed();
    seen['Target.getTargetInfo'] = await live.info();
    seen['tabs.onUpdated targetInfoChanged'] = await live.changed();
    seen['onCreatedNavigationTarget targetInfoChanged'] = await live.sourced();
    for (const [path, info] of Object.entries(seen)) {
      assert.ok(info, `${path} lists the popup`);
      assert.equal(info.attached, true, path);
    }
    return seen;
  } finally {
    live.close();
  }
}

function lists(seen, url, title, label) {
  for (const [path, info] of Object.entries(seen)) {
    assert.equal(info.url, url, `${label}: ${path} url`);
    if (title !== undefined) assert.equal(info.title, title, `${label}: ${path} title`);
  }
}

const openers = [
  ['with an opener tab', { openerTabId: 1 }],
  ['without an opener tab', {}],
];

test('the near-miss rows are inherited documents the listing blanks', () => {
  assert.ok(inheritsParentDocument(MARKER));
  for (const url of nearMisses) assert.ok(inheritsParentDocument(url), url);
});

for (const [label, opener] of openers) {
  test(`seven's sign-in popup ${label} is listed with its marker on every listing path`, async () => {
    const seen = await unattached({ ...opener, url: MARKER });
    lists(seen, MARKER, '', label);
    if (opener.openerTabId !== undefined)
      for (const info of Object.values(seen)) assert.equal(info.openerId, '1');
  });

  test(`seven's sign-in popup ${label} keeps its marker while a navigation is pending`, async () => {
    lists(
      await unattached({ ...opener, url: MARKER, pendingUrl: IMS }),
      MARKER,
      '',
      `${label} to IMS`
    );
    lists(
      await unattached({ ...opener, url: MARKER, pendingUrl: 'https://vault.sliccy.ai/x' }),
      MARKER,
      '',
      `${label} to the vault`
    );
    lists(
      await unattached({ ...opener, url: '', pendingUrl: MARKER }),
      MARKER,
      undefined,
      `${label} before its first commit`
    );
  });

  test(`other inherited documents ${label} stay plain about:blank`, async () => {
    for (const url of nearMisses) {
      lists(await unattached({ ...opener, url }), 'about:blank', '', url);
      lists(
        await unattached({ ...opener, url, pendingUrl: IMS }),
        'about:blank',
        '',
        `${url} to IMS`
      );
    }
    for (const pendingUrl of nearMisses.filter((url) => url !== 'about:blank'))
      lists(
        await unattached({ ...opener, url: '', pendingUrl }),
        'about:blank',
        undefined,
        `before ${pendingUrl}`
      );
  });

  test(`the sign-in popup ${label} is listed by its new document once it navigated away`, async () => {
    lists(await unattached({ ...opener, url: IMS }), IMS, 'Sign in', `${label} on IMS`);
    lists(
      await unattached({ ...opener, url: 'https://vault.sliccy.ai/x?code=1' }),
      'https://vault.sliccy.ai',
      'https://vault.sliccy.ai',
      `${label} on the vault`
    );
  });

  for (const reads of [true, false]) {
    const how = reads ? 'with its own title read' : 'when its own title read fails';
    test(`an attached sign-in popup ${label} keeps its marker ${how}`, async () => {
      const seen = await attached({ ...opener, url: MARKER }, reads);
      lists(seen, MARKER, reads ? 'Sign in' : '', label);
    });
  }

  test(`an attached near-miss popup ${label} stays plain about:blank when its title read fails`, async () => {
    for (const url of nearMisses)
      lists(await attached({ ...opener, url }, false), 'about:blank', '', url);
  });
}
