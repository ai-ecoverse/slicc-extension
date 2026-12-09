export function instrument() {
  Error.stackTraceLimit = 80;
  const probe = { log: [], cap: 8000 };
  globalThis.__probe = probe;
  const now = () => Math.round(performance.now() * 10) / 10;
  const short = (url) => {
    if (typeof url !== 'string') return url;
    if (!url) return '';
    if (url.startsWith('chrome-error:')) return 'ERR';
    try {
      const parsed = new URL(url);
      return `${parsed.hostname.split('.')[0]}${parsed.pathname.replace(/blocked-.*/, 'blocked')}`;
    } catch {
      return url.slice(0, 24);
    }
  };
  const tag = (value) => (typeof value === 'string' ? value.slice(0, 6) : value);
  const rec = (entry) => {
    if (probe.log.length < probe.cap) probe.log.push({ t: now(), ...entry });
  };
  const refused = (error) =>
    String(error?.message ?? error).startsWith('slicc: refused: this page or frame is protected');
  const snap = (conn, tabId) => {
    const tab = conn?.state?.tabs?.get(tabId);
    if (!tab) return { none: true };
    return {
      lock: tab.setupLock,
      unl: Boolean(tab.unlocking),
      sealed: short(tab.sealedFailedUrl ?? ''),
      res: tab.residual?.size,
      rev: tab.originRevision,
      page: short(tab.pageUrl),
      pend: tab.pendingFrames?.size,
      start: tab.startedFrames?.size,
      missed: Boolean(tab.missedRealms),
      failed: conn.state.failed.has(tabId),
      loader: tag(tab.documents?.frames?.get(tab.mainFrameId)?.loaderId),
      obs: tab.pageObserved,
    };
  };
  const pageEvents = new Set([
    'Page.frameNavigated',
    'Page.frameStartedLoading',
    'Page.frameStoppedLoading',
    'Page.frameStartedNavigating',
    'Page.frameRequestedNavigation',
    'Page.navigatedWithinDocument',
    'Page.loadEventFired',
    'Page.domContentEventFired',
    'Runtime.executionContextCreated',
    'Runtime.executionContextDestroyed',
    'Runtime.executionContextsCleared',
  ]);
  const first = (args) => (typeof args[0] === 'number' ? args[0] : undefined);
  const plans = {
    dispatch: {
      tab: (conn, args) => conn.state.sessions.get(args[0]?.sessionId)?.tabId,
      args: (args) => ({ cmd: args[0]?.method, id: args[0]?.id }),
    },
    onEvent: {
      tab: (_conn, args) => args[0]?.tabId,
      skip: (args) =>
        typeof args[0]?.sessionId === 'string' ||
        !(
          pageEvents.has(args[1]) ||
          (args[1] === 'Page.lifecycleEvent' &&
            ['init', 'commit', 'DOMContentLoaded', 'load'].includes(args[2]?.name))
        ),
      args: (args) => ({
        ev: args[1],
        f: short(args[2]?.frame?.url),
        un: short(args[2]?.frame?.unreachableUrl),
        parent: args[2]?.frame ? Boolean(args[2].frame.parentId) : undefined,
        loader: tag(args[2]?.frame?.loaderId ?? args[2]?.loaderId),
        ctx: args[2]?.context
          ? `${short(args[2].context.origin)}:${args[2].context.auxData?.isDefault}`
          : undefined,
        name: args[2]?.name,
      }),
    },
    onUpdated: {
      tab: first,
      skip: (args) =>
        args[1]?.status === undefined &&
        args[1]?.url === undefined &&
        args[1]?.pendingUrl === undefined,
      args: (args) => ({
        st: args[1]?.status,
        url: short(args[1]?.url),
        pendUrl: short(args[1]?.pendingUrl),
      }),
    },
    watchFrame: {
      tab: first,
      args: (args) => ({
        f: short(args[2]?.url),
        un: short(args[2]?.unreachableUrl),
        parent: Boolean(args[2]?.parentId),
      }),
    },
    releaseSetupLock: { tab: first, args: (args) => ({ f: short(args[2]?.url) }) },
    refreshSetupLock: {
      tab: first,
      args: (args) => ({ cur: Boolean(args[2]), sub: Boolean(args[3]) }),
    },
    checkSetupLock: { tab: first, args: (args) => ({ cmd: args[2] }) },
    admit: { tab: first, args: (args) => ({ cmd: args[2] }), r: (v) => short(v?.url) },
    confirmedError: { tab: first },
    check: { tab: (_conn, args) => args[2], args: (args) => ({ cmd: args[0] }) },
    checkContent: { tab: first, args: (args) => ({ cmd: args[1] }) },
    seal: { tab: first, args: (args) => ({ cmd: args[2] }) },
    bind: { tab: first, args: (args) => ({ cmd: args[2] }) },
    leasedCommand: { tab: first, args: (args) => ({ cmd: args[2] }) },
    returned: { tab: first, args: (args) => ({ cmd: args[2] }) },
    checkReturn: { tab: first, args: (args) => ({ cmd: args[2] }) },
    committed: { tab: first },
    protectedHistory: { tab: first },
    retryTab: { tab: first },
    sealedTreeSnapshot: { tab: first },
    subscribe: { tab: first, args: (args) => ({ cmd: args[2] }) },
    runtimeSwitch: { tab: first, args: (args) => ({ cmd: args[2] }) },
    replayMissed: { tab: first },
    recheck: { tab: first },
    release: { tab: first },
    frameChanged: { tab: first },
    onCommit: { tab: (_conn, args) => args[0]?.tabId, skip: (args) => args[0]?.frameId !== 0 },
  };
  const summary = (value) => {
    if (value === undefined || value === null) return value;
    if (typeof value === 'boolean' || typeof value === 'number') return value;
    return undefined;
  };
  const Connection = globalThis.__probeConnection;
  probe.wrapped = [];
  for (const [name, plan] of Object.entries(plans)) {
    const original = Connection?.prototype?.[name];
    if (typeof original !== 'function') continue;
    probe.wrapped.push(name);
    Connection.prototype[name] = function (...args) {
      if (plan.skip?.(args)) return original.apply(this, args);
      const tabId = plan.tab?.(this, args);
      const base = { m: name, ...(plan.args?.(args) ?? {}) };
      rec({ ...base, ph: 'in', s: snap(this, tabId) });
      const failed = (phase) => (error) => {
        rec({
          ...base,
          ph: phase,
          err: String(error?.message ?? error).slice(0, 70),
          stack: refused(error) ? String(error?.stack ?? '') : undefined,
          s: snap(this, tabId),
        });
        throw error;
      };
      let out;
      try {
        out = original.apply(this, args);
      } catch (error) {
        failed('throw')(error);
      }
      if (out && typeof out.then === 'function')
        return out.then((value) => {
          rec({ ...base, ph: 'out', r: (plan.r ?? summary)(value), s: snap(this, tabId) });
          return value;
        }, failed('err'));
      rec({ ...base, ph: 'ret', r: (plan.r ?? summary)(out), s: snap(this, tabId) });
      return out;
    };
  }
  const getTab = chrome.tabs.get.bind(chrome.tabs);
  chrome.tabs.get = async (...args) => {
    const value = await getTab(...args);
    rec({
      m: 'tabs.get',
      url: short(value?.url),
      pendUrl: short(value?.pendingUrl),
      st: value?.status,
    });
    return value;
  };
  const getAllFrames = chrome.webNavigation.getAllFrames.bind(chrome.webNavigation);
  chrome.webNavigation.getAllFrames = async (...args) => {
    const value = await getAllFrames(...args);
    const root = Array.isArray(value) ? value.find((frame) => frame.frameId === 0) : undefined;
    rec({ m: 'wn.getAllFrames', url: short(root?.url), err: root?.errorOccurred });
    return value;
  };
  const getFrame = chrome.webNavigation.getFrame.bind(chrome.webNavigation);
  chrome.webNavigation.getFrame = async (...args) => {
    const value = await getFrame(...args);
    rec({ m: 'wn.getFrame', url: short(value?.url), err: value?.errorOccurred });
    return value;
  };
  for (const name of [
    'onBeforeNavigate',
    'onCommitted',
    'onErrorOccurred',
    'onDOMContentLoaded',
    'onCompleted',
  ])
    chrome.webNavigation[name].addListener((details) => {
      if (details.frameId === 0)
        rec({
          m: `wn.${name}`,
          url: short(details.url),
          doc: tag(details.documentId),
          pid: details.processId,
        });
    });
  const send = chrome.debugger.sendCommand.bind(chrome.debugger);
  const watched = new Set(['Page.getFrameTree', 'Page.getNavigationHistory', 'Runtime.evaluate']);
  chrome.debugger.sendCommand = async (target, method, params) => {
    if (!watched.has(method) || target?.sessionId) return send(target, method, params);
    const key = Math.random().toString(36).slice(2, 6);
    rec({ m: 'cdp', cmd: method, key, ph: 'in' });
    try {
      const value = await send(target, method, params);
      const root = value?.frameTree?.frame;
      const entry = value?.entries?.[value.currentIndex];
      rec({
        m: 'cdp',
        cmd: method,
        key,
        ph: 'out',
        url: short(root?.url ?? entry?.url),
        un: short(root?.unreachableUrl),
        loader: tag(root?.loaderId),
      });
      return value;
    } catch (error) {
      rec({ m: 'cdp', cmd: method, key, ph: 'err', err: String(error?.message).slice(0, 60) });
      throw error;
    }
  };
  probe.token = (entry) => {
    const head = entry.cmd ?? entry.ev ?? '';
    const where = entry.f ?? entry.url ?? '';
    const state = entry.s ? `${entry.s.lock ? 'L' : ''}${entry.s.sealed ? 'S' : ''}` : '';
    return `${entry.m}:${head}:${where}:${entry.ph ?? ''}:${entry.r ?? ''}:${state}`;
  };
  probe.signature = () => {
    const log = probe.log;
    let start = -1;
    for (let i = log.length - 1; i >= 0; i--) {
      if (log[i].m === 'dispatch' && log[i].cmd === 'Page.navigate' && log[i].ph === 'in') {
        start = i;
        break;
      }
    }
    const tail = start < 0 ? log : log.slice(start);
    const finals = tail.filter(
      (entry) => entry.m === 'dispatch' && entry.cmd === 'Runtime.evaluate' && entry.ph === 'in'
    );
    return {
      lastEvaluate: finals.at(-1)?.s,
      order: tail
        .filter((entry) =>
          ['dispatch', 'onEvent', 'onUpdated', 'releaseSetupLock', 'refreshSetupLock'].includes(
            entry.m
          )
        )
        .map(probe.token),
    };
  };
}
