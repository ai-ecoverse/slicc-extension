import { zones } from './framebuster.js';

const most = 32;
const sameSites = { lax: 'lax', strict: 'strict', none: 'no_restriction' };

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function domainMatches(domain, host) {
  const bare = String(domain).replace(/^\./, '').toLowerCase();
  return host === bare || host.endsWith(`.${bare}`);
}

export function suffixes(host) {
  if (host.startsWith('[') || /^[\d.]+$/.test(host)) return [host];
  const labels = host.split('.');
  const out = labels.slice(0, -1).map((_, at) => labels.slice(at).join('.'));
  return out.length ? out : [host];
}

export function cookieHeader(cookies) {
  return cookies.map(({ name, value }) => (name ? `${name}=${value}` : value)).join('; ');
}

function where(origin, path) {
  const tail = path.endsWith('/') ? '' : '([/?#]|$)';
  return `^${escaped(origin.protocol)}//${escaped(origin.hostname)}(:[0-9]+)?${escaped(path)}${tail}`;
}

export function cookieRules(next, { token, key, initiator, tabId, origin, panel }, jar) {
  const rules = [];
  for (const { path, value } of jar) {
    const action = {
      type: 'modifyHeaders',
      requestHeaders: [{ header: 'cookie', operation: 'set', value }],
    };
    const fence = {
      tabIds: [tabId],
      excludedRequestDomains: zones,
      isUrlFilterCaseSensitive: true,
    };
    const priority = 100 + path.length;
    rules.push({
      id: next(),
      priority,
      action,
      condition: {
        ...fence,
        regexFilter: `${where(origin, path)}.*${escaped(`${key}=${token}`)}`,
        resourceTypes: ['sub_frame'],
        initiatorDomains: [initiator],
      },
    });
    if (panel) continue;
    rules.push({
      id: next(),
      priority,
      action,
      condition: {
        ...fence,
        regexFilter: where(origin, path),
        excludedResourceTypes: ['main_frame'],
        initiatorDomains: [origin.hostname],
      },
    });
  }
  return rules;
}

const attributes = {
  domain(details, raw) {
    if (raw.replace(/^\./, '')) details.domain = raw.replace(/^\./, '');
  },
  path(details, raw, directory) {
    details.path = raw.startsWith('/') ? raw : directory || '/';
  },
  secure(details) {
    details.secure = true;
  },
  httponly(details) {
    details.httpOnly = true;
  },
  samesite(details, raw) {
    details.sameSite = sameSites[raw.toLowerCase()] ?? 'unspecified';
  },
  'max-age'(details, raw, directory, life) {
    if (/^-?\d+$/.test(raw)) life.age = Number(raw);
  },
  expires(details, raw, directory, life) {
    if (!Number.isNaN(Date.parse(raw))) life.expires = Date.parse(raw) / 1000;
  },
};

export function setCookie(url, line) {
  const [pair, ...rest] = String(line).split(';');
  const eq = pair.indexOf('=');
  const name = eq < 0 ? '' : pair.slice(0, eq).trim();
  const value = (eq < 0 ? pair : pair.slice(eq + 1)).trim();
  if (!name && !value) return undefined;
  const at = new URL(url);
  const directory = at.pathname.slice(0, at.pathname.lastIndexOf('/'));
  const details = { url: `${at.origin}${at.pathname}`, name, value, path: directory || '/' };
  const life = {};
  for (const attribute of rest) {
    const split = attribute.indexOf('=');
    const key = (split < 0 ? attribute : attribute.slice(0, split)).trim().toLowerCase();
    if (key === 'partitioned') return undefined;
    const raw = split < 0 ? '' : attribute.slice(split + 1).trim();
    if (Object.hasOwn(attributes, key)) attributes[key](details, raw, directory, life);
  }
  if (life.age !== undefined)
    details.expirationDate = life.age > 0 ? Date.now() / 1000 + life.age : 1;
  else if (life.expires !== undefined) details.expirationDate = Math.max(life.expires, 1);
  return details;
}

function setCookieLines(details) {
  const lines = [];
  for (const { name, value } of details.responseHeaders ?? []) {
    if (name.toLowerCase() === 'set-cookie' && typeof value === 'string')
      lines.push(...value.split('\n'));
  }
  return lines;
}

