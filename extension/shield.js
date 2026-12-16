import { neverForward } from './command-scope.js';
import { guard as engine, frameContentProtected, frameProtected } from './guard.js';

export { initScriptPrefix } from './guard.js';

const ORIGIN_KEYS = new Set([
  'origin',
  'securityOrigin',
  'ownerOrigin',
  'issuerOrigin',
  'topLevelOrigin',
  'topLevelSite',
  'embeddedOrigin',
  'requestingOrigin',
  'scopeURL',
  'manifestId',
]);

const FREE_FORM = new Set([
  'expression',
  'arguments',
  'value',
  'headers',
  'postData',
  'functionDeclaration',
  'source',
  'text',
  'body',
  'data',
  'message',
]);

const BODY_METHODS = new Set([
  'Network.getResponseBody',
  'Network.searchInResponseBody',
  'Network.streamResourceContent',
  'Network.getResponseBodyForInterception',
  'Network.takeResponseBodyForInterceptionAsStream',
  'Network.getRequestPostData',
  'Network.replayXHR',
  'Fetch.getResponseBody',
  'Fetch.takeResponseBodyAsStream',
  'Audits.getEncodedResponse',
]);

const COOKIE_SETTERS = new Set([
  'Network.setCookie',
  'Network.setCookies',
  'Network.deleteCookies',
  'Storage.setCookies',
  'Page.deleteCookie',
]);

const COOKIE_READERS = new Set([
  'Network.getCookies',
  'Network.getAllCookies',
  'Storage.getCookies',
  'Page.getCookies',
]);

const OUTRIGHT = new Map([
  ['Page.setDocumentContent', 'unbound document replacement is not supported'],
  ['Runtime.runScript', 'script execution without a unique context binding is not supported'],
  [
    'Target.exposeDevToolsProtocol',
    'Target.exposeDevToolsProtocol would give a page the whole browser',
  ],
  [
    'Target.sendMessageToTarget',
    'Target.sendMessageToTarget is refused: attach with flatten: true instead',
  ],
  [
    'Target.attachToBrowserTarget',
    'Target.attachToBrowserTarget would give a page the whole browser',
  ],
  ['Target.setAutoAttach', 'Target.setAutoAttach is not supported: attach to each target'],
  ['Target.autoAttachRelated', 'Target.autoAttachRelated is not supported: attach to each target'],
  ['Tracing.start', "Tracing.start records every target, seven's included"],
  [
    'Network.loadNetworkResource',
    "Network.loadNetworkResource follows redirects the guard cannot see, into seven's pages too",
  ],
  ['Extensions.loadUnpacked', "Extensions.loadUnpacked can reach seven's origin"],
  ['Network.clearBrowserCookies', "Network.clearBrowserCookies would clear seven's cookies"],
  ['Storage.clearCookies', "Storage.clearCookies would clear seven's cookies"],
  ['Browser.resetPermissions', "Browser.resetPermissions would reset seven's permissions"],
  [
    'Security.setIgnoreCertificateErrors',
    "Security.setIgnoreCertificateErrors would weaken TLS for seven's tabs",
  ],
  [
    'Network.setRequestInterception',
    'Network.setRequestInterception is deprecated: intercept requests through Fetch instead',
  ],
  [
    'Network.continueInterceptedRequest',
    'Network.continueInterceptedRequest is deprecated: intercept requests through Fetch instead',
  ],
]);

export const COOKIES = engine.refusal('cookie.protectedWrite');
export const UNSEEN = engine.refusal('request.unseen');

const BROWSER_DOMAINS = ['Browser.', 'Target.', 'Tethering.', 'Tracing.'];

const PAGE_SESSION = new Set([
  'Browser.getVersion',
  'Target.activateTarget',
  'Target.attachToTarget',
  'Target.closeTarget',
  'Target.createTarget',
  'Target.detachFromTarget',
  'Target.getTargetInfo',
  'Target.getTargets',
  'Target.setAutoAttach',
  'Target.setDiscoverTargets',
]);

