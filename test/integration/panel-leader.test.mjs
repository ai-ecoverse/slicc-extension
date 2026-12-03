import assert from 'node:assert/strict';
import { test } from 'node:test';
import { internal } from '../../extension/cdp.js';
import { installPanel, leaderKey, leaderOf, leaderUrl, panelPort } from '../../extension/panel.js';
import { nudge } from '../../extension/sidepanel.js';

const www = 'https://www.sliccy.ai';
const id = 'akjjllgokmbgpbdbmafpiefnhidlmbgf';
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

function event() {
  const fns = [];
  return {
    addListener: (fn) => fns.push(fn),
    fire: (...args) => {
      for (const fn of fns) fn(...args);
    },
  };
}

function browser(tabs = [], { pending = false } = {}) {
  const all = new Map(tabs.map((tab) => [tab.id, { ...tab }]));
  const session = {};
  const created = [];
  const reloaded = [];
  let next = 50;
  return {
    all,
    session,
    created,
    reloaded,
    storage: {
      session: {
        get: async (key) => (key in session ? { [key]: session[key] } : {}),
        set: async (values) => Object.assign(session, values),
        remove: async (key) => {
          delete session[key];
        },
      },
    },
    tabs: {
      query: async () => [...all.values()],
      get: async (tabId) => {
        if (!all.has(tabId)) throw new Error('no tab');
        return all.get(tabId);
      },
      create: async (props) => {
        created.push(props);
        const tab = pending
          ? { id: next++, url: '', pendingUrl: props.url, pinned: true }
          : { id: next++, url: props.url, pinned: true };
        all.set(tab.id, tab);
        return tab;
      },
      update: async (tabId, props) => Object.assign(all.get(tabId) ?? {}, props),
      reload: async (tabId) => {
        reloaded.push(tabId);
      },
      onRemoved: event(),
    },
    windows: { update: async () => {} },
    webNavigation: { onCommitted: event() },
    runtime: { id, onConnect: event(), onUpdateAvailable: event(), reload() {} },
    sidePanel: { setPanelBehavior: async () => {} },
  };
}

function port(sender) {
  const posted = [];
  return {
    name: panelPort,
    sender,
    posted,
    disconnected: false,
    onMessage: event(),
    onDisconnect: event(),
    postMessage: (message) => posted.push(message),
    disconnect() {
      this.disconnected = true;
    },
  };
}

test('an update never reloads a leader whose URL moved to six without a commit; it is dropped instead', async () => {
  const api = browser([{ id: 5, url: `${www}/7/` }]);
  const ports = new Set([port({})]);
  const leader = leaderOf(api, ports);
  await leader.ensure();
  assert.equal(api.session[leaderKey], 5);
  api.all.get(5).url = `${www}/?slicc=leader&ext=${id}`;
  await leader.reloadForUpdate();
  assert.deepEqual(api.reloaded, [], 'the six URL is not reloaded');
  assert.equal(api.session[leaderKey], undefined, 'the leader is dropped');
  assert.deepEqual([...ports][0].posted, [{ kind: 'gone' }]);
  const seven = browser([{ id: 6, url: `${www}/os/` }]);
  const kept = leaderOf(seven);
  await kept.ensure();
  await kept.reloadForUpdate();
  assert.deepEqual(seven.reloaded, [6], 'control: a seven leader is reloaded');
});

test('a second panel while our own /7/ tab has not committed yet adopts it instead of opening another', async () => {
  const api = browser([], { pending: true });
  const leader = leaderOf(api);
  await leader.ensure();
  await leader.ensure();
  assert.deepEqual(api.created, [{ url: leaderUrl, active: false, pinned: true }]);
  assert.equal(api.session[leaderKey], 50);
  const pending = leaderOf(api);
  await pending.reloadForUpdate();
  assert.deepEqual(api.reloaded, [], 'a tab still loading /7/ is not reloaded');
  assert.equal(api.session[leaderKey], 50, 'and it stays the leader');
});

test('the panel port answers only the side panel, not sidepanel.html in a tab or a web page', async () => {
  const api = browser([{ id: 5, url: `${www}/os/` }]);
  installPanel(api, internal);
  const url = `chrome-extension://${id}/sidepanel.html`;
  const asTab = port({ id, url, origin: `chrome-extension://${id}`, tab: { id: 9 } });
  const page = port({ id, url: `${www}/7/`, origin: www, tab: { id: 5 } });
  const side = port({ id, url, origin: `chrome-extension://${id}` });
  for (const p of [asTab, page, side]) {
    api.runtime.onConnect.fire(p);
    p.onMessage.fire({ kind: 'hello' });
  }
  await settle();
  assert.equal(asTab.disconnected, true, 'sidepanel.html in a tab is refused');
  assert.equal(page.disconnected, true, 'a web page is refused');
  assert.deepEqual(asTab.posted, []);
  assert.equal(side.disconnected, false);
  assert.deepEqual(side.posted, [{ kind: 'seven', url: `${www}/os/` }]);
});

test('two frame loads before the first repaint ends leave the frame visible', async () => {
  const iframe = { style: { display: 'block' } };
  const frames = [];
  nudge(iframe, (fn) => frames.push(fn));
  nudge(iframe, (fn) => frames.push(fn));
  while (frames.length) frames.shift()();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(iframe.style.display, 'block');
  nudge(iframe, (fn) => frames.push(fn));
  assert.equal(iframe.style.display, 'none', 'a later load repaints again');
  while (frames.length) frames.shift()();
  assert.equal(iframe.style.display, 'block');
});

test('a stored six tab with /7/ pending never wins over a loaded /os/ tab, and focus shows /os/', async () => {
  const six = `${www}/?slicc=leader&ext=${id}`;
  const api = browser([
    { id: 5, url: six, pendingUrl: leaderUrl, pinned: true, windowId: 1 },
    { id: 6, url: `${www}/os/`, windowId: 2 },
  ]);
  api.session[leaderKey] = 5;
  const shown = [];
  api.tabs.update = async (tabId, props) => {
    if (props.active) shown.push(tabId);
    return Object.assign(api.all.get(tabId), props);
  };
  const leader = leaderOf(api);
  await leader.focus();
  assert.equal(api.session[leaderKey], 6, 'the committed seven tab is the leader');
  assert.deepEqual(shown, [6]);
  assert.deepEqual(api.created, []);
  api.all.get(5).pendingUrl = undefined;
  api.session[leaderKey] = 5;
  await leader.reconcile();
  assert.equal(api.session[leaderKey], undefined, 'a six tab is never kept as the stored leader');
});

test('our own uncommitted /7/ tab counts only before its first commit, and only the one the extension opened', async () => {
  const api = browser([], { pending: true });
  const leader = leaderOf(api);
  await leader.ensure();
  assert.equal(api.session[leaderKey], 50);
  api.all.get(50).url = `${www}/?slicc=leader`;
  await leader.reconcile();
  assert.equal(
    api.session[leaderKey],
    undefined,
    'a committed six URL drops it, /7/ pending or not'
  );
  const stranger = browser([{ id: 7, url: '', pendingUrl: leaderUrl }]);
  stranger.session[leaderKey] = 7;
  await leaderOf(stranger).ensure();
  assert.equal(
    stranger.created.length,
    1,
    'a pending tab the extension did not open is not adopted'
  );
});