export function framebusterCookies(api) {
  const cookies = api.cookies;
  const dnr = api.declarativeNetRequest;
  const registrations = new Set();

  async function storeOf(caller) {
    if (typeof caller !== 'number' || caller < 0) return undefined;
    const stores = await cookies.getAllCookieStores();
    return stores.find(({ tabIds }) => tabIds?.includes(caller))?.id;
  }

  async function jarOf({ origin, storeId }) {
    const host = origin.hostname;
    const paths = new Set(['/']);
    for (const domain of suffixes(host)) {
      for (const cookie of await cookies.getAll({ domain, storeId })) {
        if (domainMatches(cookie.domain, host) && cookie.path?.startsWith('/'))
          paths.add(cookie.path);
      }
    }
    const jar = [];
    for (const path of [...paths].sort((a, b) => a.length - b.length).slice(0, most)) {
      const sent = await cookies.getAll({ url: `${origin.origin}${path}`, storeId });
      if (sent.length) jar.push({ path, value: cookieHeader(sent) });
    }
    return jar;
  }

  function refresh(registration) {
    if (registration.queued) return registration.chain;
    registration.queued = true;
    registration.chain = registration.chain
      .then(async () => {
        registration.queued = false;
        if (!registration.live) return;
        const jar = await jarOf(registration);
        if (!registration.live) return;
        const addRules = cookieRules(registration.next, registration, jar);
        await dnr.updateSessionRules({ removeRuleIds: registration.ids, addRules });
        registration.ids = addRules.map(({ id }) => id);
      })
      .catch(() => undefined);
    return registration.chain;
  }

  function marks(registration, url) {
    return typeof url === 'string' && url.includes(`${registration.key}=${registration.token}`);
  }

  function owns(registration, details) {
    if (!registration.live || registration.storeId === undefined) return false;
    if (details.tabId !== registration.tabId) return false;
    if (!URL.canParse(details.url)) return false;
    const { protocol, hostname } = new URL(details.url);
    const { origin } = registration;
    if (protocol !== origin.protocol || hostname !== origin.hostname) return false;
    if (
      registration.frameId === undefined &&
      details.type === 'sub_frame' &&
      marks(registration, details.url)
    )
      registration.frameId = details.frameId;
    return registration.frameId !== undefined && details.frameId === registration.frameId;
  }

  function store(registration, details) {
    if (!owns(registration, details)) return;
    for (const line of setCookieLines(details)) {
      const cookie = setCookie(details.url, line);
      if (cookie)
        void cookies.set({ ...cookie, storeId: registration.storeId }).catch(() => undefined);
    }
  }

  cookies.onChanged.addListener(({ cookie }) => {
    if (cookie?.partitionKey) return;
    for (const registration of registrations) {
      if (registration.storeId === undefined || cookie?.storeId !== registration.storeId) continue;
      if (domainMatches(cookie.domain ?? '', registration.origin.hostname)) refresh(registration);
    }
  });

  api.webNavigation?.onBeforeNavigate.addListener((details) => {
    for (const registration of registrations) {
      if (registration.frameId !== undefined || details.tabId !== registration.tabId) continue;
      if (details.frameId !== 0 && marks(registration, details.url))
        registration.frameId = details.frameId;
    }
  });

  return {
    open({ token, key, initiator, tabId, caller, origin, panel, next }) {
      const registration = {
        token,
        key,
        initiator,
        tabId,
        origin: new URL(origin.origin),
        panel,
        next,
        ids: [],
        storeId: undefined,
        frameId: undefined,
        live: true,
        queued: false,
        chain: Promise.resolve(),
      };
      const heard = (details) => store(registration, details);
      api.webRequest.onHeadersReceived.addListener(heard, { urls: ['<all_urls>'], tabId }, [
        'responseHeaders',
        'extraHeaders',
      ]);
      registrations.add(registration);
      return {
        ready: storeOf(caller)
          .then((storeId) => {
            registration.storeId = storeId;
            return storeId === undefined ? undefined : refresh(registration);
          })
          .catch(() => undefined),
        release() {
          registration.live = false;
          registrations.delete(registration);
          api.webRequest.onHeadersReceived.removeListener(heard);
          registration.chain = registration.chain
            .then(() => {
              const removeRuleIds = registration.ids;
              registration.ids = [];
              return removeRuleIds.length ? dnr.updateSessionRules({ removeRuleIds }) : undefined;
            })
            .catch(() => undefined);
          return registration.chain;
        },
      };
    },
  };
}
