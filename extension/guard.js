import { engine } from './protected.mjs';

const core = engine();
const failure = core.refusal('engine.failure');
const decisions = Object.fromEntries(
  Object.entries(core).map(([name, decide]) => [
    name,
    (...args) => {
      try {
        return decide(...args);
      } catch (cause) {
        throw new Error(failure, { cause });
      }
    },
  ])
);
export const guard = { ...decisions, storageKey: (key) => decisions.storageKey(key).protected };

export function initScriptPrefix(rules) {
  const domains = JSON.stringify(rules.domains);
  const hosts = JSON.stringify(rules.hosts);
  const configured = rules.zones ?? [];
  const zones = JSON.stringify(configured.map((z) => [`.${z.domain}`, z.unprotectedLabels ?? []]));
  const any = JSON.stringify(rules.anySchemes.map((s) => `${s}:`));
  const privileged = JSON.stringify(rules.protectedSchemes.map((s) => `${s}:`));
  const exceptions = JSON.stringify(rules.schemeExceptions);
  const web = JSON.stringify(rules.schemes.map((s) => `${s}:`));
  return (
    `if ((function () { var p = location.protocol; if (${any}.indexOf(p) >= 0) return true; ` +
    `function named(n) { return ${hosts}.indexOf(n) >= 0 || ${domains}.some(function (d) { return n === d || n.slice(-d.length - 1) === "." + d; }) || ` +
    `${zones}.some(function (z) { var l = n.slice(0, n.length - z[0].length); return n.slice(-z[0].length) === z[0] && l.indexOf(".") < 0 && z[1].indexOf(l) < 0; }); } ` +
    `if (${privileged}.indexOf(p) >= 0 && ${exceptions}.indexOf(p + "//" + location.hostname.toLowerCase()) < 0) return true; ` +
    'try { var o = new URL(self.origin), s = o.protocol, oh = o.hostname.toLowerCase().replace(/\\.$/, ""); ' +
    `if (${any}.indexOf(s) >= 0) return true; ` +
    `if (${privileged}.indexOf(s) >= 0 && ${exceptions}.indexOf(s + "//" + oh) < 0) return true; ` +
    `if (${web}.indexOf(s) >= 0 && named(oh)) return true; ` +
    '} catch (e) {} ' +
    'var h = ("" + (document.domain || location.hostname || "")).toLowerCase(); ' +
    'if (h.slice(-1) === ".") h = h.slice(0, -1); if (h === "") return false; ' +
    'return named(h); ' +
    `})()) { throw ${JSON.stringify(rules.refusal)}; }\n`
  );
}

export function frameProtected(frame, contextOrigin) {
  return (
    decisions.frameClass({
      url: frame.url ?? '',
      type: frame.type,
      securityOrigin: frame.securityOrigin,
      unreachableURL: frame.unreachableUrl,
      contextOrigin,
    }).protected || heldFailure(frame)
  );
}

export function frameAccessProtected(frame) {
  if (frame.url !== 'chrome-error://chromewebdata/') return frameProtected(frame);
  return frameProtected({ ...frame, unreachableUrl: undefined }) || heldFailure(frame);
}

export function frameContentProtected(frame) {
  if (frame.originRead === 'failed' && guard.inheriting(frame.url ?? '')) return true;
  if (frameProtected(frame)) return true;
  return typeof frame.unreachableUrl === 'string' && guard.url(frame.unreachableUrl);
}

export function matchingFailure(tab, failed) {
  return (
    typeof tab?.url === 'string' &&
    typeof failed === 'string' &&
    !!failed &&
    tab.url.split('#')[0] === failed.split('#')[0]
  );
}

export function errorView(tab) {
  return {
    ...tab,
    url: 'chrome-error://chromewebdata/',
    title: '',
    pendingUrl: matchingFailure({ url: tab.pendingUrl }, tab.url) ? '' : tab.pendingUrl,
  };
}

export function originContentMethod(method) {
  return (
    ['DOM.', 'DOMSnapshot.', 'Accessibility.', 'CSS.', 'Input.', 'Fetch.'].some((domain) =>
      method.startsWith(domain)
    ) ||
    /^(?:Runtime\.(?:evaluate|callFunctionOn|runScript|getProperties|compileScript|awaitPromise)|Network\.(?:.*Cookies?|loadNetworkResource)|Storage\..*Cookies|Page\.(?:capture.*|printToPDF|startScreencast|createIsolatedWorld|getResource.*|searchInResource))$/.test(
      method
    )
  );
}

export function errorContentMethod(method, failedUrl) {
  if (method === 'Fetch.enable' || method === 'Fetch.disable')
    return heldFailure({ unreachableUrl: failedUrl });
  return originContentMethod(method);
}

export function nativeRootProtected(rows) {
  return (
    Array.isArray(rows) &&
    rows.some(
      (row) =>
        row?.frameId === 0 &&
        (!row.documentLifecycle || row.documentLifecycle === 'active') &&
        row.errorOccurred &&
        frameAccessProtected({ url: 'chrome-error://chromewebdata/', unreachableUrl: row.url })
    )
  );
}

function signInMarked(text) {
  let current = text;
  for (let round = 0; ; round += 1) {
    const lower = current.toLowerCase();
    if (['redirect_uri=', 'client_id=', '/auth/callback'].some((marker) => lower.includes(marker)))
      return true;
    let next;
    try {
      next = decodeURIComponent(current);
    } catch {
      return true;
    }
    if (next === current) return false;
    if (round === 8) return true;
    current = next;
  }
}

export function heldFailure(frame) {
  const text = frame.unreachableUrl;
  if (typeof text !== 'string') return false;
  return signInMarked(text) || (URL.canParse(text) && signInMarked(new URL(text).href));
}
