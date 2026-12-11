import { frameContentProtected, frameProtected, guard } from './guard.js';

const key = 'slicc-framebuster';
const stored = 'slicc_framebuster_debugger';
const hosts = new WeakMap();
export const rootMethods = new Set(['Target.setAutoAttach', 'Target.detachFromTarget']);

export function refuse(why) {
  return new Error(`slicc: refused: ${why} on a framebuster frame`);
}

function directive(url) {
  if (typeof url !== 'string') return -1;
  const hash = url.indexOf('#');
  return hash < 0 ? -1 : url.indexOf(':~:', hash);
}

export function tokenOf(url) {
  const at = directive(url);
  if (at < 0) return undefined;
  const mark = url
    .slice(at + 3)
    .split('&')
    .find((part) => part.startsWith(`${key}=`));
  return mark?.slice(key.length + 1);
}

export function shown(url) {
  const at = directive(url);
  if (at < 0) return url;
  const rest = url
    .slice(at + 3)
    .split('&')
    .filter((part) => !part.startsWith(`${key}=`));
  const head = url.slice(0, at);
  if (rest.length > 0) return `${head}:~:${rest.join('&')}`;
  return head.endsWith('#') ? head.slice(0, -1) : head;
}

function fragment(value) {
  return shown(`a${value}`).slice(1);
}

function shownFrame(frame) {
  const out = { ...frame, url: shown(frame.url) };
  if (typeof frame.urlFragment === 'string') {
    const kept = fragment(frame.urlFragment);
    if (kept) out.urlFragment = kept;
    else delete out.urlFragment;
  }
  return out;
}

export function ordinaryDocument(url) {
  return /^https?:\/\//i.test(url ?? '') && !frameContentProtected({ url });
}

export function ordinaryFrame(frame, main) {
  if (!frame || typeof frame !== 'object') return false;
  if (main && !ordinaryDocument(frame.url)) return false;
  return !frameContentProtected(frame);
}