const CONTEXT_WIDE = new Set([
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

const SCOPE_EXACT = new Set(neverForward.filter((entry) => !entry.endsWith('.*')));
const SCOPE_DOMAINS = neverForward
  .filter((entry) => entry.endsWith('.*'))
  .map((entry) => entry.slice(0, -1));

function outOfScope(method) {
  return SCOPE_EXACT.has(method) || SCOPE_DOMAINS.some((domain) => method.startsWith(domain));
}

function pageRefused(method) {
  return (
    CONTEXT_WIDE.has(method) ||
    (!PAGE_SESSION.has(method) && BROWSER_DOMAINS.some((domain) => method.startsWith(domain)))
  );
}

export function refusedOutright(method, params, sessionId) {
  const reason = OUTRIGHT.get(method);
  if (reason && !(method === 'Target.setAutoAttach' && typeof sessionId === 'string'))
    return `slicc: refused: ${reason}`;
  if (
    (method === 'Browser.setPermission' || method === 'Browser.grantPermissions') &&
    typeof params?.origin !== 'string'
  ) {
    return "slicc: refused: browser-wide permissions would reach seven's origin";
  }
  if (method.startsWith('Fetch.') && typeof sessionId !== 'string') {
    return "slicc: refused: Fetch on the browser itself would intercept seven's requests; use a page session";
  }
  if (typeof sessionId === 'string' && pageRefused(method)) {
    return `slicc: refused: ${method} is not supported on a page session`;
  }
  if (outOfScope(method)) {
    return `slicc: refused: ${method} is not supported on this connection`;
  }
  return undefined;
}

export function bodyMethod(method) {
  return BODY_METHODS.has(method);
}

export function cookieSetter(method) {
  return COOKIE_SETTERS.has(method);
}

export function cookieReader(method) {
  return COOKIE_READERS.has(method);
}

export function urlProtected(guard, text, options = {}) {
  return typeof text === 'string' && guard.url(text, options);
}

export function errorUrlProtected(_guard, text) {
  return frameProtected({ url: 'chrome-error://chromewebdata/', unreachableUrl: text });
}

const SCHEME = /[a-z0-9+.-]/i;
const LETTER = /[a-z]/i;
const URL_END = /[\s"'<>`\u0000-\u001f]/;
const BOUNDARY = /[\s<>"'`=,;([{]/;
const ANCHORS = /(?:https?|wss?):[\\/]*|[\\/]{2,}/gi;
const ANCHOR = /(?:https?|wss?):|[\\/]{2}/i;
const IGNORED = /[\t\n\r]+/g;
const HAS_IGNORED = /[\t\n\r]/;
const JOINS = new Set([',', ';', '(', ')']);
const URL_CAP = 4096;
const HOST_CAP = 300;
const SEEN_CAP = 4096;
const AUTHORITY_END = /[\\/?#@]/g;
const TAIL = URL_CAP + 64;
const PIECE = 65536;
const NEXT_URL = /^(?:[a-z][a-z0-9+.-]*:)?[\\/]{2,}[^\\/]/i;
const ENCODED_KEYS = ['body', 'data', 'content', 'postData'];
export const KEY_COLLISION =
  'slicc: refused: two keys of this payload reduce to the same protected origin';
export const ENCODED = 'slicc: refused: an encoded payload names a protected url';
const WEB_SCHEMES = ['https', 'http', 'wss', 'ws'];
const URL_KEYS = ['url', 'unreachableUrl', 'userTypedURL'];
const TARGETS = new Set(['location', 'content-location', 'refresh', 'link']);

const AUTHORITY = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i;

function originOf(text) {
  try {
    const origin = new URL(text).origin;
    if (origin && origin !== 'null') return origin;
  } catch {}
  return AUTHORITY.exec(text)?.[0] ?? 'about:blank';
}

function slashed(text) {
  return text.replace(/\\/g, '/');
}

function normalized(text) {
  if (!HAS_IGNORED.test(text)) return { text, cuts: [], breaks: undefined };
  const parts = [];
  const cuts = [];
  let length = 0;
  let last = 0;
  IGNORED.lastIndex = 0;
  for (let found = IGNORED.exec(text); found; found = IGNORED.exec(text)) {
    parts.push(text.slice(last, found.index));
    length += found.index - last;
    last = found.index + found[0].length;
    cuts.push([length, last]);
  }
  parts.push(text.slice(last));
  return { text: parts.join(''), cuts, breaks: new Set(cuts.map(([at]) => at)) };
}

function original(n, at) {
  let low = 0;
  let high = n.cuts.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (n.cuts[mid][0] <= at) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found < 0 ? at : n.cuts[found][1] + at - n.cuts[found][0];
}

function originalEnd(n, end) {
  return end === 0 ? 0 : original(n, end - 1) + 1;
}

function schemeStarts(text, colon, breaks) {
  let start = colon;
  while (start > 0 && colon - start < 32 && SCHEME.test(text[start - 1])) start -= 1;
  while (start < colon && !LETTER.test(text[start])) start += 1;
  if (start === colon) return [];
  const out = [start];
  for (let at = start + 1; at < colon; at += 1) {
    if (breaks?.has(at) && LETTER.test(text[at])) out.push(at);
  }
  const scheme = text.slice(start, colon).toLowerCase();
  const inner = WEB_SCHEMES.find((w) => scheme.length > w.length && scheme.endsWith(w));
  if (inner !== undefined) out.push(colon - inner.length);
  return out;
}

function openings(text, at, anchor, breaks) {
  if (anchor[0] !== '/' && anchor[0] !== '\\') {
    return schemeStarts(text, at + anchor.indexOf(':'), breaks).map((start) => [start, '']);
  }
  if (text[at - 1] === ':') return schemeStarts(text, at - 1, breaks).map((start) => [start, '']);
  if (at > 0 && !BOUNDARY.test(text[at - 1]) && !breaks?.has(at)) return [];
  return [[at, 'https:']];
}

function stopFrom(text, from, breaks) {
  let end = from;
  while (end < text.length && !URL_END.test(text[end])) {
    if (end > from && breaks?.has(end) && NEXT_URL.test(text.slice(end, end + 40))) {
      return { at: end, join: false };
    }
    if (JOINS.has(text[end]) && NEXT_URL.test(text.slice(end + 1, end + 40))) {
      return { at: end, join: true };
    }
    end += 1;
  }
  return { at: end, join: false };
}

function urlEnd(memo, text, from, breaks) {
  if (!(memo.from <= from && from < memo.stop.at)) {
    memo.from = from;
    memo.stop = stopFrom(text, from, breaks);
  }
  const { at, join } = memo.stop;
  return join && text[at - 1] === ')' && at - 1 > from ? at - 1 : at;
}

function authorityEnd(memo, text, from) {
  if (memo.authority < from) {
    memo.ats = [];
    AUTHORITY_END.lastIndex = from;
    let found = AUTHORITY_END.exec(text);
    while (found && found[0] === '@') {
      memo.ats.push(found.index);
      found = AUTHORITY_END.exec(text);
    }
    memo.authority = found?.index ?? text.length;
  }
  return memo.authority;
}

function hostStart(memo, run, end) {
  let low = 0;
  let high = memo.ats.length - 1;
  let found = run - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (memo.ats[mid] < end) {
      found = Math.max(found, memo.ats[mid]);
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found + 1;
}

function judge(memo, url, isProtected) {
  const known = memo.seen.get(url);
  if (known !== undefined) return known;
  const hit = isProtected(url);
  if (memo.seen.size < SEEN_CAP) memo.seen.set(url, hit);
  return hit;
}

function urlAt(memo, text, found, breaks, isProtected) {
  const at = found.index;
  const run = at + found[0].length;
  const next = text[run];
  if (next === undefined || URL_END.test(next)) return undefined;
  const starts = openings(text, at, found[0], breaks);
  if (starts.length === 0) return undefined;
  const end = urlEnd(memo, text, run, breaks);
  const hostEnd = Math.min(end, authorityEnd(memo, text, run));
  const host = hostStart(memo, run, hostEnd);
  const pending = hostEnd === text.length ? memo.pending : undefined;
  if (pending?.start === -1) {
    pending.start = starts[0][0];
    pending.run = run;
  }
  const long = memo.work > memo.budget && hostEnd - host > HOST_CAP;
  if (long && pending) return undefined;
  for (const [start, prefix] of starts) {
    const scheme = prefix + slashed(text.slice(start, run));
    memo.work += run - start + hostEnd - host;
    if (!long && !judge(memo, scheme + text.slice(host, hostEnd), isProtected)) continue;
    return { start, end, url: prefix + slashed(text.slice(start, end)) };
  }
  return undefined;
}

function scan(n, isProtected, pending) {
  const out = [];
  const { text, breaks } = n;
  if (!ANCHOR.test(text)) return out;
  const memo = {
    from: -1,
    stop: { at: -1, join: false },
    authority: -1,
    ats: [],
    pending,
    work: 0,
    budget: 4 * text.length + 65536,
    seen: new Map(),
  };
  ANCHORS.lastIndex = 0;
  for (let found = ANCHORS.exec(text); found; found = ANCHORS.exec(text)) {
    const span = urlAt(memo, text, found, breaks, isProtected);
    if (!span) continue;
    out.push(span);
    ANCHORS.lastIndex = Math.max(span.end, ANCHORS.lastIndex);
  }
  return out;
}

function bare(span) {
  const origin = originOf(span.url);
  return span.url === origin || span.url === `${origin}/` ? undefined : origin;
}

export function redactText(text, isProtected) {
  if (typeof text !== 'string') return text;
  const n = normalized(text);
  let out = '';
  let last = 0;
  for (const span of scan(n, isProtected)) {
    const origin = bare(span);
    if (origin === undefined) continue;
    out += text.slice(last, original(n, span.start)) + origin;
    last = originalEnd(n, span.end);
  }
  return last === 0 ? text : out + text.slice(last);
}

export function namesProtectedUrl(text, isProtected) {
  return typeof text === 'string' && scan(normalized(text), isProtected).length > 0;
}

function tailOf(text) {
  return text
    .replace(IGNORED, '\n')
    .replace(/[\\/]{3,}/g, '//')
    .slice(-TAIL);
}

function carried(joined, text, pending) {
  if (pending.start === -1 || pending.start >= text.length - TAIL) return tailOf(joined);
  const scheme = text.slice(pending.start, pending.run).replace(/[\\/]{3,}/g, '//');
  return scheme + text.slice(Math.max(pending.run, text.length - URL_CAP));
}

export class UrlStream {
  constructor(isProtected) {
    this.isProtected = isProtected;
    this.head = '';
    this.named = false;
    this.refused = false;
  }

  push(chunk, isProtected = this.isProtected) {
    const head = this.head;
    const joined = head + chunk;
    const n = normalized(joined);
    let out = '';
    let last = head.length;
    let open = '';
    const pending = { start: -1, run: -1 };
    for (const span of scan(n, isProtected, pending)) {
      const start = original(n, span.start);
      const end = originalEnd(n, span.end);
      if (end === joined.length && joined.length - start > URL_CAP) open = originOf(span.url);
      const origin = bare(span);
      if (end <= head.length || origin === undefined) continue;
      this.named = true;
      out += joined.slice(last, Math.max(start, last)) + (start >= head.length ? origin : '');
      last = end;
    }
    this.head = open ? `${open}/` : carried(joined, n.text, pending);
    return last === head.length ? chunk : out + joined.slice(last);
  }

  pushEncoded(encoded) {
    const readOnly = (url) => this.isProtected(url, { readOnly: true });
    const clean = /[^A-Za-z0-9+/=]/.test(encoded) ? encoded.replace(/[\t\n\f\r ]+/g, '') : encoded;
    for (let at = 0; at < clean.length && !this.named; at += PIECE) {
      let piece;
      try {
        piece = atob(clean.slice(at, at + PIECE));
      } catch {
        this.named = true;
        return;
      }
      this.push(piece, readOnly);
    }
  }
}

export function encodedNamesProtected(encoded, isProtected) {
  const stream = new UrlStream(isProtected);
  stream.pushEncoded(encoded);
  return stream.named;
}

export function streamRead(stream, result) {
  if (stream.refused) throw new Error(ENCODED);
  if (typeof result?.data !== 'string') return result;
  if (result.base64Encoded !== true) {
    const data = stream.push(result.data);
    return data === result.data ? result : { ...result, data };
  }
  stream.pushEncoded(result.data);
  if (!stream.named) return result;
  stream.refused = true;
  throw new Error(ENCODED);
}

export class NetworkStreams {
  constructor(isProtected) {
    this.isProtected = isProtected;
    this.streams = new Map();
  }

  buffer(id, result) {
    if (!this.streams.has(id)) {
      if (!id || this.streams.size >= 500) throw new Error(ENCODED);
      this.streams.set(id, new UrlStream(this.isProtected));
    }
    this.read(id, result.bufferedData);
    return result;
  }

  read(id, data) {
    const stream = this.streams.get(id);
    if (!stream) throw new Error(ENCODED);
    streamRead(stream, { data, base64Encoded: true });
  }

  end(id) {
    this.streams.delete(id);
  }
}

function encodedNamed(value, isProtected, method) {
  const keys = value.base64Encoded === true ? [...ENCODED_KEYS] : [];
  if (method === 'Network.dataReceived') keys.push('data');
  if (method === 'Network.streamResourceContent') keys.push('bufferedData');
  if (method === 'Audits.getEncodedResponse') keys.push('body');
  if (
    (method === 'Network.webSocketFrameReceived' || method === 'Network.webSocketFrameSent') &&
    value.opcode === 2
  )
    keys.push('payloadData');
  return keys.some(
    (key) => typeof value[key] === 'string' && encodedNamesProtected(value[key], isProtected)
  );
}

function cleaned(target) {
  return target
    .replace(/[\t\n\r]/g, '')
    .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '')
    .replace(/^(['"])(.*)\1$/s, '$2');
}

function resolved(target, base) {
  try {
    return new URL(cleaned(target), base || 'https://slicc.invalid/').href;
  } catch {
    return '';
  }
}

function targetSpans(name, line) {
  const lower = name.toLowerCase();
  if (lower === 'link') {
    return [...line.matchAll(/<([^>]*)>/g)].map((m) => [m.index + 1, m.index + 1 + m[1].length]);
  }
  if (lower !== 'refresh') return [[line.length - line.trimStart().length, line.length]];
  const named = /url\s*=\s*/i.exec(line);
  if (named) return [[named.index + named[0].length, line.length]];
  const bare = /^[\s\d.]*[;,]\s*/.exec(line);
  return bare ? [[bare[0].length, line.length]] : [];
}

function redactLine(name, line, base, isProtected) {
  let out = '';
  let last = 0;
  let hit = false;
  for (const [start, end] of targetSpans(name, line)) {
    const url = resolved(line.slice(start, end), base);
    if (!url || !isProtected(url)) continue;
    hit = true;
    out += line.slice(last, start) + originOf(url);
    last = end;
  }
  return { text: last === 0 ? line : out + line.slice(last), hit };
}

function headerTarget(name, value, base, isProtected) {
  if (typeof name !== 'string' || typeof value !== 'string' || !TARGETS.has(name.toLowerCase())) {
    return { text: value, hit: false };
  }
  const lines = value.split('\n').map((line) => redactLine(name, line, base, isProtected));
  return { text: lines.map((l) => l.text).join('\n'), hit: lines.some((l) => l.hit) };
}

function headerNamed(name, value, base, isProtected) {
  return namesProtectedUrl(value, isProtected) || headerTarget(name, value, base, isProtected).hit;
}

export function redactHeaders(headers, base, isProtected) {
  if (Array.isArray(headers)) {
    let out = headers;
    headers.forEach((header, index) => {
      const next = headerTarget(header?.name, header?.value, base, isProtected).text;
      if (next === header?.value) return;
      if (out === headers) out = [...headers];
      out[index] = { ...header, value: next };
    });
    return out;
  }
  if (headers === null || typeof headers !== 'object') return headers;
  let out = headers;
  for (const [name, value] of Object.entries(headers)) {
    const next = headerTarget(name, value, base, isProtected).text;
    if (next === value) continue;
    if (out === headers) out = { ...headers };
    out[name] = next;
  }
  return out;
}

function textOrEmpty(value) {
  return typeof value === 'string' ? value : '';
}

function redactHeadersText(text, base, isProtected) {
  const parts = text.split(/(\r?\n)/);
  let changed = false;
  const out = parts.map((part) => {
    const found = /^([^:]+):(.*)$/s.exec(part);
    if (!found) return part;
    const next = headerTarget(found[1].trim(), found[2], base, isProtected).text;
    if (next === found[2]) return part;
    changed = true;
    return `${found[1]}:${next}`;
  });
  return changed ? out.join('') : text;
}

function urlNamed(text, isProtected) {
  return typeof text === 'string' && text !== '' && isProtected(text);
}

function nameSeedOrigin(value, isProtected) {
  for (const key of [
    'url',
    'unreachableUrl',
    'documentURL',
    'baseURL',
    'userTypedURL',
    'origin',
    'securityOrigin',
  ]) {
    const text = value[key];
    if (typeof text !== 'string' || text === '' || !urlNamed(text, isProtected)) continue;
    try {
      const parsed = new URL(text);
      if (parsed.origin !== 'null') return parsed.origin;
    } catch {}
  }
  return 'about:blank';
}

function errorDocumentHidden(value, isProtected) {
  return (
    ['url', 'securityOrigin', 'unreachableUrl'].some((key) => urlNamed(value[key], isProtected)) ||
    (typeof value.url === 'string' &&
      value.url.startsWith('chrome-error:') &&
      hostCarrier(value.name, isProtected))
  );
}

function documentUrlHidden(value, isProtected) {
  return ['documentURL', 'baseURL'].some((key) => urlNamed(value[key], isProtected));
}

function isFrameShape(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof value.id === 'string' &&
    (typeof value.loaderId === 'string' || typeof value.securityOrigin === 'string')
  );
}

function isTargetInfoShape(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof value.targetId === 'string' &&
    typeof value.type === 'string' &&
    typeof value.url === 'string'
  );
}

const FRAME_NAME_METHODS = new Set([
  'Page.frameNavigated',
  'Page.frameAttached',
  'Page.frameRequestedNavigation',
  'Page.frameStartedNavigating',
  'Page.getFrameTree',
  'Page.getResourceTree',
]);

const DOM_NAME_METHODS = new Set(['DOM.getDocument', 'DOM.describeNode', 'DOM.getFrameOwner']);

function dropAttributeName(attributes) {
  if (!Array.isArray(attributes)) return attributes;
  const next = [];
  for (let i = 0; i < attributes.length; i += 2) {
    if (attributes[i] === 'name') continue;
    next.push(attributes[i]);
    if (i + 1 < attributes.length) next.push(attributes[i + 1]);
  }
  return next;
}

function scrubFramesDeep(value, isProtected) {
  if (Array.isArray(value)) {
    let out = value;
    value.forEach((item, index) => {
      const next = scrubFramesDeep(item, isProtected);
      if (next === item) return;
      if (out === value) out = [...value];
      out[index] = next;
    });
    return out;
  }
  if (value === null || typeof value !== 'object') return value;
  let out = value;
  for (const [key, item] of Object.entries(value)) {
    if (item === null || typeof item !== 'object') continue;
    const next = scrubFramesDeep(item, isProtected);
    if (next === item) continue;
    if (out === value) out = { ...value };
    out[key] = next;
  }
  if (isFrameShape(out) && errorDocumentHidden(out, isProtected)) {
    if (out === value) out = { ...value };
    delete out.name;
    delete out.urlFragment;
  }
  return out;
}

function scrubTargetInfoTitle(info, isProtected) {
  const url = typeof info.url === 'string' ? info.url : '';
  const title = typeof info.title === 'string' ? info.title : '';
  if (title === '') return info;
  if (urlNamed(url, isProtected)) {
    return { ...info, title: nameSeedOrigin(info, isProtected) };
  }
  if (!url.startsWith('chrome-error:')) return info;
  if (!historyTitleMarked(title, isProtected)) return info;
  const seed = title.includes('://') ? title : `https://${title}/`;
  return { ...info, title: nameSeedOrigin({ url: seed }, isProtected) };
}

function scrubTargetInfoDeep(value, isProtected) {
  if (Array.isArray(value)) {
    let out = value;
    value.forEach((item, index) => {
      const next = scrubTargetInfoDeep(item, isProtected);
      if (next === item) return;
      if (out === value) out = [...value];
      out[index] = next;
    });
    return out;
  }
  if (value === null || typeof value !== 'object') return value;
  let out = value;
  for (const [key, item] of Object.entries(value)) {
    if (item === null || typeof item !== 'object') continue;
    const next = scrubTargetInfoDeep(item, isProtected);
    if (next === item) continue;
    if (out === value) out = { ...value };
    out[key] = next;
  }
  if (!isTargetInfoShape(out)) return out;
  const next = scrubTargetInfoTitle(out, isProtected);
  return next === out ? out : next;
}

function chromeErrorDocument(value) {
  return ['documentURL', 'baseURL', 'url'].some(
    (key) => typeof value[key] === 'string' && value[key].startsWith('chrome-error:')
  );
}

function hostCarrier(text, isProtected) {
  if (typeof text !== 'string' || text === '') return false;
  if (text.includes('://') || text.startsWith('//')) return isProtected(text);
  if (!/^[A-Za-z0-9.-]+$/.test(text) || !text.includes('.')) return false;
  return isProtected(`https://${text}/`);
}

function hostOrigin(text, isProtected) {
  const seed = text.includes('://') || text.startsWith('//') ? text : `https://${text}/`;
  return nameSeedOrigin({ url: seed }, isProtected);
}

function scrubHostInText(text, isProtected) {
  const out = redactText(text, isProtected);
  if (hostCarrier(out, isProtected) && !out.includes('://') && !out.startsWith('//')) {
    return hostOrigin(out, isProtected);
  }
  return out.replace(/\b([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\b/g, (token) => {
    if (hostCarrier(token, isProtected)) return hostOrigin(token, isProtected);
    return token;
  });
}

function scrubErrorDocumentAttributes(attributes, isProtected) {
  const next = [];
  for (let i = 0; i < attributes.length; i += 2) {
    const key = attributes[i];
    const val = i + 1 < attributes.length ? attributes[i + 1] : undefined;
    if (key === 'name' && hostCarrier(val, isProtected)) continue;
    next.push(hostCarrier(key, isProtected) ? hostOrigin(key, isProtected) : key);
    if (val === undefined) continue;
    if (hostCarrier(val, isProtected)) next.push(hostOrigin(val, isProtected));
    else if (typeof val === 'string') next.push(scrubHostInText(val, isProtected));
    else next.push(val);
  }
  return next;
}

function scrubOuterHtml(value, isProtected) {
  if (typeof value === 'string') return scrubHostInText(value, isProtected);
  if (Array.isArray(value)) {
    let out = value;
    value.forEach((item, index) => {
      const next = scrubOuterHtml(item, isProtected);
      if (next === item) return;
      if (out === value) out = [...value];
      out[index] = next;
    });
    return out;
  }
  if (value === null || typeof value !== 'object') return value;
  let out = value;
  for (const [key, item] of Object.entries(value)) {
    const next = scrubOuterHtml(item, isProtected);
    if (next === item) continue;
    if (out === value) out = { ...value };
    out[key] = next;
  }
  return out;
}

function scrubChromeErrorNodeValue(value, isProtected) {
  if (hostCarrier(value.nodeValue, isProtected)) {
    return { ...value, nodeValue: hostOrigin(value.nodeValue, isProtected) };
  }
  if (typeof value.nodeValue !== 'string') return value;
  const next = scrubHostInText(value.nodeValue, isProtected);
  return next === value.nodeValue ? value : { ...value, nodeValue: next };
}

function scrubChromeErrorDomTree(value, isProtected) {
  if (Array.isArray(value)) {
    let out = value;
    value.forEach((item, index) => {
      const next = scrubChromeErrorDomTree(item, isProtected);
      if (next === item) return;
      if (out === value) out = [...value];
      out[index] = next;
    });
    return out;
  }
  if (value === null || typeof value !== 'object') return value;
  let out = value;
  for (const [key, item] of Object.entries(value)) {
    if (key === 'attributes' || item === null || typeof item !== 'object') continue;
    const next = scrubChromeErrorDomTree(item, isProtected);
    if (next === item) continue;
    if (out === value) out = { ...value };
    out[key] = next;
  }
  if (Array.isArray(out.attributes)) {
    const next = scrubErrorDocumentAttributes(out.attributes, isProtected);
    if (next !== out.attributes) out = { ...out, attributes: next };
  }
  return scrubChromeErrorNodeValue(out, isProtected);
}

function scrubDomDocumentNames(value, isProtected) {
  if (Array.isArray(value)) {
    let out = value;
    value.forEach((item, index) => {
      const next = scrubDomDocumentNames(item, isProtected);
      if (next === item) return;
      if (out === value) out = [...value];
      out[index] = next;
    });
    return out;
  }
  if (value === null || typeof value !== 'object') return value;
  let out = value;
  for (const [key, item] of Object.entries(value)) {
    if (item === null || typeof item !== 'object') continue;
    const next = scrubDomDocumentNames(item, isProtected);
    if (next === item) continue;
    if (out === value) out = { ...value };
    out[key] = next;
  }
  if (documentUrlHidden(out, isProtected) && Array.isArray(out.attributes)) {
    if (out === value) out = { ...value };
    out.attributes = dropAttributeName(out.attributes);
  } else if (chromeErrorDocument(out)) {
    return scrubChromeErrorDomTree(out, isProtected);
  }
  return out;
}

function scrubWindowOpen(value, isProtected) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const url = typeof value.url === 'string' ? value.url : '';
  if (
    !urlNamed(url, isProtected) &&
    !(
      url.startsWith('chrome-error:') &&
      [value.windowName, value.title].some((name) => hostCarrier(name, isProtected))
    )
  )
    return value;
  const out = { ...value };
  delete out.windowName;
  if (typeof out.title === 'string' && out.title !== '')
    out.title = nameSeedOrigin(value, isProtected);
  return out;
}

function scrubDownload(value, isProtected) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const url = typeof value.url === 'string' ? value.url : '';
  if (
    !urlNamed(url, isProtected) &&
    !(url.startsWith('chrome-error:') && hostCarrier(value.suggestedFilename, isProtected))
  )
    return value;
  return { ...value, suggestedFilename: '' };
}

function scrubExecutionContext(value, isProtected) {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    value.context === null ||
    typeof value.context !== 'object'
  )
    return value;
  const origin = value.context.origin;
  if (typeof origin !== 'string' || origin === '' || !urlNamed(origin, isProtected)) return value;
  const next = { ...value.context };
  delete next.name;
  return { ...value, context: next };
}

function scrubKnownNameShapes(value, isProtected, method) {
  if (typeof method !== 'string' || method === '') return value;
  if (FRAME_NAME_METHODS.has(method)) return scrubFramesDeep(value, isProtected);
  if (method === 'Page.windowOpen') return scrubWindowOpen(value, isProtected);
  if (method === 'Page.downloadWillBegin') return scrubDownload(value, isProtected);
  if (DOM_NAME_METHODS.has(method)) return scrubDomDocumentNames(value, isProtected);
  if (method === 'DOM.getOuterHTML') return scrubOuterHtml(value, isProtected);
  if (method.startsWith('Target.')) return scrubTargetInfoDeep(value, isProtected);
  if (method === 'Runtime.executionContextCreated')
    return scrubExecutionContext(value, isProtected);
  return value;
}

function historyTitleMarked(title, isProtected) {
  if (typeof title !== 'string' || title === '') return false;
  if (title.includes('://') || title.startsWith('//')) return isProtected(title);
  if (!/^[A-Za-z0-9.-]+$/.test(title) || !title.includes('.')) return false;
  return isProtected(`https://${title}/`);
}

export function redactHistory(result, isProtected) {
  const entries = result?.entries;
  if (!Array.isArray(entries)) return;
  result.entries = entries.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const url = typeof entry.url === 'string' ? entry.url : '';
    const typed = typeof entry.userTypedURL === 'string' ? entry.userTypedURL : '';
    const title = typeof entry.title === 'string' ? entry.title : '';
    const marked =
      urlNamed(url, isProtected) ||
      urlNamed(typed, isProtected) ||
      historyTitleMarked(title, isProtected);
    if (!marked) return entry;
    const seed = urlNamed(url, isProtected)
      ? url
      : urlNamed(typed, isProtected)
        ? typed
        : title.includes('://')
          ? title
          : `https://${title}/`;
    let origin = 'about:blank';
    try {
      const parsed = new URL(seed);
      if (parsed.origin !== 'null') origin = parsed.origin;
    } catch {}
    return { ...entry, url: origin, userTypedURL: origin, title: origin };
  });
}

function withHeaders(value, isProtected) {
  let out = value;
  if (Array.isArray(value.responseHeaders)) {
    const base = typeof value.request?.url === 'string' ? value.request.url : '';
    const next = redactHeaders(value.responseHeaders, base, isProtected);
    if (next !== value.responseHeaders) out = { ...out, responseHeaders: next };
  }
  const base = typeof value.url === 'string' ? value.url : '';
  if (value.headers && typeof value.headers === 'object') {
    const next = redactHeaders(value.headers, base, isProtected);
    if (next !== value.headers) out = { ...out, headers: next };
  }
  if (typeof value.headersText === 'string') {
    const next = redactHeadersText(value.headersText, base, isProtected);
    if (next !== value.headersText) out = { ...out, headersText: next };
  }
  return out;
}

function redactKeys(source, isProtected) {
  const keys = Object.keys(source);
  const renamed = keys.map((key) => redactText(key, isProtected));
  if (renamed.every((key, index) => key === keys[index])) return source;
  if (new Set(renamed).size !== renamed.length) throw new Error(KEY_COLLISION);
  return Object.fromEntries(keys.map((key, index) => [renamed[index], source[key]]));
}

function redactDeep(value, isProtected, method) {
  if (typeof value === 'string') return redactText(value, isProtected);
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    let out = value;
    value.forEach((item, index) => {
      const next = redactDeep(item, isProtected, method);
      if (next === item) return;
      if (out === value) out = [...value];
      out[index] = next;
    });
    return out;
  }
  if (encodedNamed(value, isProtected, method)) throw new Error(ENCODED);
  const source = withHeaders(value, isProtected);
  let out = redactKeys(source, isProtected);
  const keyed = out;
  for (const [key, item] of Object.entries(keyed)) {
    const next = redactDeep(item, isProtected, method);
    if (next === item) continue;
    if (out === source || out === keyed) out = { ...keyed };
    out[key] = next;
  }
  if ('urlFragment' in value && URL_KEYS.some((k) => urlNamed(value[k], isProtected))) {
    if (out === value) out = { ...value };
    delete out.urlFragment;
  }
  return out;
}

export function redactProtected(value, isProtected, method) {
  return scrubKnownNameShapes(redactDeep(value, isProtected, method), isProtected, method);
}

export function headersNameProtected(headers, isProtected, base = '') {
  if (Array.isArray(headers)) {
    return headers.some((header) => headerNamed(header?.name, header?.value, base, isProtected));
  }
  if (headers === null || typeof headers !== 'object') return false;
  return Object.entries(headers).some(([name, value]) =>
    headerNamed(name, value, base, isProtected)
  );
}

export function responseNamesProtected(method, params, isProtected) {
  const response = params?.response;
  const redirect = params?.redirectResponse;
  if (headersNameProtected(response?.headers, isProtected, response?.url)) return true;
  if (headersNameProtected(redirect?.headers, isProtected, redirect?.url)) return true;
  if (!method.endsWith('responseReceivedExtraInfo')) return false;
  return (
    headersNameProtected(params.headers, isProtected) ||
    namesProtectedUrl(params.headersText, isProtected) ||
    redactHeadersText(textOrEmpty(params.headersText), '', isProtected) !==
      textOrEmpty(params.headersText)
  );
}

export function binaryHeadersNameProtected(binary, isProtected) {
  if (typeof binary !== 'string' || binary === '') return false;
  try {
    return namesProtectedUrl(atob(binary), isProtected);
  } catch {
    return true;
  }
}

export function treeNamesProtected(tree, errorOnly = false) {
  const pending = [tree];
  while (pending.length > 0) {
    const node = pending.pop();
    const frame = node?.frame;
    if (frame && (!errorOnly || frame.unreachableUrl) && frameContentProtected(frame)) return true;
    if (Array.isArray(node?.childFrames)) pending.push(...node.childFrames);
  }
  return false;
}

function storageNamed(guard, key, item) {
  if (ORIGIN_KEYS.has(key) && urlProtected(guard, item, { readOnly: true })) return true;
  if ((key === 'storageKey' || key === 'storageKeys') && guard.storageKey(item)) return true;
  return key === 'cacheId' && guard.storageKey(item.split('|')[0] ?? '');
}

function storageFields(value) {
  const absent =
    value.storageKey === '' &&
    typeof value.securityOrigin === 'string' &&
    value.securityOrigin !== '' &&
    'isLocalStorage' in value;
  const fields = Object.entries(value);
  return absent ? fields.filter(([key]) => key !== 'storageKey') : fields;
}

export function namesProtectedStorage(guard, value) {
  if (Array.isArray(value)) return value.some((item) => namesProtectedStorage(guard, item));
  if (value === null || typeof value !== 'object') return false;
  return storageFields(value).some(([key, item]) => {
    if (FREE_FORM.has(key)) return false;
    if (typeof item === 'string') return storageNamed(guard, key, item);
    if (key === 'storageKeys' && Array.isArray(item)) {
      return item.some((k) => typeof k === 'string' && guard.storageKey(k));
    }
    return namesProtectedStorage(guard, item);
  });
}

function hostOf(text) {
  try {
    return new URL(text).hostname;
  } catch {
    return '';
  }
}

function siteProtected(guard, site) {
  if (urlProtected(guard, site)) return true;
  const host = hostOf(site);
  return host !== '' && guard.cookieDomain(host);
}

function cookieProtected(guard, cookie) {
  if (cookie === null || typeof cookie !== 'object') return false;
  if (
    typeof cookie.domain === 'string' &&
    cookie.domain !== '' &&
    guard.cookieDomain(cookie.domain)
  ) {
    return true;
  }
  if (typeof cookie.url === 'string' && siteProtected(guard, cookie.url)) return true;
  const key = cookie.partitionKey;
  if (typeof key === 'string') return siteProtected(guard, key);
  if (key && typeof key.topLevelSite === 'string') return siteProtected(guard, key.topLevelSite);
  return false;
}

export function cookieRefused(guard, params) {
  const p = params ?? {};
  if (Array.isArray(p.cookies)) return p.cookies.some((cookie) => cookieProtected(guard, cookie));
  return cookieProtected(guard, p);
}

export function cookieUrlUnparseable(guard, params) {
  const p = params ?? {};
  const urls = [
    ...(Array.isArray(p.urls) ? p.urls : []),
    p.url,
    ...(Array.isArray(p.cookies) ? p.cookies.map((cookie) => cookie?.url) : []),
  ];
  return urls.some((url) => typeof url === 'string' && guard.unparseable(url));
}

export function dropProtectedCookies(guard, result) {
  if (!result || !Array.isArray(result.cookies)) return result;
  return { ...result, cookies: result.cookies.filter((cookie) => !cookieProtected(guard, cookie)) };
}

export function stripProtectedCookies(guard, params) {
  if (!params || typeof params !== 'object') return params;
  let out = params;
  for (const key of ['associatedCookies', 'blockedCookies', 'exemptedCookies']) {
    if (!Array.isArray(out[key])) continue;
    out = {
      ...out,
      [key]: out[key].filter((item) => !cookieProtected(guard, item?.cookie ?? item)),
    };
  }
  if (Array.isArray(out.cookies)) {
    out = { ...out, cookies: out.cookies.filter((cookie) => !cookieProtected(guard, cookie)) };
  }
  return out;
}

const SET_COOKIE = /^set-cookie$/i;
const CACHED = ['fromDiskCache', 'fromServiceWorker', 'fromPrefetchCache', 'fromEarlyHints'];

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key === undefined ? undefined : String(headers[key]);
}

export function hopOf(redirect) {
  if (CACHED.some((key) => redirect?.[key] === true)) return 'done';
  return { status: redirect?.status, location: headerValue(redirect?.headers, 'location') };
}

export function hopMatches(hop, params) {
  if (hop === null || typeof hop !== 'object') return false;
  return (
    params.statusCode === hop.status && headerValue(params.headers, 'location') === hop.location
  );
}

function textWithoutSetCookie(text) {
  const out = [];
  let dropping = false;
  for (const line of text.split(/(?<=\n)/)) {
    if (/^set-cookie\s*:/i.test(line)) dropping = true;
    else if (!/^[ \t]/.test(line)) dropping = false;
    if (!dropping) out.push(line);
  }
  return out.join('');
}

export function withoutCookieHeaders(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return headers;
  if (!Object.keys(headers).some((k) => /^cookie$/i.test(k))) return headers;
  return Object.fromEntries(Object.entries(headers).filter(([key]) => !/^cookie$/i.test(key)));
}

export function withoutSetCookie(params) {
  let out = params;
  const headers = params.headers;
  if (
    headers &&
    typeof headers === 'object' &&
    Object.keys(headers).some((k) => SET_COOKIE.test(k))
  ) {
    const kept = Object.entries(headers).filter(([key]) => !SET_COOKIE.test(key));
    out = { ...out, headers: Object.fromEntries(kept) };
  }
  if (typeof params.headersText === 'string') {
    const text = textWithoutSetCookie(params.headersText);
    if (text !== params.headersText) out = { ...out, headersText: text };
  }
  return out;
}

export function requestKey(params) {
  if (typeof params?.requestId === 'string') return params.requestId;
  if (typeof params?.interceptionId === 'string') return params.interceptionId;
  return undefined;
}

export function requestUrl(params) {
  const u = params?.request?.url ?? params?.response?.url ?? params?.url;
  return typeof u === 'string' ? u : '';
}

const HOST_END = '/?#:';

function zoneMachines(rules) {
  return [
    ...rules.hosts.map((host) => ({ name: host.toLowerCase(), skip: null })),
    ...(rules.zones ?? []).map((zone) => ({
      name: zone.domain.toLowerCase(),
      skip: zone.unprotectedLabels ?? [],
    })),
  ];
}

function zoneStart(machines) {
  return ['U', ...machines.map((m, i) => (m.skip ? `L${i}:` : `D${i}:0`))];
}

const SCHEME_STEPS = {
  S: (c) => (c === '/' ? [] : c === ':' ? ['C1'] : ['S']),
  C1: (c) => (c === '/' ? ['C2'] : c === ':' ? ['C1'] : ['S']),
};

function endStep(m, kind, c) {
  if (HOST_END.includes(c)) return ['A'];
  return kind === 'E' && c === '.' ? [`T${m}:`] : [];
}

function labelStep(m, machine, label, c) {
  if (c === '.') return label !== '#' && machine.skip.includes(label) ? [] : [`D${m}:0`];
  const next = label === '#' ? '#' : label + c;
  const known = next !== '#' && machine.skip.some((s) => s.startsWith(next));
  return [`L${m}:${known ? next : '#'}`];
}

function nameStep(m, machine, k, c) {
  if (machine.name[k] !== c) return [];
  return [k + 1 === machine.name.length ? `E${m}:` : `D${m}:${k + 1}`];
}

function hostStep(machines, state, c) {
  const at = state.indexOf(':');
  const m = Number(state.slice(1, at));
  const rest = state.slice(at + 1);
  const kind = state[0];
  if (kind === 'E' || kind === 'T') return endStep(m, kind, c);
  if (c === ':') return ['U'];
  if (HOST_END.includes(c)) return [];
  if (kind === 'L') return labelStep(m, machines[m], rest, c);
  return nameStep(m, machines[m], Number(rest), c);
}

function zoneStep(machines, state, c) {
  if (state === 'A') return ['A'];
  if (SCHEME_STEPS[state]) return SCHEME_STEPS[state](c);
  if (state === 'C2') return c === '/' ? zoneStart(machines) : [];
  if (c === '@') return zoneStart(machines);
  if (state === 'U') return '/?#'.includes(c) ? [] : ['U'];
  return hostStep(machines, state, c);
}

function globTokens(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && i + 1 < text.length) out.push({ c: text[++i] });
    else if (c === '*' || c === '?') out.push({ wild: c });
    else out.push({ c });
  }
  return out;
}

