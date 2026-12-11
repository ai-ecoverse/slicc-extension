import { trusted } from './cdp.js';

export const framebusterPort = 'slicc-framebuster';
export const framebusterKey = 'slicc-framebuster';
export const scopes = ['tab', 'panel'];
const xfo = { header: 'x-frame-options', operation: 'remove' };
const csp = { header: 'content-security-policy', operation: 'remove' };
const framing = [{ header: 'content-security-policy', values: ['*frame-ancestors*'] }];

function refuse(why) {
  return new TypeError(`slicc-extension: the framebuster ${why}`);
}

export function framed(raw) {
  if (typeof raw !== 'string' || !URL.canParse(raw)) throw refuse('needs an absolute URL');
  const url = new URL(raw);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw refuse('frames http(s) only');
  const host = url.hostname.replace(/\.+$/, '');
  if (host === 'sliccy.ai' || host.endsWith('.sliccy.ai')) throw refuse('never frames sliccy.ai');
  return url;
}

export function marked(url, token) {
  const mark = `${framebusterKey}=${token}`;
  const hash = url.hash.slice(1);
  const fragment = hash.includes(':~:') ? `${hash}&${mark}` : `${hash}:~:${mark}`;
  return `${url.href.split('#')[0]}#${fragment}`;
}

export function framebusterRules(ids, { token, initiator, tabId, narrow }) {
  const condition = {
    urlFilter: `${framebusterKey}=${token}`,
    resourceTypes: ['sub_frame'],
    initiatorDomains: [initiator],
    excludedRequestDomains: ['sliccy.ai'],
    tabIds: [tabId],
  };
  const rule = (id, responseHeaders, extra = {}) => ({
    id,
    priority: 4,
    condition: { ...condition, ...extra },
    action: { type: 'modifyHeaders', responseHeaders },
  });
  if (!narrow) return [rule(ids[0], [xfo, csp])];
  return [rule(ids[0], [xfo]), rule(ids[1], [csp], { responseHeaders: framing })];
}

export function framebuster(api, { ready, next, frames }) {
  const dnr = api.declarativeNetRequest;
  let narrow = true;

  async function add(base) {
    const ids = [next(), next()];
    await ready;
    if (narrow) {
      const addRules = framebusterRules(ids, { ...base, narrow: true });
      try {
        await dnr.updateSessionRules({ addRules });
        return ids;
      } catch (error) {
        if (!/responseHeaders/.test(String(error?.message ?? error))) throw error;
      }
    }
    const addRules = framebusterRules(ids, { ...base, narrow: false });
    await dnr.updateSessionRules({ addRules });
    narrow = false;
    return ids;
  }

  function where(sender, scope) {
    if (!scopes.includes(scope)) throw refuse(`has no scope ${JSON.stringify(scope)}`);
    if (scope === 'panel') return api.tabs?.TAB_ID_NONE ?? -1;
    const tabId = sender.tab?.id;
    if (typeof tabId !== 'number' || tabId < 0) throw refuse('needs a tab for scope "tab"');
    return tabId;
  }

  return function connect(port) {
    if (port.name !== framebusterPort) return false;
    if (!trusted(port.sender, api.runtime.id)) {
      port.disconnect();
      return true;
    }
    let state = 'new';
    let held = Promise.resolve([]);
    let base;
    let registered = false;
    const release = () => {
      const was = held;
      held = Promise.resolve([]);
      return was
        .then(async (ids) => {
          if (registered) {
            registered = false;
            await frames.unregister(base.tabId, base.token);
          }
          if (ids.length) await dnr.updateSessionRules({ removeRuleIds: ids });
        })
        .catch(() => undefined);
    };
    const register = async (ids, scope) => {
      if (!frames || scope !== 'tab') return ids;
      try {
        await frames.register(base.tabId, base.token);
      } catch (error) {
        await dnr.updateSessionRules({ removeRuleIds: ids }).catch(() => undefined);
        throw error;
      }
      registered = true;
      return ids;
    };
    const post = (message) => {
      try {
        port.postMessage(message);
      } catch {}
    };
    port.onDisconnect.addListener(() => {
      state = 'gone';
      void release();
    });
    port.onMessage.addListener((message) => {
      if (message?.close === true) {
        state = 'gone';
        void release().then(() => {
          post({ closed: true });
          port.disconnect();
        });
        return;
      }
      if (state !== 'new' || !message?.open) return;
      state = 'opening';
      const { url, scope = 'tab' } = message.open;
      let src;
      try {
        const target = framed(url);
        const token = crypto.randomUUID();
        base = {
          token,
          initiator: new URL(port.sender.url).hostname,
          tabId: where(port.sender, scope),
        };
        src = marked(target, token);
      } catch (error) {
        post({ error: error.message });
        port.disconnect();
        return;
      }
      held = add(base)
        .then((ids) => register(ids, scope))
        .catch((error) => {
          post({ error: String(error?.message ?? error) });
          port.disconnect();
          state = 'gone';
          return [];
        });
      void held.then(() => {
        if (state === 'gone') return;
        state = 'open';
        post({ src });
      });
    });
    return true;
  };
}
