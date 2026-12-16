import { trusted } from './cdp.js';
import { guard } from './guard.js';
import { protectedRules } from './protected-rules.js';

export const framebusterPort = 'slicc-framebuster';
export const framebusterKey = 'slicc-framebuster';
export const scopes = ['tab', 'panel'];
const xfo = { header: 'x-frame-options', operation: 'remove' };
const csp = { header: 'content-security-policy', operation: 'remove' };
const embedded = [
  { header: 'cross-origin-resource-policy', operation: 'set', value: 'cross-origin' },
  { header: 'cross-origin-embedder-policy', operation: 'set', value: 'credentialless' },
];
const framing = [{ header: 'content-security-policy', values: ['*frame-ancestors*'] }];

export const zones = protectedRules.zones.map(({ domain }) => domain);
export const ordinaryHosts = protectedRules.zones
  .flatMap(({ domain, unprotectedLabels }) => [
    domain,
    ...unprotectedLabels.map((label) => `${label}.${domain}`),
  ])
  .filter((host) => !guard.urlClass(`https://${host}/`).protected);

const depths = [...new Set(ordinaryHosts.map((host) => host.split('.').length))];
export const ordinaryTargets = depths.map((depth) => ({
  requestDomains: ordinaryHosts.filter((host) => host.split('.').length === depth),
  host: `[a-z0-9-]+${'\\.[a-z0-9-]+'.repeat(depth - 1)}`,
}));
export const framebusterRuleCount = 2 * (1 + ordinaryTargets.length);

export function zoned(hostname) {
  const host = hostname.replace(/\.+$/, '');
  return zones.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function refuse(why) {
  return new TypeError(`slicc-extension: the framebuster ${why}`);
}

export function framed(raw) {
  if (typeof raw !== 'string' || !URL.canParse(raw)) throw refuse('needs an absolute URL');
  const url = new URL(raw);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw refuse('frames http(s) only');
  if (zoned(url.hostname) && !ordinaryHosts.includes(url.hostname))
    throw refuse(`never frames ${url.hostname}`);
  return url;
}

export function marked(url, token) {
  const mark = `${framebusterKey}=${token}`;
  const hash = url.hash.slice(1);
  const fragment = hash.includes(':~:') ? `${hash}&${mark}` : `${hash}:~:${mark}`;
  return `${url.href.split('#')[0]}#${fragment}`;
}

export function framebusterRules(ids, { token, initiator, tabId, narrow }) {
  const mark = `${framebusterKey}=${token}`;
  const shared = { resourceTypes: ['sub_frame'], initiatorDomains: [initiator], tabIds: [tabId] };
  const conditions = [
    { ...shared, urlFilter: mark, excludedRequestDomains: zones },
    ...ordinaryTargets.map(({ requestDomains, host }) => ({
      ...shared,
      requestDomains,
      regexFilter: `^https?://${host}(?::[0-9]+)?/.*${mark}`,
      isUrlFilterCaseSensitive: true,
    })),
  ];
  const groups = narrow
    ? [[[xfo, ...embedded]], [[csp], { responseHeaders: framing }]]
    : [[[xfo, csp, ...embedded]]];
  let at = 0;
  return groups.flatMap(([responseHeaders, extra]) =>
    conditions.map((condition) => ({
      id: ids[at++],
      priority: 4,
      condition: { ...condition, ...extra },
      action: { type: 'modifyHeaders', responseHeaders },
    }))
  );
}

export function framebuster(api, { ready, next, annotations, cookies }) {
  const dnr = api.declarativeNetRequest;
  let narrow = true;

  async function framing(base) {
    const ids = Array.from({ length: framebusterRuleCount }, () => next());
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

  async function add(base, target, scope, caller) {
    const ids = await framing(base);
    const jar = zoned(target.hostname)
      ? undefined
      : cookies?.open({
          ...base,
          key: framebusterKey,
          caller,
          origin: target,
          panel: scope === 'panel',
          next,
        });
    await jar?.ready;
    return { ids, jar };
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
    const none = { ids: [] };
    let held = Promise.resolve(none);
    let annotated;
    const release = () => {
      const was = held;
      held = Promise.resolve(none);
      annotated?.release();
      annotated = undefined;
      return was
        .then(({ ids, jar }) =>
          Promise.all([
            jar?.release(),
            ids.length ? dnr.updateSessionRules({ removeRuleIds: ids }) : undefined,
          ])
        )
        .catch(() => undefined);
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
      if (message?.annotate && state === 'open') {
        const { n, active } = message.annotate;
        void (annotated?.mode(active) ?? Promise.resolve(false)).then((ok) =>
          post({ annotated: { n, ok } })
        );
        return;
      }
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
      let base;
      let src;
      let target;
      try {
        target = framed(url);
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
      held = add(base, target, scope, port.sender.tab?.id).catch((error) => {
        post({ error: String(error?.message ?? error) });
        port.disconnect();
        state = 'gone';
        return none;
      });
      void held.then(() => {
        if (state === 'gone') return;
        state = 'open';
        if (annotations && scope === 'tab')
          annotated = annotations.register(base.tabId, base.token, post);
        post({ src });
      });
    });
    return true;
  };
}