function zoneAlphabet(machines) {
  const used = new Set(machines.flatMap((m) => [...m.name, ...(m.skip ?? []).join('')]));
  const other = [...'qxzjkw_0123456789'].find((c) => !used.has(c)) ?? '_';
  return [...new Set([...used, '.', '@', ':', '/', '?', '#', other])];
}

function tokenMoves(machines, alphabet, token, i, state) {
  if (token.c !== undefined) return zoneStep(machines, state, token.c).map((next) => [i + 1, next]);
  const to = token.wild === '*' ? i : i + 1;
  const moves = alphabet.flatMap((c) => zoneStep(machines, state, c).map((next) => [to, next]));
  return token.wild === '*' ? [[i + 1, state], ...moves] : moves;
}

const hostComplete = (state) => state[0] === 'E' || state[0] === 'T';

export const PATTERN_LIMIT = 4096;
export const PATTERN_BUDGET = 200000;
export const PATTERN_UNANALYSABLE =
  'slicc: refused: Fetch pattern is too large or complex to check against protected origins';

export function patternReachesProtectedHost(rules, pattern, budget = PATTERN_BUDGET) {
  const machines = zoneMachines(rules);
  if (machines.length === 0) return false;
  const tokens = globTokens(pattern.toLowerCase());
  const alphabet = zoneAlphabet(machines);
  const seen = new Set(['0|S']);
  const queue = [[0, 'S']];
  while (queue.length > 0) {
    const [i, state] = queue.pop();
    if (state === 'A' || (i === tokens.length && hostComplete(state))) return true;
    if (i === tokens.length) continue;
    for (const [j, next] of tokenMoves(machines, alphabet, tokens[i], i, state)) {
      const key = `${j}|${next}`;
      if (seen.has(key)) continue;
      if (seen.size >= budget) throw new Error(PATTERN_UNANALYSABLE);
      seen.add(key);
      queue.push([j, next]);
    }
  }
  return false;
}