export function ordinaryContext(context) {
  const origin = context?.origin;
  if (typeof origin !== 'string' || !/^https?:\/\//i.test(origin)) return false;
  if (frameProtected({}, origin)) return false;
  return context.auxData?.isDefault === true || !guard.foreignWorld(origin);
}

function wants(client, method) {
  if (method.startsWith('Runtime.')) return client.runtime;
  if (method === 'Page.lifecycleEvent') return client.page && client.lifecycle;
  return client.page;
}

function exactlyOne(...ids) {
  const given = ids.filter((id) => id !== undefined);
  return given.length === 1 ? given[0] : undefined;
}

class FrameHost {
  constructor(api) {
    this.api = api;
    this.tabs = new Map();
    this.clients = new Map();
    this.serial = 0;
    api.debugger.onEvent.addListener((source, method, params) =>
      this.event(source, method, params ?? {})
    );
    api.debugger.onDetach.addListener((source) => this.lost(source?.tabId));
    this.cleaned = this.clean();
  }

  async clean() {
    try {
      const left = (await this.api.storage.session.get(stored))[stored] ?? [];
      await this.api.storage.session.remove(stored);
      await Promise.all(
        left.map((tabId) => this.api.debugger.detach({ tabId }).catch(() => undefined))
      );
    } catch {}
  }

  async remember() {
    const attached = [...this.tabs.values()].filter((tab) => tab.attached).map((tab) => tab.tabId);
    try {
      await this.api.storage.session.set({ [stored]: attached });
    } catch {}
  }

  tab(tabId) {
    let tab = this.tabs.get(tabId);
    if (!tab) {
      tab = {
        tabId,
        tokens: new Set(),
        bound: new Map(),
        children: new Map(),
        attached: false,
        chain: Promise.resolve(),
      };
      this.tabs.set(tabId, tab);
    }
    return tab;
  }

  queue(tab, work) {
    const run = tab.chain.then(work);
    tab.chain = run.catch(() => undefined);
    return run;
  }

  root(tab, method, params) {
    if (!rootMethods.has(method)) return Promise.reject(refuse(`${method} on the protected tab`));
    return this.api.debugger.sendCommand({ tabId: tab.tabId }, method, params);
  }

  send(child, method, params) {
    return this.api.debugger.sendCommand(
      { tabId: child.tab.tabId, sessionId: child.sessionId },
      method,
      params
    );
  }

  async register(tabId, token) {
    const tab = this.tab(tabId);
    tab.tokens.add(token);
    try {
      await this.queue(tab, () => this.debug(tab));
    } catch (error) {
      await this.unregister(tabId, token);
      throw new Error(
        `slicc-extension: the framebuster could not attach the debugger: ${error?.message ?? error}`
      );
    }
  }

  async debug(tab) {
    if (tab.attached || tab.tokens.size === 0) return;
    await this.cleaned;
    await this.api.debugger.attach({ tabId: tab.tabId }, '1.3');
    tab.attached = true;
    await this.remember();
    await this.root(tab, 'Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
  }

  unregister(tabId, token) {
    const tab = this.tabs.get(tabId);
    if (!tab?.tokens.delete(token)) return Promise.resolve();
    for (const child of tab.children.values()) this.recheck(child);
    for (const [target, bound] of [...tab.bound]) if (bound === token) tab.bound.delete(target);
    return this.queue(tab, () => this.release(tab));
  }

  async release(tab) {
    if (tab.tokens.size > 0 || !tab.attached) return;
    tab.attached = false;
    this.forget(tab);
    await this.remember();
    await this.api.debugger.detach({ tabId: tab.tabId }).catch(() => undefined);
  }

  forget(tab) {
    for (const child of tab.children.values()) this.gone(child);
    tab.children.clear();
  }

  lost(tabId) {
    const tab = this.tabs.get(tabId);
    if (!tab?.attached) return;
    tab.attached = false;
    this.forget(tab);
    void this.remember();
  }

  event(source, method, params) {
    const tab = this.tabs.get(source?.tabId);
    if (!tab?.attached) return;
    if (typeof source.sessionId === 'string') {
      const child = tab.children.get(source.sessionId);
      if (child) this.childEvent(child, method, params);
      return;
    }
    if (method === 'Target.attachedToTarget') {
      this.adopt(tab, params);
      return;
    }
    if (method === 'Target.targetInfoChanged') {
      const info = params.targetInfo ?? {};
      for (const child of tab.children.values())
        if (child.targetId === info.targetId) this.learn(child, info);
      return;
    }
    if (method === 'Target.detachedFromTarget') {
      const child = tab.children.get(params.sessionId);
      if (!child) return;
      tab.children.delete(child.sessionId);
      this.gone(child);
    }
  }

  adopt(tab, { sessionId, targetInfo }) {
    const info = targetInfo ?? {};
    if (typeof sessionId !== 'string') return;
    if (info.type !== 'iframe' || typeof info.targetId !== 'string') {
      void this.root(tab, 'Target.detachFromTarget', { sessionId }).catch(() => undefined);
      return;
    }
    const child = {
      tab,
      sessionId,
      targetId: info.targetId,
      url: '',
      parentFrameId: undefined,
      visible: false,
      ready: undefined,
      frames: new Map(),
      contexts: new Map(),
      clients: new Map(),
      lifecycle: false,
    };
    tab.children.set(sessionId, child);
    this.learn(child, info);
  }

  learn(child, info) {
    if (typeof info.url === 'string') child.url = info.url;
    if (typeof info.parentFrameId === 'string') child.parentFrameId = info.parentFrameId;
    const { tab } = child;
    const token = tokenOf(child.url);
    const taken = [...tab.bound].some(
      ([target, bound]) => bound === token && target !== child.targetId
    );
    if (token && tab.tokens.has(token) && !taken) tab.bound.set(child.targetId, token);
    this.recheck(child);
  }

  recheck(child) {
    const { tab } = child;
    const token = tab.bound.get(child.targetId);
    const visible =
      tab.attached &&
      tab.children.get(child.sessionId) === child &&
      token !== undefined &&
      tab.tokens.has(token) &&
      ordinaryDocument(child.url);
    child.visible = visible;
    if (!visible) {
      for (const sessionId of [...child.clients.keys()]) this.cut(sessionId);
      return;
    }
    child.ready ??= this.watch(child);
  }

  async watch(child) {
    try {
      await this.send(child, 'Page.enable', {});
      const { frameTree } = await this.send(child, 'Page.getFrameTree', {});
      this.prune(child, frameTree, true);
      await this.send(child, 'Runtime.enable', {});
    } catch {}
  }

  childEvent(child, method, params) {
    const out = this.screen(child, method, params);
    if (!out) return;
    for (const [sessionId, client] of [...child.clients])
      if (wants(client, method)) client.post({ method, params: out, sessionId });
  }

  screen(child, method, p) {
    if (method.startsWith('Runtime.')) return this.runtimeEvent(child, method, p);
    return this.pageEvent(child, method, p);
  }

  runtimeEvent(child, method, p) {
    switch (method) {
      case 'Runtime.executionContextCreated': {
        const context = p.context ?? {};
        const frameId = context.auxData?.frameId;
        if (!ordinaryContext(context) || child.frames.get(frameId) === false) return undefined;
        child.contexts.set(context.id, context);
        return { context };
      }
      case 'Runtime.executionContextDestroyed':
        return child.contexts.delete(p.executionContextId) ? p : undefined;
      case 'Runtime.executionContextsCleared':
        child.contexts.clear();
        return p;
      case 'Runtime.consoleAPICalled':
        return child.contexts.has(p.executionContextId) ? p : undefined;
      case 'Runtime.exceptionThrown':
        return child.contexts.has(p.exceptionDetails?.executionContextId) ? p : undefined;
      default:
        return undefined;
    }
  }

  navigated(child, p) {
    const frame = p.frame ?? {};
    const main = !frame.parentId;
    const ordinary = ordinaryFrame(frame, main);
    child.frames.set(frame.id, ordinary);
    if (main) {
      child.url = frame.url;
      this.recheck(child);
    }
    return ordinary ? { ...p, frame: shownFrame(frame) } : undefined;
  }

  pageEvent(child, method, p) {
    switch (method) {
      case 'Page.frameNavigated':
        return this.navigated(child, p);
      case 'Page.navigatedWithinDocument':
        return child.frames.get(p.frameId) === true ? { ...p, url: shown(p.url) } : undefined;
      case 'Page.frameDetached': {
        const known = child.frames.get(p.frameId);
        child.frames.delete(p.frameId);
        return known === true ? p : undefined;
      }
      case 'Page.frameAttached':
        return child.frames.get(p.parentFrameId) === true ? p : undefined;
      case 'Page.frameStartedLoading':
      case 'Page.frameStoppedLoading':
      case 'Page.lifecycleEvent':
        return child.frames.get(p.frameId) === true ? p : undefined;
      case 'Page.loadEventFired':
      case 'Page.domContentEventFired':
        return p;
      default:
        return undefined;
    }
  }

  prune(child, node, main) {
    const frame = node?.frame;
    const ordinary = ordinaryFrame(frame, main);
    if (frame?.id) child.frames.set(frame.id, ordinary);
    if (!ordinary) return undefined;
    const childFrames = (node.childFrames ?? [])
      .map((next) => this.prune(child, next, false))
      .filter(Boolean);
    const out = { ...node, frame: shownFrame(frame) };
    if (node.childFrames) out.childFrames = childFrames;
    return out;
  }

  find(targetId) {
    for (const tab of this.tabs.values())
      for (const child of tab.children.values())
        if (child.visible && child.targetId === targetId) return child;
    return undefined;
  }

  info(child, owner) {
    const info = {
      targetId: child.targetId,
      type: 'iframe',
      title: '',
      url: shown(child.url),
      attached: [...child.clients.values()].some((client) => client.owner === owner),
      canAccessOpener: false,
      parentId: String(child.tab.tabId),
    };
    if (child.parentFrameId) info.parentFrameId = child.parentFrameId;
    return info;
  }

  targets(owner) {
    const out = [];
    for (const tab of this.tabs.values())
      for (const child of tab.children.values())
        if (child.visible) out.push(this.info(child, owner));
    return out;
  }

  lookup(targetId, owner) {
    const child = this.find(targetId);
    return child ? this.info(child, owner) : undefined;
  }

  async attach(owner, targetId, post) {
    const child = this.find(targetId);
    if (!child) throw refuse('the frame is not open');
    await child.ready;
    if (!child.visible) throw refuse('the frame moved');
    const sessionId = `framebuster.${++this.serial}`;
    const client = { owner, child, post, page: false, runtime: false, lifecycle: false };
    child.clients.set(sessionId, client);
    this.clients.set(sessionId, client);
    post({
      method: 'Target.attachedToTarget',
      params: {
        sessionId,
        targetInfo: { ...this.info(child, owner), attached: true },
        waitingForDebugger: false,
      },
    });
    return { sessionId };
  }

  owns(owner, sessionId) {
    return typeof sessionId === 'string' && this.clients.get(sessionId)?.owner === owner;
  }

  detach(sessionId) {
    this.cut(sessionId);
    return {};
  }

  cut(sessionId) {
    const client = this.clients.get(sessionId);
    if (!client) return;
    this.clients.delete(sessionId);
    client.child.clients.delete(sessionId);
    client.post({
      method: 'Target.detachedFromTarget',
      params: { sessionId, targetId: client.child.targetId },
    });
  }

  gone(child) {
    child.visible = false;
    for (const sessionId of [...child.clients.keys()]) this.cut(sessionId);
  }

  drop(owner) {
    for (const [sessionId, client] of [...this.clients]) {
      if (client.owner !== owner) continue;
      this.clients.delete(sessionId);
      client.child.clients.delete(sessionId);
    }
  }

  async command(sessionId, method, params) {
    const client = this.clients.get(sessionId);
    const { child } = client;
    const live = (result) => {
      if (this.clients.get(sessionId) !== client || !child.visible) throw refuse('the frame moved');
      return result;
    };
    await child.ready;
    live();
    switch (method) {
      case 'Page.enable':
        client.page = true;
        return {};
      case 'Page.disable':
        client.page = false;
        return {};
      case 'Page.setLifecycleEventsEnabled':
        client.lifecycle = params.enabled === true;
        if (client.lifecycle && !child.lifecycle) {
          child.lifecycle = true;
          await this.send(child, method, { enabled: true });
        }
        return live({});
      case 'Runtime.enable':
        client.runtime = true;
        for (const context of child.contexts.values())
          client.post({
            method: 'Runtime.executionContextCreated',
            params: { context },
            sessionId,
          });
        return {};
      case 'Runtime.disable':
        client.runtime = false;
        return {};
      case 'Network.enable':
      case 'Network.disable':
      case 'Target.setAutoAttach':
      case 'Runtime.runIfWaitingForDebugger':
        return {};
      case 'Page.getFrameTree': {
        const { frameTree } = live(await this.send(child, method, {}));
        const pruned = this.prune(child, frameTree, true);
        if (!pruned) throw refuse('the frame moved');
        return { frameTree: pruned };
      }
      case 'Page.createIsolatedWorld':
      case 'Page.getPermissionsPolicyState':
        if (child.frames.get(params.frameId) !== true)
          throw refuse(`${method} outside the frame's ordinary documents`);
        return live(await this.send(child, method, params));
      case 'Runtime.evaluate':
      case 'Runtime.callFunctionOn': {
        const id =
          method === 'Runtime.evaluate'
            ? exactlyOne(params.contextId, params.uniqueContextId)
            : exactlyOne(params.executionContextId, params.uniqueContextId);
        const known = [...child.contexts.values()].some(
          (context) => context.id === id || context.uniqueId === id
        );
        if (params.objectId !== undefined || id === undefined || !known)
          throw refuse(`${method} outside an announced execution context`);
        return live(await this.send(child, method, params));
      }
      case 'Runtime.releaseObject':
      case 'Runtime.releaseObjectGroup':
        return live(await this.send(child, method, params));
      default:
        throw refuse(`${method} is not available`);
    }
  }
}

export function frameHost(api) {
  let host = hosts.get(api);
  if (!host) {
    host = new FrameHost(api);
    hosts.set(api, host);
  }
  return host;
}
