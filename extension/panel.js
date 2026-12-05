export const www = 'https://www.sliccy.ai';
export const leaderUrl = `${www}/7/`;
export const panelUrl = `${www}/os/`;
export const panelPort = 'slicc-panel';
export const leaderKey = 'slicc_leader_tab_id';
const reloadKey = 'slicc_update_reload_at';
const createdKey = 'slicc_leader_created_tab_id';
const reloadGuard = 60000;

export function isSeven(raw) {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return false;
  const { origin, pathname } = new URL(raw);
  if (origin !== www) return false;
  return pathname === '/7' || pathname.startsWith('/7/') || pathname.startsWith('/os/');
}

function ours(tab, created) {
  if (tab === undefined) return false;
  if (isSeven(tab.url)) return true;
  const uncommitted = !tab.url || tab.url === 'about:blank';
  return uncommitted && tab.id === created && tab.pendingUrl === leaderUrl;
}

function unloaded(tab) {
  return tab.discarded === true || tab.status === 'unloaded';
}

export function pickLeader(tabs, stored) {
  const seven = tabs.filter((tab) => tab.id !== undefined && isSeven(tab.url));
  const loaded = (tab) => !unloaded(tab);
  return (
    seven.find((tab) => tab.id === stored) ??
    seven.find((tab) => tab.pinned === true && loaded(tab)) ??
    seven.find((tab) => tab.pinned === true) ??
    seven.find(loaded) ??
    seven[0]
  );
}

export function leaderOf(api, ports = new Set()) {
  let lock = null;

  async function stored() {
    try {
      const id = (await api.storage.session.get(leaderKey))[leaderKey];
      return typeof id === 'number' ? id : undefined;
    } catch {
      return undefined;
    }
  }

  async function made() {
    try {
      return (await api.storage.session.get(createdKey))[createdKey];
    } catch {
      return undefined;
    }
  }

  async function remember(id) {
    await api.storage.session.set({ [leaderKey]: id });
    await api.tabs.update(id, { autoDiscardable: false }).catch(() => undefined);
  }

  async function forget() {
    await api.storage.session.remove(leaderKey);
  }

  function broadcast(message) {
    for (const port of [...ports]) {
      try {
        port.postMessage(message);
      } catch {
        ports.delete(port);
      }
    }
  }

  async function adopt() {
    const own = await current();
    const tabs = own ? [] : await api.tabs.query({ url: `${www}/*` }).catch(() => []);
    const keep = own ?? pickLeader(tabs, await stored());
    if (keep) {
      if (unloaded(keep)) await api.tabs.reload(keep.id).catch(() => undefined);
      await remember(keep.id);
      return;
    }
    const created = await api.tabs.create({ url: leaderUrl, active: false, pinned: true });
    if (created?.id === undefined) return;
    await api.storage.session.set({ [createdKey]: created.id });
    await remember(created.id);
  }

  function ensure() {
    lock ??= adopt().finally(() => {
      lock = null;
    });
    return lock;
  }

  async function current() {
    const id = await stored();
    if (id === undefined) return undefined;
    const tab = await api.tabs.get(id).catch(() => undefined);
    return ours(tab, await made()) ? tab : undefined;
  }

  async function show(tab) {
    await api.tabs.update(tab.id, { active: true });
    if (tab.windowId !== undefined) await api.windows.update(tab.windowId, { focused: true });
  }

  async function focus() {
    const tab = await current();
    if (tab) return show(tab);
    await forget();
    await ensure();
    const next = await current();
    if (next) await show(next);
  }

  async function committed(details) {
    if (details.frameId !== 0 || details.tabId !== (await stored())) return;
    if (isSeven(details.url)) {
      broadcast({ kind: 'seven', url: panelUrl });
      return;
    }
    await forget();
    broadcast({ kind: 'gone' });
  }

  async function removed(tabId) {
    if (tabId !== (await stored())) return;
    await forget();
    broadcast({ kind: 'gone' });
  }

  async function reconcile() {
    if ((await stored()) !== undefined && !(await current())) await forget();
  }

  async function reloadForUpdate() {
    const at = (await api.storage.session.get(reloadKey))[reloadKey];
    if (typeof at === 'number' && Date.now() - at < reloadGuard) return;
    const id = await stored();
    if (id === undefined) return;
    const tab = await api.tabs.get(id).catch(() => undefined);
    if (!isSeven(tab?.url)) {
      if (ours(tab, await made())) return;
      await forget();
      broadcast({ kind: 'gone' });
      return;
    }
    if (
      await api.tabs.reload(id).then(
        () => true,
        () => false
      )
    ) {
      await api.storage.session.set({ [reloadKey]: Date.now() });
    }
  }

  function connect(port) {
    ports.add(port);
    port.onDisconnect.addListener(() => ports.delete(port));
    port.onMessage.addListener((message) => {
      if (message?.kind === 'focus-leader') {
        focus().catch(() => undefined);
        return;
      }
      if (message?.kind !== 'hello') return;
      ensure().then(
        () => port.postMessage({ kind: 'seven', url: panelUrl }),
        () => port.postMessage({ kind: 'gone' })
      );
    });
  }

  return { ensure, focus, committed, removed, reconcile, reloadForUpdate, connect, stored };
}

export function installPanel(api, internal) {
  const leader = leaderOf(api);
  api.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true })?.catch?.(() => undefined);
  leader.reconcile().catch(() => undefined);
  api.webNavigation.onCommitted.addListener((details) => {
    leader.committed(details).catch(() => undefined);
  });
  api.tabs.onRemoved.addListener((tabId) => {
    leader.removed(tabId).catch(() => undefined);
  });
  api.runtime.onUpdateAvailable.addListener(() => {
    leader
      .reloadForUpdate()
      .catch(() => undefined)
      .finally(() => api.runtime.reload());
  });
  api.runtime.onConnect.addListener((port) => {
    if (port.name !== panelPort) return;
    if (port.sender?.tab !== undefined || !internal(port.sender, api.runtime.id)) {
      port.disconnect();
      return;
    }
    leader.connect(port);
  });
  return leader;
}