function namesProtectedName(rules, text) {
  const lower = text.toLowerCase();
  const plain = lower.replace(/\\(.)/g, '$1');
  return zoneMachines(rules).some((m) => lower.includes(m.name) || plain.includes(m.name));
}

const PATTERN_AUTHORITY_END = '/\\?#';
const patternAuthorityEnd = (token) =>
  token.c !== undefined && PATTERN_AUTHORITY_END.includes(token.c);

function literalOrigin(text) {
  const tokens = globTokens(text);
  const at = tokens.findIndex(
    (t, i) => t.c === ':' && tokens[i + 1]?.c === '/' && tokens[i + 2]?.c === '/'
  );
  if (at < 1) return null;
  const scheme = tokens.slice(0, at);
  let end = at + 3;
  while (end < tokens.length && !patternAuthorityEnd(tokens[end])) end++;
  const authority = tokens.slice(at + 3, end);
  if (authority.length === 0 || authority.some((t) => t.wild)) return null;
  const host = authority.map((t) => t.c).join('');
  const schemes = scheme.some((t) => t.wild)
    ? ['https', 'http']
    : [scheme.map((t) => t.c).join('')];
  const urls = schemes.map((s) => `${s}://${host}/`);
  return urls.every((url) => URL.canParse(url)) ? urls : null;
}

export function patternProtected(guard, rules, pattern) {
  const text = typeof pattern?.urlPattern === 'string' ? pattern.urlPattern : '*';
  if (text.length > PATTERN_LIMIT) throw new Error(PATTERN_UNANALYSABLE);
  const lower = text.toLowerCase();
  if (rules.domains.some((d) => lower.includes(d))) return true;
  const literal = literalOrigin(text);
  if (literal) return literal.some((url) => urlProtected(guard, url, { readOnly: true }));
  if (namesProtectedName(rules, text) && patternReachesProtectedHost(rules, text)) return true;
  const concrete = text.replace(/\\(.)/g, '$1').replace(/\*/g, '').replace(/\?/g, 'a');
  return urlProtected(guard, concrete, { readOnly: true });
}

function globRegExp(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\' && i + 1 < pattern.length) {
      out += pattern[++i].replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    } else if (c === '*') {
      out += '.*';
    } else if (c === '?') {
      out += '.';
    } else {
      out += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`, 's');
}

export function patternMatches(pattern, paused) {
  const stage = pattern.requestStage ?? 'Request';
  const atResponse =
    paused.responseStatusCode !== undefined || paused.responseErrorReason !== undefined;
  if ((stage === 'Response') !== atResponse) return false;
  if (pattern.resourceType && pattern.resourceType !== paused.resourceType) return false;
  return globRegExp(pattern.urlPattern ?? '*').test(requestUrl(paused));
}

export const ABOUT_OTHER = 'slicc: refused: about: urls other than about:blank do not open';
export const ABOUT_STUCK = 'slicc: refused: the page did not open about:blank itself';
export const ABOUT_WORLD = 'slicc-navigate';
export const ABOUT_WRAPPED =
  'slicc: refused: view-source and other wrappers of about: urls do not open';

export function wrapsAbout(url, inner) {
  let text = url;
  for (let depth = 0; depth < 8; depth++) {
    if (typeof text !== 'string' || !URL.canParse(text)) return false;
    const parsed = new URL(text);
    const scheme = parsed.protocol.slice(0, -1);
    if (scheme === 'about') return depth > 0;
    if (!inner.includes(scheme)) return false;
    text = parsed.href.slice(parsed.protocol.length);
  }
  return true;
}

export function aboutUrl(url) {
  if (typeof url !== 'string' || !URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  if (parsed.protocol !== 'about:') return undefined;
  return parsed;
}

export function frameIn(tree, frameId) {
  const pending = [tree];
  while (pending.length > 0) {
    const node = pending.pop();
    const frame = node?.frame;
    if (frame && (frameId ? frame.id === frameId : !frame.parentId)) return frame;
    if (Array.isArray(node?.childFrames)) pending.push(...node.childFrames);
  }
  return undefined;
}

export function sameDocument(current, next) {
  return next.includes('#') && current.split('#')[0] === next.split('#')[0];
}

export function assignExpression(url) {
  return `location.assign(${JSON.stringify(url)})`;
}

export const WORLD = engine.refusal('world.foreign');
export const UNSEEN_CONTEXT = engine.refusal('world.unavailable');
export const PROFILED = engine.refusal('world.profile');
export const RESERVED_WORLD = 'slicc: refused: that world name is reserved for the guard';

const PROFILED_DOMAINS = ['Debugger.', 'DOMDebugger.', 'Profiler.', 'HeapProfiler.'];
const OBJECT_KEY = /^(objectId|\w+ObjectId)$/;
const OPAQUE_KEYS = new Set(['value', 'unserializableValue', 'expression', 'functionDeclaration']);

export function extensionOrigin(origin) {
  return typeof origin === 'string' && engine.extensionFrame(origin);
}

export function profiled(method) {
  return PROFILED_DOMAINS.some((domain) => method.startsWith(domain));
}

export function objectContext(objectId) {
  const found = /^-?\d+\.(-?\d+)\.-?\d+$/.exec(objectId);
  return found ? Number(found[1]) : undefined;
}

export function selectors(value, out = [], depth = 0) {
  if (depth > 16) {
    out.push({ kind: 'deep' });
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) selectors(item, out, depth + 1);
    return out;
  }
  if (value === null || typeof value !== 'object') return out;
  for (const [key, item] of Object.entries(value)) {
    if (OPAQUE_KEYS.has(key)) continue;
    if ((key === 'contextId' || key === 'executionContextId') && typeof item === 'number') {
      out.push({ kind: 'id', value: item });
    } else if (key === 'uniqueContextId' || key === 'executionContextUniqueId') {
      out.push({ kind: 'unique', value: item });
    } else if (OBJECT_KEY.test(key)) {
      out.push({ kind: 'object', value: item });
    } else if (key === 'executionContextName') {
      out.push({ kind: 'name', value: item });
    } else if (item !== null && typeof item === 'object') {
      selectors(item, out, depth + 1);
    }
  }
  return out;
}

export class Worlds {
  constructor() {
    this.ids = new Map();
    this.uniques = new Map();
    this.names = new Set();
    this.handles = new Map();
    this.pending = new Map();
    this.foreign = false;
  }

  get foreign() {
    return this.foreignSeen || this.pending.size > 0;
  }

  set foreign(value) {
    this.foreignSeen = value;
  }

  forgetPending(id) {
    const prior = this.pending.get(id)?.prior;
    if (!this.pending.delete(id)) return false;
    if (prior) this.ids.set(id, prior);
    else this.ids.delete(id);
    return true;
  }

  pendingSelector(key, value) {
    return [...this.pending.values()].some(({ context }) => context[key] === value);
  }

  learn(value, depth = 0) {
    if (depth > 16 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) this.learn(item, depth + 1);
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      if (OBJECT_KEY.test(key) && typeof item === 'string') {
        this.handles.delete(item);
        this.handles.set(item, true);
        if (this.handles.size > 50000) this.handles.delete(this.handles.keys().next().value);
      } else {
        this.learn(item, depth + 1);
      }
    }
  }

  hideable(context, mainFrameId, protectedOrigin) {
    const aux = context?.auxData ?? {};
    const origin = typeof context?.origin === 'string' ? context.origin : '';
    if (aux.isDefault !== true && context?.name === ABOUT_WORLD) return 'ours';
    if (aux.isDefault !== true && (engine.foreignWorld(origin) || protectedOrigin(origin))) {
      return 'foreign';
    }
    if (aux.isDefault === true && protectedOrigin(origin) && aux.frameId !== mainFrameId) {
      return 'foreign';
    }
    return undefined;
  }

  add(context, kind) {
    this.forgetPending(context?.id);
    const before = this.ids.get(context?.id);
    const unique = context?.uniqueId;
    const canReplace =
      before?.retired === true &&
      context.auxData?.isDefault === true &&
      typeof unique === 'string' &&
      unique !== '' &&
      this.uniques.get(unique) !== true;
    if (kind === 'pending') {
      if (
        typeof context.id === 'number' &&
        (!before?.hidden || canReplace) &&
        this.uniques.get(context.uniqueId) !== true
      ) {
        const latched = !this.foreign;
        const entry = { context, hidden: true, prior: canReplace ? before : undefined };
        this.ids.set(context.id, entry);
        this.pending.set(context.id, entry);
        return latched;
      }
      kind = 'foreign';
    }
    const hidden = kind !== undefined;
    if (typeof context?.id === 'number') {
      this.ids.set(context.id, {
        hidden: hidden || before?.hidden === true || this.uniques.get(unique) === true,
        replacing: !hidden && canReplace,
        context,
      });
    }
    if (typeof context?.uniqueId === 'string') {
      this.uniques.set(context.uniqueId, hidden || this.uniques.get(context.uniqueId) === true);
    }
    if (hidden && typeof context?.name === 'string') this.names.add(context.name);
    const latched = kind === 'foreign' && !this.foreign;
    if (kind === 'foreign') this.foreign = true;
    return latched;
  }

  seen(id) {
    if (typeof id !== 'number' || this.ids.has(id)) return;
    this.ids.set(id, { hidden: false, context: undefined });
  }

  remove(id) {
    if (this.forgetPending(id)) return true;
    const entry = this.ids.get(id);
    if (entry?.hidden) {
      this.ids.set(id, { hidden: true, retired: true });
      return true;
    }
    this.ids.delete(id);
    return false;
  }

  clear() {
    for (const id of this.ids.keys()) this.remove(id);
  }

  visible() {
    return [...this.ids.entries()]
      .filter(([, entry]) => !entry.hidden && entry.context)
      .sort(([a], [b]) => a - b)
      .map(([, entry]) => entry.context);
  }

  bindingContexts() {
    return [...this.ids.values()]
      .map((entry) => entry.context)
      .filter(
        (context) =>
          typeof context?.uniqueId === 'string' &&
          !this.pending.has(context.id) &&
          this.uniques.get(context.uniqueId) === false
      );
  }

  named(name) {
    return typeof name === 'string' && (this.names.has(name) || this.pendingSelector('name', name));
  }

  verdict(selector) {
    if (selector.kind === 'deep') return UNSEEN_CONTEXT;
    if (selector.kind === 'name') {
      return this.named(selector.value) ? WORLD : undefined;
    }
    const id = selector.value;
    if (selector.kind === 'unique') {
      if (typeof id === 'string' && this.pendingSelector('uniqueId', id)) return WORLD;
      if (typeof id !== 'string' || !this.uniques.has(id)) return UNSEEN_CONTEXT;
      return this.uniques.get(id) ? WORLD : undefined;
    }
    if (selector.kind === 'object') {
      const context = typeof id === 'string' ? objectContext(id) : undefined;
      if (this.ids.get(context)?.hidden) return WORLD;
      return typeof id === 'string' && this.handles.has(id) ? undefined : UNSEEN_CONTEXT;
    }
    const entry = typeof id === 'number' ? this.ids.get(id) : undefined;
    if (!entry) return UNSEEN_CONTEXT;
    return entry.hidden ? WORLD : undefined;
  }

  refusal(params) {
    for (const selector of selectors(params)) {
      const reason = this.verdict(selector);
      if (reason) return reason;
    }
    return undefined;
  }

  hides(params) {
    return selectors(params).some((selector) => {
      if (selector.kind === 'deep') return true;
      if (selector.kind === 'name') return false;
      return this.verdict(selector) === WORLD;
    });
  }
}

export class DocumentBindings {
  constructor() {
    this.frames = new Map();
    this.contexts = new Map();
    this.handles = new Map();
    this.backends = new Map();
    this.namespaces = new Map();
    this.proven = new Set();
  }

  remember(tree) {
    const pending = [tree];
    while (pending.length) {
      const node = pending.pop();
      this.frame(node?.frame);
      if (Array.isArray(node?.childFrames)) pending.push(...node.childFrames);
    }
  }

  frame(frame) {
    if (typeof frame?.id === 'string' && typeof frame.loaderId === 'string') {
      this.frames.set(frame.id, { frameId: frame.id, loaderId: frame.loaderId });
    }
  }

  context(context) {
    const document = this.frames.get(context?.auxData?.frameId);
    if (document && typeof context?.id === 'number') {
      this.contexts.set(context.id, { ...document, uniqueId: context.uniqueId });
    }
  }

  current(document, tree) {
    if (!document) return false;
    return frameIn(tree, document.frameId)?.loaderId === document.loaderId;
  }

  key(key, value) {
    if (key === 'searchId' && typeof value === 'string') return `search:${value}`;
    if (OBJECT_KEY.test(key) && typeof value === 'string') return `object:${value}`;
    if (NODE_KEY.test(key) && typeof value === 'number') {
      return `${key.startsWith('backend') ? 'backend' : 'node'}:${value}`;
    }
    return undefined;
  }

  namespace(objectId) {
    return typeof objectId === 'string' ? /^(-?\d+\.-?\d+)\.-?\d+$/.exec(objectId)?.[1] : undefined;
  }

  proof(context, objectId) {
    const document = this.contexts.get(context.id);
    const namespace = this.namespace(objectId);
    if (!document || !namespace || typeof context.uniqueId !== 'string') return false;
    this.namespaces.set(namespace, document);
    this.proven.add(context.uniqueId);
    return true;
  }

  learn(value, document, depth = 0) {
    if (depth > 32 || !value || typeof value !== 'object') return;
    if (typeof value.nodeId === 'number' && typeof value.backendNodeId === 'number') {
      this.backends.set(value.nodeId, value.backendNodeId);
    }
    for (const [key, item] of Object.entries(value)) {
      if (key === 'value' && typeof value.type === 'string') continue;
      const values = Array.isArray(item) ? item : [item];
      for (const entry of values) {
        const handle = this.key(key, entry);
        if (handle) {
          const owner = handle.startsWith('object:')
            ? this.namespaces.get(this.namespace(entry))
            : document;
          this.handles.set(handle, owner);
          if (this.handles.size > 50000) this.handles.delete(this.handles.keys().next().value);
        } else {
          this.learn(entry, document, depth + 1);
        }
      }
    }
  }

  event(params, mainFrameId) {
    const context = this.contexts.get(params.executionContextId ?? params.context?.id);
    const parent = this.handles.get(`node:${params.parentId ?? params.parentNodeId}`);
    this.learn(params, context ?? parent ?? this.frames.get(params.frameId ?? mainFrameId));
  }

  scopeContext(key, item, tree) {
    if (key === 'contextId' || key === 'executionContextId') {
      if (!this.current(this.contexts.get(item), tree)) throw new Error(UNSEEN_CONTEXT);
    }
    if (key === 'uniqueContextId' || key === 'executionContextUniqueId') {
      const document = [...this.contexts.values()].find((entry) => entry.uniqueId === item);
      if (!this.current(document, tree)) throw new Error(UNSEEN_CONTEXT);
    }
  }

  scope(params, tree) {
    for (const [key, value] of Object.entries(params)) {
      const values = Array.isArray(value) ? value : [value];
      for (const item of values) {
        this.scopeContext(key, item, tree);
        if (key === 'arguments' && item?.objectId) this.scope({ objectId: item.objectId }, tree);
        const handle = this.key(key, item);
        const document =
          handle?.startsWith('object:') && this.handles.has(handle)
            ? this.namespaces.get(this.namespace(item))
            : this.handles.get(handle);
        if (handle && !this.current(document, tree)) {
          throw new Error(UNSEEN_CONTEXT);
        }
      }
    }
  }

  bind(method, params, visible, tree, mainFrameId) {
    this.scope(params, tree);
    if (
      params.nodeId !== undefined &&
      [
        'DOM.describeNode',
        'DOM.getOuterHTML',
        'DOM.resolveNode',
        'DOM.focus',
        'DOM.scrollIntoViewIfNeeded',
        'DOM.getBoxModel',
        'DOM.getContentQuads',
        'DOM.setFileInputFiles',
      ].includes(method)
    ) {
      const backendNodeId = this.backends.get(params.nodeId);
      if (backendNodeId !== undefined) {
        const { nodeId, ...rest } = params;
        params = { ...rest, backendNodeId };
      }
    }
    const root = frameIn(tree);
    const owner = Object.entries(params)
      .flatMap(([key, value]) => {
        const values = Array.isArray(value) ? value : [value];
        return values.map((entry) => this.handles.get(this.key(key, entry)));
      })
      .find(Boolean);
    let document = owner ?? (root && { frameId: root.id, loaderId: root.loaderId });
    if (params.objectId) document = this.namespaces.get(this.namespace(params.objectId));
    const keyed = method === 'Runtime.evaluate' || method === 'Runtime.callFunctionOn';
    const numbered = [
      'Runtime.compileScript',
      'Runtime.runScript',
      'Runtime.globalLexicalScopeNames',
    ].includes(method);
    if ((!keyed && !numbered) || (method === 'Runtime.callFunctionOn' && params.objectId)) {
      return { params, document };
    }
    const id = params.contextId ?? params.executionContextId;
    const unique = params.uniqueContextId;
    const context = [...visible].reverse().find((entry) => {
      if (id !== undefined && entry.id !== id) return false;
      if (unique !== undefined && entry.uniqueId !== unique) return false;
      if (
        id === undefined &&
        unique === undefined &&
        !(entry.auxData?.isDefault && entry.auxData.frameId === mainFrameId)
      )
        return false;
      return this.current(this.contexts.get(entry.id), tree);
    });
    if (!context || typeof context.uniqueId !== 'string') throw new Error(UNSEEN_CONTEXT);
    document = this.contexts.get(context.id);
    const { contextId, executionContextId, uniqueContextId, ...rest } = params;
    return {
      document,
      params: keyed
        ? { ...rest, uniqueContextId: context.uniqueId }
        : { ...rest, executionContextId: context.id },
    };
  }
}

export const EXTENSION_FRAME = engine.refusal('extension.transport');

export function foreignFrame(error) {
  return /chrome-extension:\/\/ URL of different extension/i.test(String(error?.message ?? error));
}

export function scopedBinding(params) {
  if (params.executionContextId !== undefined || params.executionContextName !== undefined) {
    return params;
  }
  return { ...params, executionContextName: '' };
}

export const UNWATCHED =
  "slicc: refused: the guard couldn't start watching this tab's execution contexts, so it doesn't attach";
export const UNANSWERED =
  "slicc: refused: this tab's page isn't answering, so the guard couldn't check its frames; a dialog may be waiting in the tab";

const SEALED_DOMAINS = [
  'DOM.',
  'DOMSnapshot.',
  'Accessibility.',
  'CSS.',
  'Overlay.',
  'DOMDebugger.',
  'LayerTree.',
  'Animation.',
];
const NODE_KEY = /^(?:backendDOMN|[a-z]+N|n)odeIds?$/;
const NODE_EVENT_KEYS = ['nodeId', 'parentId', 'parentNodeId', 'insertionPointId', 'hostId'];
export const DEEP = 'slicc: refused: that reply nests too deeply to check for protected frames';
const WHOLE_PAGE = new Set(['DOM.performSearch', 'DOMSnapshot.getSnapshot']);

const REALM_EVENTS = new Set([
  'Runtime.consoleAPICalled',
  'Runtime.exceptionThrown',
  'Runtime.bindingCalled',
  'Runtime.inspectRequested',
]);

export function realmEventId(method, params) {
  if (REALM_EVENTS.has(method))
    return (
      (method === 'Runtime.exceptionThrown'
        ? params.exceptionDetails?.executionContextId
        : params.executionContextId) ?? null
    );
}

const REALM_READS = new Set([
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
  'Runtime.getProperties',
  'Runtime.getExceptionDetails',
  'Runtime.compileScript',
  'Runtime.globalLexicalScopeNames',
  'Runtime.queryObjects',
  'Runtime.runScript',
  'Runtime.awaitPromise',
  ...REALM_EVENTS,
]);

export function inheritedDocument(frame) {
  return !frame.url || inheritsParentDocument(frame.url);
}

export function needsOrigin(frame) {
  return inheritedDocument(frame) && (!frame.securityOrigin || frame.securityOrigin === '://');
}

export function missingInheritedOrigin(frame) {
  return inheritedDocument(frame) && !frame.securityOrigin;
}

export async function resolveFrameOrigins(tree, readOrigin, observe) {
  const pending = [...(Array.isArray(tree?.childFrames) ? tree.childFrames : [])];
  while (pending.length > 0) {
    const node = pending.pop();
    const frame = node?.frame;
    if (!frame || typeof frame.id !== 'string') continue;
    if (needsOrigin(frame)) {
      const origin = await readOrigin(frame.id, frame);
      if (origin) frame.securityOrigin = origin;
    }
    observe?.(frame);
    if (Array.isArray(node.childFrames)) pending.push(...node.childFrames);
  }
}

export function contentResult(method) {
  return (
    sealedRead(method) ||
    method.startsWith('DOM.') ||
    method.startsWith('CSS.') ||
    method.startsWith('Accessibility.') ||
    method.startsWith('Runtime.') ||
    method === 'Page.captureSnapshot' ||
    method === 'Page.getResourceContent' ||
    method === 'Page.searchInResource' ||
    method === 'Page.captureScreenshot' ||
    method === 'Page.printToPDF' ||
    method === 'Page.getFrameTree' ||
    method === 'Page.getResourceTree' ||
    method === 'Page.getNavigationHistory' ||
    method === 'Debugger.getScriptSource' ||
    method === 'Network.getResponseBody' ||
    method === 'Network.getRequestPostData' ||
    method === 'Network.getResponseBodyForInterception' ||
    method === 'Network.streamResourceContent' ||
    method === 'IO.read' ||
    method === 'IO.resolveBlob' ||
    method === 'Fetch.getResponseBody' ||
    method === 'Fetch.takeResponseBodyAsStream'
  );
}

export const UNSETTLED = 'slicc: refused: navigation not settled, retry';

const FRAME_CHANGES = new Set([
  'DOM.documentUpdated',
  'Network.loadingFailed',
  'Page.backForwardCacheNotUsed',
  'Page.documentOpened',
  'Page.domContentEventFired',
  'Page.lifecycleEvent',
  'Page.loadEventFired',
  'Page.navigatedWithinDocument',
  'Runtime.executionContextCreated',
  'Runtime.executionContextDestroyed',
  'Runtime.executionContextsCleared',
]);

export function invalidates(method, params) {
  return (
    FRAME_CHANGES.has(method) ||
    ['Page.frame', 'Target.', 'Inspector.'].some((prefix) => method.startsWith(prefix)) ||
    (['Network.', 'Fetch.'].some((prefix) => method.startsWith(prefix)) &&
      (params?.type === 'Document' || params?.resourceType === 'Document'))
  );
}

export function blobOrigin(url, isProtected) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'blob:' || !/^https?:\/\/./.test(parsed.origin)) return undefined;
  if (isProtected(url) || isProtected(parsed.origin)) return undefined;
  return parsed.origin;
}

export function inheritsParentDocument(url) {
  return typeof url === 'string' && engine.inheriting(url);
}

export function blobChildUrlProtected(url, isProtected) {
  if (typeof url !== 'string' || url === '') return false;
  if (url.startsWith('blob:')) return blobOrigin(url, isProtected) === undefined;
  return isProtected(url);
}

export function blobTreeProtected(tree, withheld) {
  const pending = Array.isArray(tree?.childFrames) ? [...tree.childFrames] : [];
  while (pending.length > 0) {
    const node = pending.pop();
    const frame = node?.frame;
    if (frame && (withheld?.(frame) || frameContentProtected(frame))) return true;
    if (Array.isArray(node?.childFrames)) pending.push(...node.childFrames);
  }
  return false;
}

export function framesKey(frames) {
  if (!frames.some((frame) => frame?.frameId === 0)) return undefined;
  const rows = [];
  for (const frame of frames) {
    if (typeof frame?.documentId !== 'string' || !frame.documentId) return undefined;
    rows.push(
      JSON.stringify([
        frame.frameId,
        frame.parentFrameId,
        frame.documentId,
        frame.parentDocumentId,
        frame.documentLifecycle,
        frame.frameType,
        frame.processId,
        frame.url,
        frame.errorOccurred,
      ])
    );
  }
  return JSON.stringify(rows.sort());
}

export function errorPageRead(method) {
  return (
    (contentResult(method) && !bodyMethod(method) && method !== 'Page.getNavigationHistory') ||
    method.startsWith('Input.') ||
    method === 'Page.createIsolatedWorld' ||
    method === 'Page.startScreencast' ||
    method === 'Page.screencastFrame' ||
    method === 'Page.startScreenRecording'
  );
}

export function sealedRead(method) {
  return REALM_READS.has(method) || SEALED_DOMAINS.some((domain) => method.startsWith(domain));
}

export function wholePage(method) {
  return WHOLE_PAGE.has(method) || REALM_READS.has(method);
}

const SHEET_SCOPES = new Map([
  ...['CSS.enable', 'CSS.disable', 'CSS.startRuleUsageTracking', 'CSS.getLonghandProperties'].map(
    (method) => [method, 'open']
  ),
  ...['CSS.stopRuleUsageTracking', 'CSS.takeCoverageDelta', 'CSS.getMediaQueries'].map((method) => [
    method,
    'list',
  ]),
  ['CSS.createStyleSheet', 'frame'],
  ...[
    'CSS.computedStyleUpdated',
    'CSS.forcePositionTryOption',
    'CSS.forcePseudoState',
    'CSS.forceStartingStyle',
    'CSS.getAnimatedStylesForNode',
    'CSS.getBackgroundColors',
    'CSS.getComputedStyleForNode',
    'CSS.getInlineStylesForNode',
    'CSS.getLayersForNode',
    'CSS.getMatchedStylesForNode',
    'CSS.getPlatformFontsForNode',
    'CSS.resolveValues',
    'CSS.setEffectivePropertyValueForNode',
    'CSS.trackComputedStyleUpdatesForNode',
  ].map((method) => [method, 'node']),
  ...[
    'CSS.addRule',
    'CSS.collectClassNames',
    'CSS.getLocationForSelector',
    'CSS.getStyleSheetText',
    'CSS.setContainerQueryConditionText',
    'CSS.setContainerQueryText',
    'CSS.setKeyframeKey',
    'CSS.setMediaText',
    'CSS.setNavigationText',
    'CSS.setPropertyRulePropertyName',
    'CSS.setRuleSelector',
    'CSS.setScopeText',
    'CSS.setStyleSheetText',
    'CSS.setStyleTexts',
    'CSS.setSupportsText',
    'CSS.styleSheetAdded',
    'CSS.styleSheetChanged',
    'CSS.styleSheetRemoved',
  ].map((method) => [method, 'sheet']),
]);

const SHEET_LISTS = {
  'CSS.stopRuleUsageTracking': 'ruleUsage',
  'CSS.takeCoverageDelta': 'coverage',
  'CSS.getMediaQueries': 'medias',
};

export function sheetScope(method) {
  return SHEET_SCOPES.get(method);
}

export function sheetIds(params) {
  const edits = Array.isArray(params?.edits) ? params.edits : [];
  return [
    params?.styleSheetId,
    params?.header?.styleSheetId,
    ...edits.map((edit) => edit?.styleSheetId),
  ].filter((id) => id !== undefined);
}

export function sheetList(method, result, shown) {
  const key = SHEET_LISTS[method];
  if (!Array.isArray(result?.[key])) return result;
  return { ...result, [key]: result[key].filter((entry) => shown(entry?.styleSheetId)) };
}

export function sheetMentions(value, withheld, depth = 0) {
  if (depth > 1000) throw new Error(DEEP);
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => sheetMentions(item, withheld, depth + 1));
  if (withheld(value.styleSheetId)) return true;
  return Object.values(value).some((item) => sheetMentions(item, withheld, depth + 1));
}

export class Sheets {
  constructor() {
    this.owners = new Map();
    this.commits = new Map();
  }

  observe(method, params, documents, named) {
    const frame = params?.frame;
    if (method === 'Page.frameNavigated' && typeof frame?.id === 'string') {
      this.commits.delete(frame.id);
      this.commits.set(frame.id, frame.loaderId);
      if (this.commits.size > 5000) this.commits.delete(this.commits.keys().next().value);
    }
    const header = params?.header;
    if (
      method !== 'CSS.styleSheetAdded' ||
      typeof header?.styleSheetId !== 'string' ||
      typeof header.frameId !== 'string'
    )
      return;
    const loaderId = this.commits.has(header.frameId)
      ? this.commits.get(header.frameId)
      : documents.frames.get(header.frameId)?.loaderId;
    this.owners.delete(header.styleSheetId);
    this.owners.set(header.styleSheetId, {
      frameId: header.frameId,
      loaderId,
      named: named(header),
    });
    if (this.owners.size > 20000) this.owners.delete(this.owners.keys().next().value);
  }

  shown(id, loaders, frameId) {
    const owner = typeof id === 'string' ? this.owners.get(id) : undefined;
    return (
      typeof owner?.loaderId === 'string' &&
      owner.loaderId !== '' &&
      !owner.named &&
      (frameId === undefined || frameId === owner.frameId) &&
      loaders.get(owner.frameId) === owner.loaderId
    );
  }

  withheld(id, loaders) {
    return typeof id === 'string' && this.owners.has(id) && !this.shown(id, loaders);
  }
}

export function frameLoaders(tree, hidden) {
  const loaders = new Map();
  const pending = [tree];
  while (pending.length > 0) {
    const node = pending.pop();
    const frame = node?.frame;
    if (!frame || typeof frame.id !== 'string') continue;
    if (typeof frame.loaderId === 'string' && frame.loaderId && !hidden(frame))
      loaders.set(frame.id, frame.loaderId);
    for (const child of Array.isArray(node.childFrames) ? node.childFrames : []) {
      pending.push(child);
    }
  }
  return loaders;
}

export function frameSets(tree, hidden) {
  const visible = new Set();
  const sealed = new Set();
  const pending = [[tree, true]];
  while (pending.length > 0) {
    const [node, top] = pending.pop();
    const frame = node?.frame;
    if (!frame || typeof frame.id !== 'string') continue;
    const shut = !top && hidden(frame);
    (shut ? sealed : visible).add(frame.id);
    for (const child of Array.isArray(node.childFrames) ? node.childFrames : []) {
      pending.push([child, false]);
    }
  }
  return { visible, sealed };
}

export function sealedNodes(snapshot, visible) {
  const strings = Array.isArray(snapshot?.strings) ? snapshot.strings : [];
  const documents = Array.isArray(snapshot?.documents) ? snapshot.documents : [];
  const nodes = new Set();
  documents.forEach((doc) => {
    if (visible.has(strings[doc?.frameId])) return;
    for (const id of doc?.nodes?.backendNodeId ?? []) nodes.add(id);
  });
  return nodes;
}

export function nodeSelectors(params) {
  const out = { backend: [], dom: [], objects: [] };
  for (const [key, value] of Object.entries(params ?? {})) {
    if (key === 'objectId' && typeof value === 'string') out.objects.push(value);
    if (key === 'nodeForPropertySyntaxValidation' && typeof value === 'number') out.dom.push(value);
    if (!NODE_KEY.test(key)) continue;
    const list = (Array.isArray(value) ? value : [value]).filter((id) => typeof id === 'number');
    out[key.startsWith('backend') ? 'backend' : 'dom'].push(...list);
  }
  return out;
}

export function boundIds(node, out = [], depth = 0) {
  if (depth > 1000) throw new Error(DEEP);
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) boundIds(item, out, depth + 1);
    return out;
  }
  if (typeof node.nodeId === 'number' && node.nodeId > 0) out.push(node.nodeId);
  for (const value of Object.values(node)) boundIds(value, out, depth + 1);
  return out;
}

function sealedItem(item, seal) {
  if (item === null || typeof item !== 'object') return false;
  if (seal.nodes.has(item.backendNodeId) || seal.nodes.has(item.backendDOMNodeId)) return true;
  return typeof item.nodeId === 'string' && seal.sealed.has(item.frameId);
}

function pruneList(list, seal, cut) {
  const gone = new Set();
  let kept = list.filter((item) => {
    if (!sealedItem(item, seal)) return true;
    if (item.nodeId !== undefined) gone.add(item.nodeId);
    boundIds(item, cut);
    return false;
  });
  for (let grew = true; grew; ) {
    grew = false;
    kept = kept.filter((item) => {
      if (!gone.has(item?.parentId)) return true;
      if (item.nodeId !== undefined) gone.add(item.nodeId);
      boundIds(item, cut);
      grew = true;
      return false;
    });
  }
  return kept;
}

export function pruneSealed(value, seal, cut = [], depth = 0) {
  if (depth > 1000) throw new Error(DEEP);
  if (value === null || typeof value !== 'object') return cut;
  if (Array.isArray(value)) {
    for (const item of value) pruneSealed(item, seal, cut, depth + 1);
    return cut;
  }
  const inner = value.contentDocument;
  if (
    inner &&
    (seal.nodes.has(inner.backendNodeId) ||
      typeof value.frameId !== 'string' ||
      !seal.visible.has(value.frameId))
  ) {
    boundIds(inner, cut);
    delete value.contentDocument;
  }
  for (const [key, item] of Object.entries(value)) {
    if (sealedItem(item, seal)) {
      boundIds(item, cut);
      delete value[key];
      continue;
    }
    if (Array.isArray(item)) value[key] = pruneList(item, seal, cut);
    pruneSealed(value[key], seal, cut, depth + 1);
  }
  return cut;
}

export function sealedEvent(params, cut) {
  return NODE_EVENT_KEYS.some((key) => cut.has(params?.[key]));
}

const RARE_STRINGS = [
  'shadowRootType',
  'textValue',
  'inputValue',
  'pseudoType',
  'pseudoIdentifier',
  'currentSourceURL',
  'originURL',
];
const DOCUMENT_STRINGS = [
  'documentURL',
  'title',
  'baseURL',
  'contentLanguage',
  'encodingName',
  'publicId',
  'systemId',
  'frameId',
];

export function pruneSnapshot(snapshot, visible) {
  const strings = Array.isArray(snapshot?.strings) ? snapshot.strings : [];
  const documents = Array.isArray(snapshot?.documents) ? snapshot.documents : [];
  const index = new Map();
  documents.forEach((doc, at) => {
    if (visible.has(strings[doc?.frameId])) index.set(at, index.size);
  });
  const fresh = [];
  const seen = new Map();
  const str = (at) => {
    if (typeof at !== 'number' || at < 0) return at;
    if (!seen.has(at)) {
      seen.set(at, fresh.length);
      fresh.push(typeof strings[at] === 'string' ? strings[at] : '');
    }
    return seen.get(at);
  };
  const all = (list) => (Array.isArray(list) ? list.map(str) : list);
  const nested = (list) => (Array.isArray(list) ? list.map(all) : list);
  const kept = documents
    .filter((_, at) => index.has(at))
    .map((doc) => {
      const out = { ...doc };
      for (const key of DOCUMENT_STRINGS) out[key] = str(doc[key]);
      const nodes = { ...(doc.nodes ?? {}) };
      nodes.nodeName = all(nodes.nodeName);
      nodes.nodeValue = all(nodes.nodeValue);
      nodes.attributes = nested(nodes.attributes);
      for (const key of RARE_STRINGS) {
        if (nodes[key]) nodes[key] = { ...nodes[key], value: all(nodes[key].value) };
      }
      const content = nodes.contentDocumentIndex;
      if (content) {
        const pairs = (content.index ?? [])
          .map((node, at) => [node, index.get(content.value?.[at])])
          .filter(([, target]) => target !== undefined);
        nodes.contentDocumentIndex = {
          index: pairs.map(([node]) => node),
          value: pairs.map(([, target]) => target),
        };
      }
      out.nodes = nodes;
      if (doc.layout) {
        out.layout = {
          ...doc.layout,
          styles: nested(doc.layout.styles),
          text: all(doc.layout.text),
          blendedBackgroundColors: all(doc.layout.blendedBackgroundColors),
        };
      }
      return out;
    });
  return { ...snapshot, documents: kept, strings: fresh };
}
