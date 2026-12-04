import type { CDPPayload } from '@slicc/shared-ts';
import {
  confirmRecovery,
  errorContentMethod,
  errorView,
  frameAccessProtected,
  frameContentProtected,
  frameProtected,
  guard,
  holdSetupEvent,
  initScriptPrefix,
  lockSetup,
  nativeRootProtected,
  needsSetupHistory,
  orderedSetupEvent,
  originContentMethod,
  releaseSetupEvent,
  sealedContentEvent,
  sealedEventParams,
  sealedFailedUrl,
  sealedInfo,
  sealedMetadata,
  sealedPayload,
  sealedSetup,
  setupDialog,
  setupLocked,
  withholdSetupEvent,
} from '../../extension/guard.js';
import {
  boundIds,
  frameSets,
  inheritedDocument,
  needsOrigin,
  nodeSelectors,
  pruneSealed,
  pruneSnapshot,
  resolveFrameOrigins,
  type Seal,
  sealedEvent,
  sealedNodes,
  sealedRead,
  wholePage,
} from './cdp-frames.js';
import { Wake } from './cdp-wake.js';
import {
  ABOUT_WORLD,
  extensionOrigin,
  PROFILED,
  profiled,
  RESERVED_WORLD,
  scopedBinding,
  UNSEEN_CONTEXT,
  WORLD,
  type WorldKind,
  Worlds,
} from './cdp-worlds.js';
import {
  isProtectedCookieDomain,
  isProtectedStorageKey,
  isProtectedTarget,
  isProtectedTargetType,
  isProtectedUrl,
  isUnparseableUrl,
  PROTECTED_RULES,
  refuseUnparseableDestination,
} from './protected-origins.js';

const ERROR_PAGE = 'chrome-error://chromewebdata/';
const BROWSER_LEVEL = new Set([
  'Browser.getVersion',
  'Browser.getBrowserCommandLine',
  'Browser.getHistograms',
  'Browser.getHistogram',
  'Browser.getWindowForTarget',
  'Browser.getWindowBounds',
  'Browser.setWindowBounds',
  'Browser.setDockTile',
  'Target.getTargets',
  'Target.getBrowserContexts',
  'Target.setDiscoverTargets',
]);

function unfragmented(url: string): string {
  const at = url.indexOf('#');
  return at < 0 ? url : url.slice(0, at);
}

function contentResult(method: string): boolean {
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

function errorPageRead(method: string): boolean {
  return (
    (contentResult(method) &&
      !BODY_METHODS.has(method) &&
      method !== 'Page.getNavigationHistory') ||
    method.startsWith('Input.') ||
    method === 'Page.createIsolatedWorld' ||
    method === 'Page.startScreencast' ||
    method === 'Page.screencastFrame' ||
    method === 'Page.startScreenRecording'
  );
}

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

export function invalidates(method: string, params: CDPPayload | undefined): boolean {
  return (
    FRAME_CHANGES.has(method) ||
    ['Page.frame', 'Target.', 'Inspector.'].some((prefix) => method.startsWith(prefix)) ||
    (['Network.', 'Fetch.'].some((prefix) => method.startsWith(prefix)) &&
      (params?.['type'] === 'Document' || params?.['resourceType'] === 'Document'))
  );
}

export function blobOrigin(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'blob:' || !/^https?:\/\/./.test(parsed.origin)) return undefined;
  if (urlProtected(url) || urlProtected(parsed.origin)) return undefined;
  return parsed.origin;
}

export function inheritsParentDocument(url: unknown): boolean {
  return typeof url === 'string' && guard.inheriting(url);
}

export function blobChildUrlProtected(url: unknown): boolean {
  if (typeof url !== 'string' || url === '') return false;
  if (url.startsWith('blob:')) return blobOrigin(url) === undefined;
  return urlProtected(url);
}

export function blobTreeProtected(
  tree: unknown,
  withheld?: (frame: CDPPayload) => boolean
): boolean {
  const root = isObj(tree) ? tree : {};
  const pending: unknown[] = Array.isArray(root['childFrames']) ? [...root['childFrames']] : [];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!isObj(node)) continue;
    const frame = isObj(node['frame']) ? node['frame'] : {};
    if (frameContentProtected(frame) || withheld?.(frame)) return true;
    if (Array.isArray(node['childFrames'])) pending.push(...node['childFrames']);
  }
  return false;
}

export function framesKey(frames: unknown[]): string | undefined {
  if (!frames.some((frame) => isObj(frame) && frame['frameId'] === 0)) return undefined;
  const rows: string[] = [];
  for (const frame of frames) {
    if (!isObj(frame) || !str(frame['documentId'])) return undefined;
    rows.push(
      JSON.stringify([
        frame['frameId'],
        frame['parentFrameId'],
        frame['documentId'],
        frame['parentDocumentId'],
        frame['documentLifecycle'],
        frame['frameType'],
        frame['processId'],
        frame['url'],
        frame['errorOccurred'],
      ])
    );
  }
  return JSON.stringify(rows.sort());
}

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

const FETCH_ANSWERS = new Set([
  'Fetch.continueRequest',
  'Fetch.fulfillRequest',
  'Fetch.failRequest',
  'Fetch.continueResponse',
  'Fetch.continueWithAuth',
  'Fetch.getResponseBody',
  'Fetch.takeResponseBodyAsStream',
]);

const FETCH_SETTLES = new Set([
  'Fetch.continueRequest',
  'Fetch.fulfillRequest',
  'Fetch.failRequest',
  'Fetch.continueResponse',
  'Fetch.continueWithAuth',
]);

export const LEGACY_INTERCEPTION = new Map<string, string>([
  [
    'Network.setRequestInterception',
    'slicc: refused: Network.setRequestInterception is deprecated: intercept requests through Fetch instead',
  ],
  [
    'Network.continueInterceptedRequest',
    'slicc: refused: Network.continueInterceptedRequest is deprecated: intercept requests through Fetch instead',
  ],
]);

const REFUSED_METHODS = new Map<string, string>([
  ...LEGACY_INTERCEPTION,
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
    "ignoring certificate errors would let a forged seven's origin load",
  ],
  [
    'Security.setOverrideCertificateErrors',
    "overriding certificate errors would let a forged seven's origin load",
  ],
]);

const BROWSER_DOMAINS = ['Browser.', 'Target.', 'Tethering.', 'Tracing.'];

const PAGE_SESSION = new Set([
  'Browser.getVersion',
  'Browser.getWindowBounds',
  'Browser.getWindowForTarget',
  'Browser.setWindowBounds',
  'Target.attachToTarget',
  'Target.closeTarget',
  'Target.createTarget',
  'Target.detachFromTarget',
  'Target.getTargetInfo',
  'Target.getTargets',
  'Target.setAutoAttach',
]);

const CONTEXT_WIDE = new Set([
  'BackgroundService.clearEvents',
  'Emulation.addScreen',
  'Emulation.getScreenInfos',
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

export function admitPage(method: string, params: CDPPayload | undefined): void {
  const outright = REFUSED_METHODS.get(method);
  if (outright) refuse(outright);
  if (
    (method === 'Browser.setPermission' || method === 'Browser.grantPermissions') &&
    !str(params?.['origin'])
  ) {
    refuse("browser-wide permissions would reach seven's origin");
  }
  if (method === 'Target.getTargetInfo' && params?.['targetId'] !== undefined) {
    refuse('Target.getTargetInfo of another target is not supported on a page session');
  }
  if (
    CONTEXT_WIDE.has(method) ||
    (!PAGE_SESSION.has(method) && BROWSER_DOMAINS.some((domain) => method.startsWith(domain)))
  ) {
    refuse(`${method} is not supported on a page session`);
  }
}

export const COOKIES_REFUSAL = guard.refusal('cookie.protectedWrite');
const UNSEEN_REFUSAL = guard.refusal('request.unseen');
export const UNSETTLED_REFUSAL = 'slicc: refused: navigation not settled, retry';
const STREAM_REFUSAL = guard.refusal('stream.unissued');
const BODY_READ_REFUSAL = guard.refusal('request.bodyMode');
const FETCH_READS = new Set(['Fetch.getResponseBody', 'Fetch.takeResponseBodyAsStream']);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const SETTLES = new Set([
  'Network.responseReceived',
  'Network.loadingFinished',
  'Network.loadingFailed',
]);
const REROUTE_REFUSAL = guard.refusal('request.redirect');
const PAUSE_REFUSAL = guard.refusal('request.pause');
export const GUARD_FETCH_PATTERN: CDPPayload = {
  urlPattern: '*',
  resourceType: 'Document',
  requestStage: 'Request',
};

const NAVIGATES = new Set(['Page.navigate', 'Network.loadNetworkResource']);

export const ABOUT_OTHER = 'slicc: refused: about: urls other than about:blank do not open';
export const ABOUT_STUCK = 'slicc: refused: the page did not open about:blank itself';
export const ABOUT_WRAPPED =
  'slicc: refused: view-source and other wrappers of about: urls do not open';

export function wrapsAbout(url: unknown, inner: readonly string[]): boolean {
  let text = url;
  for (let depth = 0; depth < 8; depth += 1) {
    if (typeof text !== 'string' || !URL.canParse(text)) return false;
    const parsed = new URL(text);
    const scheme = parsed.protocol.slice(0, -1);
    if (scheme === 'about') return depth > 0;
    if (!inner.includes(scheme)) return false;
    text = parsed.href.slice(parsed.protocol.length);
  }
  return true;
}

export function aboutUrl(url: unknown): URL | undefined {
  if (typeof url !== 'string' || !URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  return parsed.protocol === 'about:' ? parsed : undefined;
}

export function frameIn(tree: unknown, frameId: string | undefined): CDPPayload | undefined {
  const pending: unknown[] = [tree];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!isObj(node)) continue;
    const frame = node['frame'];
    if (isObj(frame) && (frameId ? frame['id'] === frameId : frame['parentId'] === undefined)) {
      return frame;
    }
    if (Array.isArray(node['childFrames'])) pending.push(...node['childFrames']);
  }
  return undefined;
}

export function sameDocument(current: string, next: string): boolean {
  return next.includes('#') && current.split('#')[0] === next.split('#')[0];
}

interface DocumentRef {
  frameId: string;
  loaderId: string;
  uniqueId?: string | undefined;
}

class DocumentBindings {
  constructor(private readonly worlds: Worlds) {}

  readonly frames = new Map<string, DocumentRef>();
  readonly contexts = new Map<number, DocumentRef>();
  readonly handles = new Map<string, DocumentRef | undefined>();
  readonly backends = new Map<number, number>();
  readonly namespaces = new Map<string, DocumentRef>();
  readonly proven = new Set<string>();

  remember(tree: unknown): void {
    const pending = [tree];
    while (pending.length > 0) {
      const node = pending.pop();
      if (!isObj(node)) continue;
      this.frame(node['frame']);
      if (Array.isArray(node['childFrames'])) pending.push(...node['childFrames']);
    }
  }

  frame(frame: unknown): void {
    if (!isObj(frame)) return;
    const id = str(frame['id']);
    const loaderId = str(frame['loaderId']);
    if (id !== undefined && loaderId !== undefined) {
      const prior = this.frames.get(id);
      if (prior?.loaderId && loaderId && prior.loaderId !== loaderId) this.worlds.retireFrame(id);
      this.frames.set(id, { frameId: id, loaderId });
    }
  }

  context(context: CDPPayload): void {
    const aux = isObj(context['auxData']) ? context['auxData'] : {};
    const document = this.frames.get(str(aux['frameId']) ?? '');
    const id = context['id'];
    if (document && typeof id === 'number') {
      this.contexts.set(id, { ...document, uniqueId: str(context['uniqueId']) });
    }
  }

  frameOf(context: CDPPayload, tree: unknown): CDPPayload | undefined {
    const aux = isObj(context['auxData']) ? context['auxData'] : {};
    return frameIn(tree, str(aux['frameId']));
  }

  current(document: DocumentRef | undefined, tree: unknown): boolean {
    if (!document) return false;
    return frameIn(tree, document.frameId)?.['loaderId'] === document.loaderId;
  }

  key(key: string, value: unknown): string | undefined {
    if (key === 'searchId' && typeof value === 'string') return `search:${value}`;
    if (/^(objectId|\w+ObjectId)$/.test(key) && typeof value === 'string') return `object:${value}`;
    if (/^(?:backendDOMN|[a-z]+N|n)odeIds?$/.test(key) && typeof value === 'number') {
      return `${key.startsWith('backend') ? 'backend' : 'node'}:${value}`;
    }
    return undefined;
  }

  namespace(objectId: unknown): string | undefined {
    return typeof objectId === 'string' ? /^(-?\d+\.-?\d+)\.-?\d+$/.exec(objectId)?.[1] : undefined;
  }

  proof(context: CDPPayload, objectId: unknown): boolean {
    const document = this.contexts.get(context['id'] as number);
    const namespace = this.namespace(objectId);
    const unique = str(context['uniqueId']);
    if (!document || !namespace || unique === undefined) return false;
    this.namespaces.set(namespace, document);
    this.proven.add(unique);
    return true;
  }

  learn(value: unknown, document: DocumentRef | undefined, depth = 0): void {
    if (depth > 32 || !value || typeof value !== 'object') return;
    if (
      isObj(value) &&
      typeof value['nodeId'] === 'number' &&
      typeof value['backendNodeId'] === 'number'
    ) {
      this.backends.set(value['nodeId'], value['backendNodeId']);
    }
    for (const [key, item] of Object.entries(value)) {
      if (key === 'value' && isObj(value) && typeof value['type'] === 'string') continue;
      const values = Array.isArray(item) ? item : [item];
      for (const entry of values) {
        const handle = this.key(key, entry);
        if (handle) {
          const owner = handle.startsWith('object:')
            ? this.namespaces.get(this.namespace(entry) ?? '')
            : document;
          this.handles.set(handle, owner);
          if (this.handles.size > 50000)
            this.handles.delete(this.handles.keys().next().value as string);
        } else {
          this.learn(entry, document, depth + 1);
        }
      }
    }
  }

  event(params: CDPPayload, mainFrameId: string): void {
    const created = isObj(params['context']) ? params['context'] : {};
    const context = this.contexts.get((params['executionContextId'] ?? created['id']) as number);
    const parent = this.handles.get(`node:${String(params['parentId'] ?? params['parentNodeId'])}`);
    this.learn(params, context ?? parent ?? this.frames.get(str(params['frameId']) ?? mainFrameId));
  }

  scopeContext(key: string, item: unknown, tree: unknown): void {
    if (key === 'contextId' || key === 'executionContextId') {
      if (!this.current(this.contexts.get(item as number), tree)) refuse(UNSEEN_CONTEXT);
    }
    if (key === 'uniqueContextId' || key === 'executionContextUniqueId') {
      const document = [...this.contexts.values()].find((entry) => entry.uniqueId === item);
      if (!this.current(document, tree)) refuse(UNSEEN_CONTEXT);
    }
  }

  scope(params: CDPPayload, tree: unknown): void {
    for (const [key, value] of Object.entries(params)) {
      const values = Array.isArray(value) ? value : [value];
      for (const item of values) {
        this.scopeContext(key, item, tree);
        if (key === 'arguments' && isObj(item) && item['objectId']) {
          this.scope({ objectId: item['objectId'] }, tree);
        }
        const handle = this.key(key, item);
        const document =
          handle?.startsWith('object:') && this.handles.has(handle)
            ? this.namespaces.get(this.namespace(item) ?? '')
            : this.handles.get(handle ?? '');
        if (handle && !this.current(document, tree)) refuse(UNSEEN_CONTEXT);
      }
    }
  }

  bind(
    method: string,
    params: CDPPayload,
    visible: CDPPayload[],
    tree: unknown,
    mainFrameId: string
  ): { params: CDPPayload; document: DocumentRef | undefined } {
    this.scope(params, tree);
    if (
      params['nodeId'] !== undefined &&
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
      const backendNodeId = this.backends.get(params['nodeId'] as number);
      if (backendNodeId !== undefined) {
        const { nodeId, ...rest } = params;
        params = { ...rest, backendNodeId };
      }
    }
    const root = frameIn(tree, undefined);
    const owner = Object.entries(params)
      .flatMap(([key, value]) => {
        const values = Array.isArray(value) ? value : [value];
        return values.map((entry) => this.handles.get(this.key(key, entry) ?? ''));
      })
      .find((entry): entry is DocumentRef => entry !== undefined);
    let document =
      owner ??
      (root && {
        frameId: str(root['id']) ?? '',
        loaderId: str(root['loaderId']) ?? '',
      });
    if (params['objectId'])
      document = this.namespaces.get(this.namespace(params['objectId']) ?? '');
    const keyed = method === 'Runtime.evaluate' || method === 'Runtime.callFunctionOn';
    const numbered = [
      'Runtime.compileScript',
      'Runtime.runScript',
      'Runtime.globalLexicalScopeNames',
    ].includes(method);
    if ((!keyed && !numbered) || (method === 'Runtime.callFunctionOn' && params['objectId'])) {
      return { params, document };
    }
    const id = params['contextId'] ?? params['executionContextId'];
    const unique = params['uniqueContextId'];
    const context = [...visible].reverse().find((entry) => {
      if (id !== undefined && entry['id'] !== id) return false;
      if (unique !== undefined && entry['uniqueId'] !== unique) return false;
      const aux = isObj(entry['auxData']) ? entry['auxData'] : {};
      if (
        id === undefined &&
        unique === undefined &&
        !(aux['isDefault'] && aux['frameId'] === mainFrameId)
      )
        return false;
      return this.current(this.contexts.get(entry['id'] as number), tree);
    });
    if (!context || typeof context['uniqueId'] !== 'string') refuse(UNSEEN_CONTEXT);
    document = this.contexts.get(context['id'] as number);
    const { contextId, executionContextId, uniqueContextId, ...rest } = params;
    return {
      document,
      params: keyed
        ? { ...rest, uniqueContextId: context['uniqueId'] }
        : { ...rest, executionContextId: context['id'] },
    };
  }
}

function isObj(value: unknown): value is CDPPayload {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function refuse(reason: string): never {
  throw new Error(reason.startsWith('slicc: refused: ') ? reason : `slicc: refused: ${reason}`);
}

export const urlProtected = isProtectedUrl;

function errorUrlProtected(text: unknown): boolean {
  return frameProtected({ url: ERROR_PAGE, unreachableUrl: text });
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

function originOf(text: string): string {
  try {
    const origin = new URL(text).origin;
    if (origin && origin !== 'null') return origin;
  } catch {}
  return AUTHORITY.exec(text)?.[0] ?? 'about:blank';
}

interface Span {
  start: number;
  end: number;
  url: string;
}

interface Normalized {
  text: string;
  cuts: Array<[number, number]>;
  breaks: Set<number> | undefined;
}

type Judge = (url: string) => boolean;

const judge: Judge = (url) => urlProtected(url);
const judgeReadOnly: Judge = (url) => urlProtected(url, true);

function normalized(text: string): Normalized {
  if (!HAS_IGNORED.test(text)) return { text, cuts: [], breaks: undefined };
  const parts: string[] = [];
  const cuts: Array<[number, number]> = [];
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

function original(n: Normalized, at: number): number {
  let low = 0;
  let high = n.cuts.length - 1;
  let found: [number, number] | undefined;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const cut = n.cuts[mid] as [number, number];
    if (cut[0] <= at) {
      found = cut;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found === undefined ? at : found[1] + at - found[0];
}

function originalEnd(n: Normalized, end: number): number {
  return end === 0 ? 0 : original(n, end - 1) + 1;
}

function schemeStarts(text: string, colon: number, breaks: Set<number> | undefined): number[] {
  let start = colon;
  while (start > 0 && colon - start < 32 && SCHEME.test(text[start - 1] ?? '')) start -= 1;
  while (start < colon && !LETTER.test(text[start] ?? '')) start += 1;
  if (start === colon) return [];
  const out = [start];
  for (let at = start + 1; at < colon; at += 1) {
    if (breaks?.has(at) && LETTER.test(text[at] ?? '')) out.push(at);
  }
  const scheme = text.slice(start, colon).toLowerCase();
  const inner = WEB_SCHEMES.find((w) => scheme.length > w.length && scheme.endsWith(w));
  if (inner !== undefined) out.push(colon - inner.length);
  return out;
}

function openings(
  text: string,
  at: number,
  anchor: string,
  breaks: Set<number> | undefined
): Array<[number, string]> {
  if (anchor[0] !== '/' && anchor[0] !== '\\') {
    return schemeStarts(text, at + anchor.indexOf(':'), breaks).map((start) => [start, '']);
  }
  if (text[at - 1] === ':') return schemeStarts(text, at - 1, breaks).map((start) => [start, '']);
  if (at > 0 && !BOUNDARY.test(text[at - 1] ?? '') && !breaks?.has(at)) return [];
  return [[at, 'https:']];
}

interface Stop {
  at: number;
  join: boolean;
}

interface Pending {
  start: number;
  run: number;
}

interface Memo {
  from: number;
  stop: Stop;
  authority: number;
  ats: number[];
  pending: Pending | undefined;
  work: number;
  budget: number;
  seen: Map<string, boolean>;
}

function stopFrom(text: string, from: number, breaks: Set<number> | undefined): Stop {
  let end = from;
  while (end < text.length && !URL_END.test(text[end] ?? '')) {
    if (end > from && breaks?.has(end) && NEXT_URL.test(text.slice(end, end + 40))) {
      return { at: end, join: false };
    }
    if (JOINS.has(text[end] ?? '') && NEXT_URL.test(text.slice(end + 1, end + 40))) {
      return { at: end, join: true };
    }
    end += 1;
  }
  return { at: end, join: false };
}

function urlEnd(memo: Memo, text: string, from: number, breaks: Set<number> | undefined): number {
  if (!(memo.from <= from && from < memo.stop.at)) {
    memo.from = from;
    memo.stop = stopFrom(text, from, breaks);
  }
  const { at, join } = memo.stop;
  return join && text[at - 1] === ')' && at - 1 > from ? at - 1 : at;
}

function authorityEnd(memo: Memo, text: string, from: number): number {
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

function hostStart(memo: Memo, run: number, end: number): number {
  let low = 0;
  let high = memo.ats.length - 1;
  let found = run - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const at = memo.ats[mid] as number;
    if (at < end) {
      found = Math.max(found, at);
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found + 1;
}

function judgeOnce(memo: Memo, url: string, isProtected: Judge): boolean {
  const known = memo.seen.get(url);
  if (known !== undefined) return known;
  const hit = isProtected(url);
  if (memo.seen.size < SEEN_CAP) memo.seen.set(url, hit);
  return hit;
}

function urlAt(
  memo: Memo,
  text: string,
  found: RegExpExecArray,
  breaks: Set<number> | undefined,
  isProtected: Judge
): Span | undefined {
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
    pending.start = (starts[0] as [number, string])[0];
    pending.run = run;
  }
  const long = memo.work > memo.budget && hostEnd - host > HOST_CAP;
  if (long && pending) return undefined;
  for (const [start, prefix] of starts) {
    const scheme = prefix + text.slice(start, run).replace(/\\/g, '/');
    memo.work += run - start + hostEnd - host;
    if (!long && !judgeOnce(memo, scheme + text.slice(host, hostEnd), isProtected)) continue;
    return { start, end, url: prefix + text.slice(start, end).replace(/\\/g, '/') };
  }
  return undefined;
}

function scan(n: Normalized, isProtected: Judge, pending?: Pending): Span[] {
  const out: Span[] = [];
  const { text, breaks } = n;
  if (!ANCHOR.test(text)) return out;
  const memo: Memo = {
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

function bare(span: Span): string | undefined {
  const origin = originOf(span.url);
  return span.url === origin || span.url === `${origin}/` ? undefined : origin;
}

export function redactText(text: string): string {
  const n = normalized(text);
  let out = '';
  let last = 0;
  for (const span of scan(n, judge)) {
    const origin = bare(span);
    if (origin === undefined) continue;
    out += text.slice(last, original(n, span.start)) + origin;
    last = originalEnd(n, span.end);
  }
  return last === 0 ? text : out + text.slice(last);
}

export function namesProtectedUrl(text: unknown): boolean {
  return typeof text === 'string' && scan(normalized(text), judge).length > 0;
}

function tailOf(text: string): string {
  return text
    .replace(IGNORED, '\n')
    .replace(/[\\/]{3,}/g, '//')
    .slice(-TAIL);
}

function carried(joined: string, text: string, pending: Pending): string {
  if (pending.start === -1 || pending.start >= text.length - TAIL) return tailOf(joined);
  const scheme = text.slice(pending.start, pending.run).replace(/[\\/]{3,}/g, '//');
  return scheme + text.slice(Math.max(pending.run, text.length - URL_CAP));
}

export class UrlStream {
  page = true;
  private head = '';
  named = false;
  refused = false;

  push(chunk: string, isProtected: Judge = judge): string {
    const head = this.head;
    const joined = head + chunk;
    const n = normalized(joined);
    let out = '';
    let last = head.length;
    let open = '';
    const pending: Pending = { start: -1, run: -1 };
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

  pushEncoded(encoded: string): void {
    const clean = /[^A-Za-z0-9+/=]/.test(encoded) ? encoded.replace(/[\t\n\f\r ]+/g, '') : encoded;
    for (let at = 0; at < clean.length && !this.named; at += PIECE) {
      let piece: string;
      try {
        piece = atob(clean.slice(at, at + PIECE));
      } catch {
        this.named = true;
        return;
      }
      this.push(piece, judgeReadOnly);
    }
  }
}

function encodedNamesProtected(encoded: string): boolean {
  const stream = new UrlStream();
  stream.pushEncoded(encoded);
  return stream.named;
}

export function streamRead(stream: UrlStream, result: CDPPayload): CDPPayload {
  if (stream.refused) refuse(ENCODED);
  const data = result['data'];
  if (typeof data !== 'string') return result;
  if (result['base64Encoded'] !== true) {
    const next = stream.push(data);
    return next === data ? result : { ...result, data: next };
  }
  stream.pushEncoded(data);
  if (!stream.named) return result;
  stream.refused = true;
  refuse(ENCODED);
}

export class NetworkStreams {
  private readonly streams = new Map<string, UrlStream>();

  buffer(id: string, result: CDPPayload): CDPPayload {
    if (!this.streams.has(id)) {
      if (!id || this.streams.size >= 500) refuse(ENCODED);
      this.streams.set(id, new UrlStream());
    }
    this.read(id, result['bufferedData']);
    return result;
  }

  read(id: string, data: unknown): void {
    const stream = this.streams.get(id);
    if (!stream) refuse(ENCODED);
    streamRead(stream, { data, base64Encoded: true });
  }

  end(id: string): void {
    this.streams.delete(id);
  }
}

function encodedNamed(value: Record<string, unknown>, method?: string): boolean {
  const keys = value['base64Encoded'] === true ? [...ENCODED_KEYS] : [];
  if (method === 'Network.dataReceived') keys.push('data');
  if (method === 'Network.streamResourceContent') keys.push('bufferedData');
  if (method === 'Audits.getEncodedResponse') keys.push('body');
  if (
    (method === 'Network.webSocketFrameReceived' || method === 'Network.webSocketFrameSent') &&
    value['opcode'] === 2
  )
    keys.push('payloadData');
  return keys.some((key) => {
    const item = value[key];
    return typeof item === 'string' && encodedNamesProtected(item);
  });
}

function cleaned(target: string): string {
  return target
    .replace(/[\t\n\r]/g, '')
    .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '')
    .replace(/^(['"])(.*)\1$/s, '$2');
}

function resolved(target: string, base: string): string {
  try {
    return new URL(cleaned(target), base || 'https://slicc.invalid/').href;
  } catch {
    return '';
  }
}

function targetSpans(name: string, line: string): Array<[number, number]> {
  const lower = name.toLowerCase();
  if (lower === 'link') {
    return [...line.matchAll(/<([^>]*)>/g)].map((m): [number, number] => [
      m.index + 1,
      m.index + 1 + (m[1] ?? '').length,
    ]);
  }
  if (lower !== 'refresh') return [[line.length - line.trimStart().length, line.length]];
  const named = /url\s*=\s*/i.exec(line);
  if (named) return [[named.index + named[0].length, line.length]];
  const bare = /^[\s\d.]*[;,]\s*/.exec(line);
  return bare ? [[bare[0].length, line.length]] : [];
}

function redactLine(name: string, line: string, base: string): { text: string; hit: boolean } {
  let out = '';
  let last = 0;
  let hit = false;
  for (const [start, end] of targetSpans(name, line)) {
    const url = resolved(line.slice(start, end), base);
    if (!url || !urlProtected(url)) continue;
    hit = true;
    out += line.slice(last, start) + originOf(url);
    last = end;
  }
  return { text: last === 0 ? line : out + line.slice(last), hit };
}

function headerTarget(
  name: unknown,
  value: unknown,
  base: string
): { text: unknown; hit: boolean } {
  if (typeof name !== 'string' || typeof value !== 'string' || !TARGETS.has(name.toLowerCase())) {
    return { text: value, hit: false };
  }
  const lines = value.split('\n').map((line) => redactLine(name, line, base));
  return { text: lines.map((l) => l.text).join('\n'), hit: lines.some((l) => l.hit) };
}

function headerNamed(name: unknown, value: unknown, base: string): boolean {
  return namesProtectedUrl(value) || headerTarget(name, value, base).hit;
}

export function redactHeaders(headers: unknown, base: string): unknown {
  if (Array.isArray(headers)) {
    let out: unknown[] = headers;
    headers.forEach((header: unknown, index) => {
      if (!isObj(header)) return;
      const next = headerTarget(header['name'], header['value'], base).text;
      if (next === header['value']) return;
      if (out === headers) out = [...headers];
      out[index] = { ...header, value: next };
    });
    return out;
  }
  if (!isObj(headers)) return headers;
  let out = headers;
  for (const [name, value] of Object.entries(headers)) {
    const next = headerTarget(name, value, base).text;
    if (next === value) continue;
    if (out === headers) out = { ...headers };
    out[name] = next;
  }
  return out;
}

function redactHeadersText(text: string, base: string): string {
  const parts = text.split(/(\r?\n)/);
  let changed = false;
  const out = parts.map((part) => {
    const found = /^([^:]+):(.*)$/s.exec(part);
    if (!found) return part;
    const name = found[1] ?? '';
    const value = found[2] ?? '';
    const next = headerTarget(name.trim(), value, base).text;
    if (next === value) return part;
    changed = true;
    return `${name}:${String(next)}`;
  });
  return changed ? out.join('') : text;
}

function urlNamed(text: unknown): boolean {
  return typeof text === 'string' && text !== '' && urlProtected(text);
}

function withHeaders(value: Record<string, unknown>): Record<string, unknown> {
  let out = value;
  const request = value['request'];
  if (Array.isArray(value['responseHeaders'])) {
    const base = isObj(request) ? (str(request['url']) ?? '') : '';
    const next = redactHeaders(value['responseHeaders'], base);
    if (next !== value['responseHeaders']) out = { ...out, responseHeaders: next };
  }
  const url = str(value['url']) ?? '';
  if (isObj(value['headers'])) {
    const next = redactHeaders(value['headers'], url);
    if (next !== value['headers']) out = { ...out, headers: next };
  }
  const text = str(value['headersText']);
  if (text !== undefined) {
    const next = redactHeadersText(text, url);
    if (next !== text) out = { ...out, headersText: next };
  }
  return out;
}

function redactKeys(source: Record<string, unknown>): Record<string, unknown> {
  const keys = Object.keys(source);
  const renamed = keys.map((key) => redactText(key));
  if (renamed.every((key, index) => key === keys[index])) return source;
  if (new Set(renamed).size !== renamed.length) throw new Error(KEY_COLLISION);
  return Object.fromEntries(keys.map((key, index) => [renamed[index], source[key]]));
}

function redactDeep<T>(value: T, method?: string): T {
  if (typeof value === 'string') return redactText(value) as T;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    let out: unknown[] = value;
    value.forEach((item: unknown, index) => {
      const next = redactDeep(item, method);
      if (next === item) return;
      if (out === value) out = [...value];
      out[index] = next;
    });
    return out as T;
  }
  const original = value as Record<string, unknown>;
  if (encodedNamed(original, method)) refuse(ENCODED);
  const source = redactKeys(withHeaders(original));
  let out = source;
  for (const [key, item] of Object.entries(source)) {
    const next = redactDeep(item, method);
    if (next === item) continue;
    if (out === source) out = { ...source };
    out[key] = next;
  }
  if ('urlFragment' in original && URL_KEYS.some((k) => urlNamed(original[k]))) {
    if (out === original) out = { ...original };
    delete out['urlFragment'];
  }
  return out as T;
}

export function redactProtected<T>(value: T, method?: string): T {
  return scrubKnownNameShapes(redactDeep(value, method), method);
}

export function headersNameProtected(headers: unknown, base = ''): boolean {
  if (Array.isArray(headers)) {
    return headers.some(
      (header) => isObj(header) && headerNamed(header['name'], header['value'], base)
    );
  }
  if (!isObj(headers)) return false;
  return Object.entries(headers).some(([name, value]) => headerNamed(name, value, base));
}

function responseNamesProtected(method: string, params: CDPPayload): boolean {
  const response = params['response'];
  const redirect = params['redirectResponse'];
  if (isObj(response) && headersNameProtected(response['headers'], str(response['url']))) {
    return true;
  }
  if (isObj(redirect) && headersNameProtected(redirect['headers'], str(redirect['url']))) {
    return true;
  }
  if (!method.endsWith('responseReceivedExtraInfo')) return false;
  const text = str(params['headersText']) ?? '';
  return (
    headersNameProtected(params['headers']) ||
    namesProtectedUrl(text) ||
    redactHeadersText(text, '') !== text
  );
}

function binaryHeadersNameProtected(binary: unknown): boolean {
  if (typeof binary !== 'string' || binary === '') return false;
  try {
    return namesProtectedUrl(atob(binary));
  } catch {
    return true;
  }
}

function answerNamesProtected(params: CDPPayload, base: string): boolean {
  return (
    headersNameProtected(params['responseHeaders'], base) ||
    headersNameProtected(params['headers'], base) ||
    binaryHeadersNameProtected(params['binaryResponseHeaders'])
  );
}

export function treeNamesProtected(tree: unknown, errorOnly = false): boolean {
  const pending: unknown[] = [tree];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!isObj(node)) continue;
    const frame = isObj(node['frame']) ? node['frame'] : {};
    if ((!errorOnly || frame['unreachableUrl']) && frameContentProtected(frame)) return true;
    if (Array.isArray(node['childFrames'])) pending.push(...node['childFrames']);
  }
  return false;
}

const DISCOVERY_EVENTS = new Set([
  'Target.targetCreated',
  'Target.targetInfoChanged',
  'Target.targetDestroyed',
  'Target.targetCrashed',
  'Target.attachedToTarget',
  'Target.detachedFromTarget',
]);

const ERROR_PAGE_READS = new Set([
  'Page.captureSnapshot',
  'Page.getResourceContent',
  'Page.searchInResource',
]);

export function mentions(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('://') && urlProtected(value, true);
  if (Array.isArray(value)) return value.some(mentions);
  if (isObj(value)) return Object.values(value).some(mentions);
  return false;
}

function storageEntryProtected(key: string, item: unknown): boolean {
  if (FREE_FORM.has(key)) return false;
  if (typeof item !== 'string') return namesProtectedStorage(item);
  if (ORIGIN_KEYS.has(key) && urlProtected(item, true)) return true;
  if (key === 'storageKey') return isProtectedStorageKey(item);
  if (key === 'cacheId') return isProtectedStorageKey(item.split('|')[0] ?? '');
  return false;
}

function storageFields(value: Record<string, unknown>): [string, unknown][] {
  const absent =
    value.storageKey === '' &&
    typeof value.securityOrigin === 'string' &&
    value.securityOrigin !== '' &&
    'isLocalStorage' in value;
  const fields = Object.entries(value);
  return absent ? fields.filter(([key]) => key !== 'storageKey') : fields;
}

export function namesProtectedStorage(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(namesProtectedStorage);
  if (!isObj(value)) return false;
  return storageFields(value).some(([key, item]) => storageEntryProtected(key, item));
}

function hostOf(text: string): string | undefined {
  try {
    return new URL(text).hostname || undefined;
  } catch {
    return undefined;
  }
}

function siteProtected(site: string): boolean {
  if (urlProtected(site)) return true;
  const host = hostOf(site);
  return host !== undefined && isProtectedCookieDomain(host);
}

function cookieProtected(cookie: unknown): boolean {
  if (!isObj(cookie)) return false;
  const domain = str(cookie['domain']);
  if (domain && isProtectedCookieDomain(domain)) return true;
  const url = str(cookie['url']);
  if (url && siteProtected(url)) return true;
  const partition = cookie['partitionKey'];
  if (typeof partition === 'string') return siteProtected(partition);
  const top = isObj(partition) ? str(partition['topLevelSite']) : undefined;
  return top !== undefined && siteProtected(top);
}

export function cookieRefused(params: CDPPayload): boolean {
  const cookies = params['cookies'];
  if (Array.isArray(cookies)) return cookies.some(cookieProtected);
  return cookieProtected(params);
}

export function cookieUrlUnparseable(params: CDPPayload): boolean {
  const urls = params['urls'];
  const cookies = params['cookies'];
  return [
    ...(Array.isArray(urls) ? urls : []),
    params['url'],
    ...(Array.isArray(cookies) ? cookies.map((c) => (isObj(c) ? c['url'] : undefined)) : []),
  ].some((url) => typeof url === 'string' && isUnparseableUrl(url));
}

export function dropProtectedCookies(result: CDPPayload): void {
  const cookies = result['cookies'];
  if (Array.isArray(cookies)) result['cookies'] = cookies.filter((c) => !cookieProtected(c));
}

function stripProtectedCookies(params: CDPPayload): void {
  for (const key of ['associatedCookies', 'blockedCookies', 'exemptedCookies']) {
    const list = params[key];
    if (Array.isArray(list)) {
      params[key] = list.filter((item) => {
        const cookie = isObj(item) ? (item['cookie'] ?? item) : item;
        return !cookieProtected(cookie);
      });
    }
  }
  dropProtectedCookies(params);
}

const SET_COOKIE = /^set-cookie$/i;
const CACHED = ['fromDiskCache', 'fromServiceWorker', 'fromPrefetchCache', 'fromEarlyHints'];

type Hop = { status: unknown; location: string | undefined } | 'done';

function headerValue(headers: unknown, name: string): string | undefined {
  if (!isObj(headers)) return undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key === undefined ? undefined : String(headers[key]);
}

function hopOf(redirect: CDPPayload): Hop {
  if (CACHED.some((key) => redirect[key] === true)) return 'done';
  return { status: redirect['status'], location: headerValue(redirect['headers'], 'location') };
}

function hopMatches(hop: Hop | undefined, params: CDPPayload): boolean {
  if (hop === undefined || hop === 'done') return false;
  return (
    params['statusCode'] === hop.status &&
    headerValue(params['headers'], 'location') === hop.location
  );
}

function stripCookie(headers: unknown): void {
  if (!isObj(headers)) return;
  for (const key of Object.keys(headers)) if (/^cookie$/i.test(key)) delete headers[key];
}

function stripSetCookie(params: CDPPayload): void {
  const headers = params['headers'];
  if (isObj(headers)) {
    for (const key of Object.keys(headers)) if (SET_COOKIE.test(key)) delete headers[key];
  }
  const text = params['headersText'];
  if (typeof text !== 'string') return;
  const out: string[] = [];
  let dropping = false;
  for (const line of text.split(/(?<=\n)/)) {
    if (/^set-cookie\s*:/i.test(line)) dropping = true;
    else if (!/^[ \t]/.test(line)) dropping = false;
    if (!dropping) out.push(line);
  }
  params['headersText'] = out.join('');
}

export function redacted(info: CDPPayload): CDPPayload {
  let origin = 'about:blank';
  try {
    const parsed = new URL(str(info['url']) ?? '');
    if (parsed.origin !== 'null') origin = parsed.origin;
  } catch {}
  return { ...info, url: origin, title: origin };
}

function nameSeedOrigin(value: Record<string, unknown>): string {
  for (const key of [
    'url',
    'unreachableUrl',
    'documentURL',
    'baseURL',
    'userTypedURL',
    'origin',
    'securityOrigin',
  ]) {
    const text = str(value[key]);
    if (!text || !urlNamed(text)) continue;
    try {
      const parsed = new URL(text);
      if (parsed.origin !== 'null') return parsed.origin;
    } catch {}
  }
  return 'about:blank';
}

function errorDocumentHidden(value: Record<string, unknown>): boolean {
  return (
    ['url', 'securityOrigin', 'unreachableUrl'].some((key) => urlNamed(value[key])) ||
    (str(value['url'])?.startsWith('chrome-error:') === true && hostCarrier(value['name']))
  );
}

function documentUrlHidden(value: Record<string, unknown>): boolean {
  return ['documentURL', 'baseURL'].some((key) => urlNamed(value[key]));
}

function isFrameShape(value: unknown): value is Record<string, unknown> {
  return (
    isObj(value) &&
    typeof value['id'] === 'string' &&
    (typeof value['loaderId'] === 'string' || typeof value['securityOrigin'] === 'string')
  );
}

function isTargetInfoShape(value: unknown): value is Record<string, unknown> {
  return (
    isObj(value) &&
    typeof value['targetId'] === 'string' &&
    typeof value['type'] === 'string' &&
    typeof value['url'] === 'string'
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

function dropAttributeName(attributes: unknown[]): unknown[] {
  const next: unknown[] = [];
  for (let i = 0; i < attributes.length; i += 2) {
    if (attributes[i] === 'name') continue;
    next.push(attributes[i]);
    if (i + 1 < attributes.length) next.push(attributes[i + 1]);
  }
  return next;
}

function scrubFramesDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    let out: unknown[] = value;
    value.forEach((item, index) => {
      const next = scrubFramesDeep(item);
      if (next === item) return;
      if (out === value) out = [...value];
      out[index] = next;
    });
    return out;
  }
  if (!isObj(value)) return value;
  let out: Record<string, unknown> = value;
  for (const [key, item] of Object.entries(value)) {
    if (item === null || typeof item !== 'object') continue;
    const next = scrubFramesDeep(item);
    if (next === item) continue;
    if (out === value) out = { ...value };
    out[key] = next;
  }
  if (isFrameShape(out) && errorDocumentHidden(out)) {
    if (out === value) out = { ...value };
    delete out['name'];
    delete out['urlFragment'];
  }
  return out;
}

function scrubTargetInfoTitle(info: Record<string, unknown>): Record<string, unknown> {
  const url = str(info['url']) ?? '';
  const title = str(info['title']) ?? '';
  if (title === '') return info;
  if (urlNamed(url)) return { ...info, title: nameSeedOrigin(info) };
  if (!url.startsWith('chrome-error:')) return info;
  if (!historyTitleMarked(title)) return info;
  const seed = title.includes('://') ? title : `https://${title}/`;
  return { ...info, title: nameSeedOrigin({ url: seed }) };
}

function scrubTargetInfoDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    let out: unknown[] = value;
    value.forEach((item, index) => {
      const next = scrubTargetInfoDeep(item);
      if (next === item) return;
      if (out === value) out = [...value];
      out[index] = next;
    });
    return out;
  }
  if (!isObj(value)) return value;
  let out: Record<string, unknown> = value;
  for (const [key, item] of Object.entries(value)) {
    if (item === null || typeof item !== 'object') continue;
    const next = scrubTargetInfoDeep(item);
    if (next === item) continue;
    if (out === value) out = { ...value };
    out[key] = next;
  }
  if (!isTargetInfoShape(out)) return out;
  const next = scrubTargetInfoTitle(out);
  return next === out ? out : next;
}

function chromeErrorDocument(value: Record<string, unknown>): boolean {
  return ['documentURL', 'baseURL', 'url'].some(
    (key) => str(value[key])?.startsWith('chrome-error:') === true
  );
}

function hostCarrier(text: unknown): boolean {
  if (typeof text !== 'string' || text === '') return false;
  if (text.includes('://') || text.startsWith('//')) return urlProtected(text);
  if (!/^[A-Za-z0-9.-]+$/.test(text) || !text.includes('.')) return false;
  return urlProtected(`https://${text}/`);
}

function hostOrigin(text: string): string {
  const seed = text.includes('://') || text.startsWith('//') ? text : `https://${text}/`;
  return nameSeedOrigin({ url: seed });
}

function scrubHostInText(text: string): string {
  const out = redactText(text);
  if (hostCarrier(out) && !out.includes('://') && !out.startsWith('//')) return hostOrigin(out);
  return out.replace(/\b([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\b/g, (token) => {
    if (hostCarrier(token)) return hostOrigin(token);
    return token;
  });
}

function scrubErrorDocumentAttributes(attributes: unknown[]): unknown[] {
  const next: unknown[] = [];
  for (let i = 0; i < attributes.length; i += 2) {
    const key = attributes[i];
    const val = i + 1 < attributes.length ? attributes[i + 1] : undefined;
    if (key === 'name' && hostCarrier(val)) continue;
    next.push(hostCarrier(key) ? hostOrigin(String(key)) : key);
    if (val === undefined) continue;
    if (hostCarrier(val)) next.push(hostOrigin(String(val)));
    else if (typeof val === 'string') next.push(scrubHostInText(val));
    else next.push(val);
  }
  return next;
}

function scrubOuterHtml(value: unknown): unknown {
  if (typeof value === 'string') return scrubHostInText(value);
  if (Array.isArray(value)) {
    let out: unknown[] = value;
    value.forEach((item, index) => {
      const next = scrubOuterHtml(item);
      if (next === item) return;
      if (out === value) out = [...value];
      out[index] = next;
    });
    return out;
  }
  if (!isObj(value)) return value;
  let out: Record<string, unknown> = value;
  for (const [key, item] of Object.entries(value)) {
    const next = scrubOuterHtml(item);
    if (next === item) continue;
    if (out === value) out = { ...value };
    out[key] = next;
  }
  return out;
}

function scrubChromeErrorNodeValue(value: Record<string, unknown>): Record<string, unknown> {
  const nodeValue = value['nodeValue'];
  if (hostCarrier(nodeValue)) return { ...value, nodeValue: hostOrigin(String(nodeValue)) };
  if (typeof nodeValue !== 'string') return value;
  const next = scrubHostInText(nodeValue);
  return next === nodeValue ? value : { ...value, nodeValue: next };
}

function scrubChromeErrorDomTree(value: unknown): unknown {
  if (Array.isArray(value)) {
    let out: unknown[] = value;
    value.forEach((item, index) => {
      const next = scrubChromeErrorDomTree(item);
      if (next === item) return;
      if (out === value) out = [...value];
      out[index] = next;
    });
    return out;
  }
  if (!isObj(value)) return value;
  let out: Record<string, unknown> = value;
  for (const [key, item] of Object.entries(value)) {
    if (key === 'attributes' || item === null || typeof item !== 'object') continue;
    const next = scrubChromeErrorDomTree(item);
    if (next === item) continue;
    if (out === value) out = { ...value };
    out[key] = next;
  }
  if (Array.isArray(out['attributes'])) {
    const next = scrubErrorDocumentAttributes(out['attributes'] as unknown[]);
    if (next !== out['attributes']) out = { ...out, attributes: next };
  }
  return scrubChromeErrorNodeValue(out);
}

function scrubDomDocumentNames(value: unknown): unknown {
  if (Array.isArray(value)) {
    let out: unknown[] = value;
    value.forEach((item, index) => {
      const next = scrubDomDocumentNames(item);
      if (next === item) return;
      if (out === value) out = [...value];
      out[index] = next;
    });
    return out;
  }
  if (!isObj(value)) return value;
  let out: Record<string, unknown> = value;
  for (const [key, item] of Object.entries(value)) {
    if (item === null || typeof item !== 'object') continue;
    const next = scrubDomDocumentNames(item);
    if (next === item) continue;
    if (out === value) out = { ...value };
    out[key] = next;
  }
  if (documentUrlHidden(out) && Array.isArray(out['attributes'])) {
    if (out === value) out = { ...value };
    out['attributes'] = dropAttributeName(out['attributes'] as unknown[]);
  } else if (chromeErrorDocument(out)) {
    return scrubChromeErrorDomTree(out);
  }
  return out;
}

function scrubWindowOpen(value: unknown): unknown {
  if (!isObj(value)) return value;
  const url = str(value['url']) ?? '';
  if (
    !urlNamed(url) &&
    !(url.startsWith('chrome-error:') && [value['windowName'], value['title']].some(hostCarrier))
  )
    return value;
  const out = { ...value };
  delete out['windowName'];
  if (typeof out['title'] === 'string' && out['title'] !== '') {
    out['title'] = nameSeedOrigin(value);
  }
  return out;
}

function scrubDownload(value: unknown): unknown {
  if (!isObj(value)) return value;
  const url = str(value['url']) ?? '';
  if (
    !urlNamed(url) &&
    !(url.startsWith('chrome-error:') && hostCarrier(value['suggestedFilename']))
  )
    return value;
  return { ...value, suggestedFilename: '' };
}

function scrubExecutionContext(value: unknown): unknown {
  if (!isObj(value) || !isObj(value['context'])) return value;
  const context = value['context'] as Record<string, unknown>;
  const origin = str(context['origin']);
  if (!origin || !urlNamed(origin)) return value;
  const next = { ...context };
  delete next['name'];
  return { ...value, context: next };
}

function scrubKnownNameShapes<T>(value: T, method?: string): T {
  if (typeof method !== 'string' || method === '') return value;
  if (FRAME_NAME_METHODS.has(method)) return scrubFramesDeep(value) as T;
  if (method === 'Page.windowOpen') return scrubWindowOpen(value) as T;
  if (method === 'Page.downloadWillBegin') return scrubDownload(value) as T;
  if (DOM_NAME_METHODS.has(method)) return scrubDomDocumentNames(value) as T;
  if (method === 'DOM.getOuterHTML') return scrubOuterHtml(value) as T;
  if (method.startsWith('Target.')) return scrubTargetInfoDeep(value) as T;
  if (method === 'Runtime.executionContextCreated') return scrubExecutionContext(value) as T;
  return value;
}

function historyTitleMarked(title: string): boolean {
  if (title === '') return false;
  if (title.includes('://') || title.startsWith('//')) return urlProtected(title);
  if (!/^[A-Za-z0-9.-]+$/.test(title) || !title.includes('.')) return false;
  return urlProtected(`https://${title}/`);
}

export function redactHistory(result: CDPPayload): void {
  const entries = result['entries'];
  if (!Array.isArray(entries)) return;
  result['entries'] = entries.map((entry) => {
    if (!isObj(entry)) return entry;
    const url = str(entry['url']) ?? '';
    const typed = str(entry['userTypedURL']) ?? '';
    const title = str(entry['title']) ?? '';
    const marked = urlProtected(url) || urlProtected(typed) || historyTitleMarked(title);
    if (!marked) return entry;
    const seed = urlProtected(url)
      ? url
      : urlProtected(typed)
        ? typed
        : title.includes('://')
          ? title
          : `https://${title}/`;
    const origin = str(redacted({ url: seed })['url']) ?? 'about:blank';
    return { ...entry, url: origin, userTypedURL: origin, title: origin };
  });
}

export function requestUrl(params: CDPPayload): string | undefined {
  const request = params['request'];
  const response = params['response'];
  return (
    (isObj(request) ? str(request['url']) : undefined) ??
    (isObj(response) ? str(response['url']) : undefined) ??
    str(params['url'])
  );
}

function requestKey(params: CDPPayload | undefined): string | undefined {
  return str(params?.['requestId']) ?? str(params?.['interceptionId']);
}

export function initScriptGuard(): string {
  return initScriptPrefix(PROTECTED_RULES);
}

function wildcard(pattern: string, text: string): boolean {
  let re = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i] ?? '';
    if (c === '\\' && i + 1 < pattern.length) {
      i += 1;
      re += (pattern[i] ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    } else if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 's').test(text);
}

export function patternMatches(pattern: unknown, paused: CDPPayload): boolean {
  if (!isObj(pattern)) return false;
  const stage =
    'responseStatusCode' in paused || 'responseErrorReason' in paused ? 'Response' : 'Request';
  if ((str(pattern['requestStage']) ?? 'Request') !== stage) return false;
  const type = str(pattern['resourceType']);
  if (type !== undefined && type !== str(paused['resourceType'])) return false;
  return wildcard(str(pattern['urlPattern']) ?? '*', requestUrl(paused) ?? '');
}

export class Bounded<V> {
  private readonly map = new Map<string, V>();
  constructor(private readonly limit: number) {}
  get(key: string): V | undefined {
    return this.map.get(key);
  }
  has(key: string): boolean {
    return this.map.has(key);
  }
  get size(): number {
    return this.map.size;
  }
  set(key: string, value: V): void {
    this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.limit) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }
  delete(key: string): V | undefined {
    const value = this.map.get(key);
    this.map.delete(key);
    return value;
  }
  clear(): void {
    this.map.clear();
  }
}

export interface ShieldEvent {
  method: string;
  params?: CDPPayload;
}

type Send = (method: string, params?: CDPPayload) => Promise<CDPPayload>;

interface ClientFetch {
  patterns: unknown[];
  handleAuthRequests: boolean;
}

type Sealed = { visible: Set<string>; sealed: Set<string>; nodes: Set<unknown> };

function shieldProbe(work: Promise<CDPPayload>): Promise<CDPPayload> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<CDPPayload>((_, reject) => {
    timer = setTimeout(() => reject(new Error(PROTECTED_RULES.refusal)), 2000);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

interface ContentTree {
  frameTree: unknown;
  sealed: boolean;
  key?: string;
  epoch?: number;
}

export class TabShield {
  private readonly requests = new Bounded<boolean>(5000);
  private readonly sealedRequests = new Bounded<boolean>(5000);
  private readonly fetchOwners = new Bounded<boolean>(5000);
  private readonly requestOwners = new Bounded<boolean>(5000);
  private readonly held = new Bounded<ShieldEvent[]>(500);
  private readonly settled = new Bounded<true>(5000);
  private readonly frames = new Bounded<string[]>(1000);
  private readonly forwarded = new Bounded<true>(2000);
  private readonly pausedUrls = new Bounded<string>(2000);
  private readonly bodyReads = new Bounded<string>(2000);
  private readonly streams = new Bounded<UrlStream>(500);
  private readonly networkStreams = new NetworkStreams();
  private readonly hiddenFrames = new Bounded<true>(1000);
  private readonly residual = new Map<string, string>();
  private frameRevision = 0;
  private readonly namedBodies = new Bounded<true>(2000);
  private readonly hops = new Bounded<Hop>(500);
  private readonly reroutes = new Map<string, (allowed: boolean) => void>();
  private readonly worlds = new Worlds();
  private readonly documents = new DocumentBindings(this.worlds);
  private readonly pendingFrames = new Set<string>();
  private readonly startedFrames = new Set<string>();
  private pageObserved = false;
  private clientFetch: ClientFetch | null = null;
  private seal: Sealed | undefined;
  private readonly cut = new Set<unknown>();
  private mainFrameId = '';
  private sealedFailedUrl = '';
  private setupLock = false;
  private unlocking: Promise<void> | undefined;
  private setupProbe = 0;
  private replayAllowed = true;
  private subscriptionCheck:
    | { revision: number; probe: number; result: Promise<boolean>; delivery?: Promise<void> }
    | undefined;
  private readonly sealedChildren = new Set<string>();

  get sealedEvents(): boolean {
    return !!this.sealedFailedUrl || this.residual.size > 0 || this.sealedChildren.size > 0;
  }

  get sealedDocument(): boolean {
    return !!this.sealedFailedUrl || this.residual.has(this.mainFrameId);
  }

  eventParams(method: string, params: CDPPayload): CDPPayload | undefined {
    if (
      this.setupLock &&
      withholdSetupEvent(
        method,
        params,
        this.sealedFailedUrl,
        this.mainFrameId,
        this.documents.frames.get(this.mainFrameId)?.loaderId,
        this.sealedRequests
      )
    )
      return undefined;
    return this.sealedEvents || (this.setupLock && setupDialog(method))
      ? sealedEventParams(method, params)
      : params;
  }

  sealedInfo(info: CDPPayload): CDPPayload | undefined {
    if (!this.sealedDocument) return undefined;
    return sealedInfo(info, this.sealedFailedUrl);
  }
  private blockedFlag = false;
  private epoch = 0;
  private content: ContentTree | undefined;
  private readonly wake: Wake;

  constructor(
    private readonly send: Send,
    private readonly onBlocked: () => void,
    private readonly failedDocuments = new Bounded<true>(200),
    private readonly readTab: () => Promise<ChromeTab | undefined> = async () => undefined,
    private readonly readFrames: () => Promise<unknown> = async () => undefined
  ) {
    this.wake = new Wake(send);
  }

  get blocked(): boolean {
    return this.blockedFlag;
  }

  invalidate(): void {
    this.epoch += 1;
  }

  private readyPromise: Promise<void> | null = null;

  install(): Promise<void> {
    if (!this.readyPromise) this.readyPromise = this.arm();
    return this.readyPromise;
  }

  private async arm(): Promise<void> {
    await this.send('Fetch.enable', this.fetchParams());
    await this.send('Network.setBypassServiceWorker', { bypass: true });
    await this.inventoryFrames();
    await this.send('Runtime.enable', {});
    this.pageObserved = await shieldProbe(
      this.send('Page.enable', {}).then(() =>
        this.send('Page.setLifecycleEventsEnabled', { enabled: true })
      )
    ).then(
      () => true,
      () => false
    );
  }

  private async rootProtected(frame: CDPPayload): Promise<boolean> {
    if (frameAccessProtected(frame)) return true;
    if (frame['url'] !== ERROR_PAGE) return false;
    const native = await shieldProbe(this.readFrames().then((rows) => ({ rows })));
    return nativeRootProtected(native['rows']);
  }

  private async settleInventoriedRoot(
    mainFrame: Record<string, unknown>
  ): Promise<CDPPayload | undefined> {
    const frameUrl = str(mainFrame['url']) ?? '';
    const loaderId = str(mainFrame['loaderId']);
    if (loaderId && !guard.inheriting(frameUrl)) return undefined;
    const blocked = await this.observedFrameProtected(mainFrame);
    if (blocked && !this.residual.has(str(mainFrame['id']) ?? '')) refuse(PROTECTED_RULES.refusal);
    return this.send('Page.getFrameTree', {});
  }

  private async inventoryFrames(): Promise<{
    frameId: string;
    loaderId: string;
    unreachableUrl: string;
  }> {
    let tree = await this.send('Page.getFrameTree', {});
    let root = tree['frameTree'];
    this.documents.remember(root);
    let mainFrame = isObj(root) && isObj(root['frame']) ? root['frame'] : undefined;
    let main = mainFrame ? str(mainFrame['id']) : undefined;
    if (!main || !mainFrame) refuse(PROTECTED_RULES.refusal);
    const refreshed = await this.settleInventoriedRoot(mainFrame);
    if (refreshed) {
      tree = refreshed;
      root = tree['frameTree'];
      this.documents.remember(root);
      mainFrame = isObj(root) && isObj(root['frame']) ? root['frame'] : undefined;
      main = mainFrame ? str(mainFrame['id']) : undefined;
      if (!main || !mainFrame) refuse(PROTECTED_RULES.refusal);
    }
    const loaderId = str(mainFrame['loaderId']);
    if (!loaderId) refuse(PROTECTED_RULES.refusal);
    if (await this.rootProtected(mainFrame)) refuse(PROTECTED_RULES.refusal);
    this.mainFrameId = main;
    this.sealedFailedUrl = sealedFailedUrl(mainFrame);
    const pending: unknown[] = [root];
    while (pending.length) await this.inventoryNode(pending.pop(), main, pending);
    return {
      frameId: main,
      loaderId,
      unreachableUrl: str(mainFrame['unreachableUrl']) ?? '',
    };
  }

  async refreshInventoriedRoot(): Promise<{
    frameId: string;
    loaderId: string;
    unreachableUrl: string;
  }> {
    return this.inventoryFrames();
  }

  async sameInventoriedRoot(expected: {
    frameId: string;
    loaderId: string;
    unreachableUrl: string;
  }): Promise<boolean> {
    if (!expected?.frameId || !expected.loaderId) return false;
    let tree: CDPPayload;
    try {
      tree = await this.send('Page.getFrameTree', {});
    } catch {
      return false;
    }
    const root = tree['frameTree'];
    const main = isObj(root) && isObj(root['frame']) ? root['frame'] : undefined;
    if (!main) return false;
    if (str(main['id']) !== expected.frameId) return false;
    if (str(main['loaderId']) !== expected.loaderId) return false;
    if ((str(main['url']) ?? '').startsWith('chrome-error:')) {
      if ((str(main['unreachableUrl']) ?? '') !== expected.unreachableUrl) return false;
    }
    if (await this.rootProtected(main)) return false;
    return true;
  }

  async stabilizeInventoriedRoot(judged: {
    frameId: string;
    loaderId: string;
    unreachableUrl: string;
  }): Promise<{ frameId: string; loaderId: string; unreachableUrl: string }> {
    let current = judged;
    for (let attempt = 0; ; attempt++) {
      if (await this.sameInventoriedRoot(current)) return current;
      if (attempt === 3) refuse(PROTECTED_RULES.refusal);
      await new Promise((resolve) => setTimeout(resolve, 50));
      current = await this.inventoryFrames();
    }
  }

  private async inventoryNode(node: unknown, main: string, pending: unknown[]): Promise<void> {
    if (!isObj(node)) return;
    const frame = isObj(node['frame']) ? node['frame'] : {};
    const url = `${str(frame['url']) ?? ''}${str(frame['urlFragment']) ?? ''}`;
    const origin = str(frame['securityOrigin']) ?? '';
    const id = str(frame['id']);
    if (id) this.frames.set(id, [url, origin]);
    if (id && id !== main && sealedFailedUrl(frame)) this.sealedChildren.add(id);
    if (id && id !== main && (extensionOrigin(url) || extensionOrigin(origin))) {
      this.hiddenFrames.set(id, true);
    } else if ((await this.observedFrameProtected(frame)) && !this.residual.has(id ?? ''))
      refuse(PROTECTED_RULES.refusal);
    for (const child of Array.isArray(node['childFrames']) ? node['childFrames'] : []) {
      pending.push(child);
    }
  }

  private inputGate(method: string): void {
    if (method.startsWith('Input.') && (!this.pageObserved || this.pendingFrames.size > 0))
      refuse(UNSETTLED_REFUSAL);
  }

  private fetchParams(): CDPPayload {
    const client = this.clientFetch;
    const patterns = client ? client.patterns : [];
    return {
      patterns: [GUARD_FETCH_PATTERN, ...patterns],
      handleAuthRequests: client?.handleAuthRequests === true,
    };
  }

  block(): void {
    if (this.blockedFlag) return;
    this.blockedFlag = true;
    this.onBlocked();
  }

  async command(
    method: string,
    params: CDPPayload | undefined,
    forward: Send
  ): Promise<CDPPayload> {
    const input = method === 'Runtime.addBinding' ? scopedBinding(params ?? {}) : (params ?? {});
    if (this.blockedFlag) refuse(PROTECTED_RULES.refusal);
    admitPage(method, input);
    if (lockSetup(method)) return this.subscribe(method, input, forward);
    await this.checkOriginRead(method, input);
    await this.gate(method, input);
    await this.admit(method, input);
    const about = method === 'Page.navigate' ? aboutUrl(input['url']) : undefined;
    if (about) return this.openBlank(input, about);
    const rewritten = this.rewrite(method, input);
    if (rewritten === null) return {};
    const settles = FETCH_SETTLES.has(method);
    const pauseId = String(input['requestId']);
    let read: string | undefined;
    if (settles) {
      if (!this.forwarded.has(pauseId)) refuse(PAUSE_REFUSAL);
      this.forwarded.delete(pauseId);
      read = this.bodyReads.delete(pauseId);
    }
    const reroute = this.pendingReroute(method, input, pauseId);
    const seal = await this.sealFor(method, input);
    const binding = await this.bind(method, rewritten);
    await this.gate(method, input);
    this.inputGate(method);
    const revision = this.frameRevision;
    let result: CDPPayload;
    try {
      result = await this.wake.command(
        method,
        params === undefined && binding.params === input ? undefined : binding.params,
        forward
      );
    } catch (err) {
      this.reroutes.delete(pauseId);
      const dropped =
        settles && /Invalid InterceptionId|not found|No such request/i.test(String(err));
      if (dropped) refuse(PAUSE_REFUSAL);
      if (settles) {
        this.forwarded.set(pauseId, true);
        if (read !== undefined) this.bodyReads.set(pauseId, read);
      }
      throw err;
    }
    if (reroute !== undefined) await this.settleReroute(pauseId, reroute);
    if (this.blockedFlag) refuse(PROTECTED_RULES.refusal);
    await this.checkReturn(method, input);
    const opened = await this.after(
      method,
      await this.unseal(seal, method, result ?? {}),
      input,
      revision
    );
    await this.checkReturn(method, input);
    this.documents.learn(opened, binding.document);
    return sealedMetadata(
      method,
      opened,
      this.sealedFailedUrl,
      this.residual.has(this.mainFrameId)
    );
  }

  private async refreshSetupLock(current?: () => boolean, subscription = false): Promise<boolean> {
    const revision = this.frameRevision;
    const probe = ++this.setupProbe;
    const raw = await this.readLive();
    if (
      subscription &&
      !needsSetupHistory(
        raw,
        this.frames.get(this.mainFrameId)?.[0] ?? '',
        this.setupLock || this.sealedEvents
      ) &&
      this.frameRevision === revision &&
      this.setupProbe === probe
    )
      return true;
    const history = await shieldProbe(this.send('Page.getNavigationHistory', {})).catch(() => ({}));
    if (this.blockedFlag) refuse(PROTECTED_RULES.refusal);
    if (this.frameRevision !== revision || this.setupProbe !== probe || (current && !current()))
      return false;
    this.setupLock = setupLocked(raw, history);
    return !this.setupLock;
  }

  private checkSubscription(): Promise<boolean> {
    const active = this.subscriptionCheck;
    if (active && active.revision === this.frameRevision && active.probe === this.setupProbe)
      return active.result;
    const result = this.refreshSetupLock(undefined, true).finally(() => {
      if (this.subscriptionCheck?.result === result) this.subscriptionCheck = undefined;
    });
    this.subscriptionCheck = { revision: this.frameRevision, probe: this.setupProbe, result };
    return result;
  }

  private async subscribe(method: string, input: CDPPayload, forward: Send): Promise<CDPPayload> {
    this.admitUrls(method, input);
    this.admitWorlds(method, input);
    const allowed = await this.checkSubscription();
    if (method === 'Runtime.enable') this.replayAllowed = allowed;
    if (
      [
        'Runtime.enable',
        'Runtime.disable',
        'Page.enable',
        'Page.disable',
        'Page.setLifecycleEventsEnabled',
        'Target.setAutoAttach',
      ].includes(method)
    )
      return {};
    await forward(method, input);
    return {};
  }

  private frameHidden(frame: CDPPayload): boolean {
    return this.frameProtected(str(frame['id']) ?? '') || frameContentProtected(frame);
  }

  private async sealFor(method: string, params: CDPPayload): Promise<Sealed | undefined> {
    if (!sealedRead(method)) return undefined;
    const revision = this.frameRevision;
    const tree = await this.send('Page.getFrameTree', {}).catch(() =>
      refuse(PROTECTED_RULES.refusal)
    );
    await this.resolveTree(tree['frameTree'], revision);
    const frames = frameSets(tree['frameTree'], (frame) => this.frameHidden(frame));
    if (frames.visible.size === 0) refuse(PROTECTED_RULES.refusal);
    const seal: Sealed = { ...frames, nodes: new Set<unknown>() };
    this.seal = seal;
    if (frames.sealed.size === 0) return seal;
    const frameId = params['frameId'];
    if (typeof frameId === 'string' && !frames.visible.has(frameId)) {
      refuse(PROTECTED_RULES.refusal);
    }
    if (method === 'DOMSnapshot.captureSnapshot') return seal;
    const snapshot = await this.send('DOMSnapshot.captureSnapshot', { computedStyles: [] }).catch(
      () => refuse(PROTECTED_RULES.refusal)
    );
    seal.nodes = sealedNodes(snapshot, frames.visible);
    if (seal.nodes.size === 0) return seal;
    if (wholePage(method)) refuse(PROTECTED_RULES.refusal);
    const { backend, dom, objects } = nodeSelectors(params);
    const ids: unknown[] = [...backend];
    for (const nodeId of dom) ids.push(await this.backendOf({ nodeId }, true));
    for (const objectId of objects) ids.push(await this.backendOf({ objectId }, false));
    if (ids.some((id) => seal.nodes.has(id))) refuse(PROTECTED_RULES.refusal);
    return seal;
  }

  private async backendOf(params: CDPPayload, strict: boolean): Promise<unknown> {
    try {
      const answer = await this.send('DOM.describeNode', params);
      return isObj(answer['node']) ? answer['node']['backendNodeId'] : undefined;
    } catch (error) {
      if (strict) throw error;
      return undefined;
    }
  }

  private async unseal(
    seal: Sealed | undefined,
    method: string,
    result: CDPPayload
  ): Promise<CDPPayload> {
    if (!seal) return result;
    if (method === 'DOMSnapshot.captureSnapshot') return pruneSnapshot(result, seal.visible);
    if (seal.sealed.size === 0) return result;
    this.cutNodes(pruneSealed(result, seal));
    if (seal.nodes.size === 0) return result;
    if (seal.nodes.has(result['backendNodeId']) || seal.sealed.has(str(result['frameId']) ?? '')) {
      refuse(PROTECTED_RULES.refusal);
    }
    const nodeId = result['nodeId'];
    if (typeof nodeId === 'number' && seal.nodes.has(await this.backendOf({ nodeId }, false))) {
      refuse(PROTECTED_RULES.refusal);
    }
    if (Array.isArray(result['nodeIds'])) {
      const kept: unknown[] = [];
      for (const id of result['nodeIds']) {
        if (!seal.nodes.has(await this.backendOf({ nodeId: id }, false))) kept.push(id);
      }
      result['nodeIds'] = kept;
    }
    return result;
  }

  private cutNodes(ids: number[]): void {
    for (const id of ids) this.cut.add(id);
    while (this.cut.size > 100000) this.cut.delete(this.cut.values().next().value);
  }

  private async sealEvent(method: string, params: CDPPayload): Promise<boolean> {
    if (method === 'DOM.documentUpdated') {
      this.cut.clear();
      return true;
    }
    try {
      await this.sealFor(method, {
        ...params,
        nodeId:
          params['nodeId'] ??
          params['parentId'] ??
          params['parentNodeId'] ??
          params['hostId'] ??
          params['insertionPointId'],
      });
    } catch {
      return false;
    }
    if (sealedEvent(params, this.cut)) {
      this.cutNodes(boundIds(params));
      return false;
    }
    const last = this.seal;
    const seal: Seal = {
      nodes: last?.nodes ?? new Set(),
      sealed: {
        has: (id) => this.frameProtected(str(id) ?? '') || last?.sealed.has(str(id) ?? '') === true,
      },
      visible: {
        has: (id) => {
          const frame = str(id) ?? '';
          if (!frame || this.frameProtected(frame)) return false;
          return this.frames.has(frame) || last?.visible.has(frame) === true;
        },
      },
    };
    try {
      this.cutNodes(pruneSealed(params, seal));
    } catch {
      return false;
    }
    return true;
  }

  private pendingReroute(
    method: string,
    params: CDPPayload,
    id: string
  ): Promise<boolean> | undefined {
    if (method !== 'Fetch.continueRequest' || params['url'] === undefined) return undefined;
    return new Promise<boolean>((resolve) => this.reroutes.set(id, resolve));
  }

  private async settleReroute(id: string, reroute: Promise<boolean>): Promise<void> {
    const late = new Promise<boolean>((resolve) => setTimeout(resolve, 10000, true));
    const allowed = await Promise.race([reroute, late]);
    this.reroutes.delete(id);
    if (!allowed) refuse(REROUTE_REFUSAL);
  }

  private rerouted(paused: CDPPayload, id: string): boolean {
    const waiting = this.reroutes.get(id);
    const settled =
      paused['responseStatusCode'] !== undefined || paused['responseErrorReason'] !== undefined;
    if (!waiting || !settled) return false;
    this.reroutes.delete(id);
    const url = requestUrl(paused) ?? '';
    const named = urlProtected(url) || headersNameProtected(paused['responseHeaders'], url);
    waiting(!named);
    if (!named) return false;
    const networkId = str(paused['networkId']);
    if (networkId) this.requests.set(networkId, true);
    this.answer('Fetch.failRequest', { requestId: id, errorReason: 'BlockedByClient' });
    return true;
  }

  visibleContexts(): CDPPayload[] {
    return this.replayAllowed && !this.blockedFlag && !this.setupLock && !this.sealedEvents
      ? this.worlds.visible()
      : [];
  }

  private async frameOf(frameId: string | undefined): Promise<CDPPayload | undefined> {
    const tree = await this.send('Page.getFrameTree', {});
    return frameIn(tree['frameTree'], frameId);
  }

  async popupInfo(info: CDPPayload): Promise<CDPPayload> {
    const withheld = redacted(info);
    try {
      const root = await this.frameOf(undefined);
      if (
        !root?.['loaderId'] ||
        root['url'] !== info['url'] ||
        urlProtected(str(root['securityOrigin']) ?? '')
      )
        return withheld;
      const answer = await this.readWorld(str(root['id']) ?? '', '[self.origin, document.title]');
      if (
        !Array.isArray(answer) ||
        typeof answer[0] !== 'string' ||
        !answer[0] ||
        urlProtected(answer[0]) ||
        typeof answer[1] !== 'string'
      )
        return withheld;
      if ((await this.frameOf(undefined))?.['loaderId'] === root['loaderId'] && !this.blocked)
        return { ...info, title: answer[1] };
    } catch {}
    return withheld;
  }

  private async readWorld(frameId: string, expression: string): Promise<unknown> {
    const world = await this.send('Page.createIsolatedWorld', { frameId, worldName: ABOUT_WORLD });
    if (!Number.isInteger(world['executionContextId'])) throw new Error('no isolated world');
    const answer = await this.send('Runtime.evaluate', {
      expression,
      contextId: world['executionContextId'],
      returnByValue: true,
    });
    const result = answer['result'];
    if (answer['exceptionDetails'] !== undefined) throw new Error('no world result');
    return isObj(result) ? result['value'] : undefined;
  }

  private async documentOrigin(frameId: string): Promise<string> {
    const value = await this.readWorld(frameId, 'self.origin');
    if (typeof value !== 'string') throw new Error('no origin');
    return value;
  }

  private async frameOrigin(frame: CDPPayload): Promise<string> {
    const id = str(frame['id']) ?? '';
    const revision = this.frameRevision;
    const loader = str(frame['loaderId']);
    const origin = await shieldProbe(this.documentOrigin(id).then((origin) => ({ origin }))).then(
      (reply) => str(reply['origin']),
      () => undefined
    );
    const current = await this.frameOf(id);
    if (!loader || current?.['loaderId'] !== loader || this.frameRevision !== revision)
      refuse(UNSETTLED_REFUSAL);
    if (frameProtected(current ?? {})) {
      this.hiddenFrames.set(id, true);
      this.residual.delete(id);
      refuse(PROTECTED_RULES.refusal);
    }
    const result = origin ?? str(current?.['securityOrigin']) ?? '';
    const failed = origin === undefined && needsOrigin(current ?? {});
    if (failed) this.residual.set(id, loader);
    if (this.residual.get(id) === loader) {
      this.frames.set(id, [str(frame['url']) ?? '', result]);
      if (
        frameContentProtected({
          ...current,
          securityOrigin: result,
          originRead: failed ? 'failed' : 'ok',
        })
      )
        this.hiddenFrames.set(id, true);
      else this.hiddenFrames.delete(id);
      if (!failed) this.residual.delete(id);
    }
    return result;
  }

  private async resolveTree(tree: unknown, revision = this.frameRevision): Promise<void> {
    const check = () => {
      if (this.frameRevision !== revision) refuse(UNSETTLED_REFUSAL);
    };
    check();
    await resolveFrameOrigins(
      tree,
      (_id, frame) => this.frameOrigin(frame),
      (frame) => {
        check();
        const id = str(frame['id']) ?? '';
        const loader = str(frame['loaderId']) ?? '';
        if (this.residual.get(id) === loader && !needsOrigin(frame)) {
          this.frames.set(id, [str(frame['url']) ?? '', str(frame['securityOrigin']) ?? '']);
          if (frameContentProtected(frame)) this.hiddenFrames.set(id, true);
          else this.hiddenFrames.delete(id);
          this.residual.delete(id);
        }
      }
    );
    check();
  }

  private async observedFrameProtected(frame: CDPPayload): Promise<boolean> {
    if (frame['parentId'] ? frameContentProtected(frame) : frameAccessProtected(frame)) return true;
    if (!needsOrigin(frame)) return false;
    frame['securityOrigin'] = await this.frameOrigin(frame);
    return this.residual.has(str(frame['id']) ?? '') || frameProtected(frame);
  }

  private async openBlank(params: CDPPayload, about: URL): Promise<CDPPayload> {
    if (about.pathname !== 'blank') refuse(ABOUT_OTHER);
    const url = about.href;
    const before = await this.frameOf(str(params['frameId']));
    if (!before) throw new Error('No frame with given id found');
    const frameId = str(before['id']) ?? '';
    const world = await this.send('Page.createIsolatedWorld', { frameId, worldName: ABOUT_WORLD });
    const ran = await this.send('Runtime.evaluate', {
      expression: `location.assign(${JSON.stringify(url)})`,
      contextId: world['executionContextId'],
    });
    if (ran['exceptionDetails'] !== undefined) refuse(ABOUT_STUCK);
    const current = `${str(before['url']) ?? ''}${str(before['urlFragment']) ?? ''}`;
    if (sameDocument(current, url)) return { frameId };
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const now = await this.frameOf(frameId);
      if (!now || now['loaderId'] === before['loaderId']) continue;
      if (this.blockedFlag || (await this.observedFrameProtected(now))) {
        refuse(PROTECTED_RULES.refusal);
      }
      return { frameId, loaderId: now['loaderId'], isDownload: false };
    }
    refuse(ABOUT_STUCK);
  }

  private async prove(tree: unknown): Promise<void> {
    for (const context of this.worlds.bindingContexts()) {
      const unique = str(context['uniqueId']);
      const frame = this.documents.frameOf(context, tree);
      const current = this.documents.current(
        this.documents.contexts.get(context['id'] as number),
        tree
      );
      if (
        unique === undefined ||
        (this.documents.proven.has(unique) && current) ||
        !frame ||
        urlProtected(str(frame['url']) ?? '') ||
        urlProtected(str(frame['securityOrigin']) ?? '')
      )
        continue;
      if (!current && context['origin'] !== frame['securityOrigin'] && frame['url'] !== ERROR_PAGE)
        continue;
      let answer: CDPPayload;
      try {
        answer = await shieldProbe(
          this.send('Runtime.evaluate', {
            expression: '({})',
            uniqueContextId: unique,
            objectGroup: 'slicc:document-binding',
          })
        );
      } catch (error) {
        if (!current) continue;
        throw error;
      }
      if (!current) {
        const checked = await shieldProbe(this.send('Page.getFrameTree', {}));
        if (frameIn(checked['frameTree'], str(frame['id']))?.['loaderId'] !== frame['loaderId'])
          continue;
        this.documents.frame(frame);
        this.documents.context(context);
      }
      const remote = isObj(answer['result']) ? answer['result'] : {};
      const objectId = remote['objectId'];
      if (!this.documents.proof(context, objectId)) refuse(UNSEEN_CONTEXT);
      void this.send('Runtime.releaseObject', { objectId }).catch(() => undefined);
    }
  }

  private async bind(
    method: string,
    params: CDPPayload
  ): Promise<{ params: CDPPayload; document: DocumentRef | undefined }> {
    if (method.startsWith('Input.') && (!this.pageObserved || this.pendingFrames.size > 0))
      refuse(UNSETTLED_REFUSAL);
    if (!sealedRead(method) && !method.startsWith('Runtime.'))
      return { params, document: undefined };
    const tree = await shieldProbe(this.send('Page.getFrameTree', {})).catch(() =>
      refuse(UNSETTLED_REFUSAL)
    );
    const root = frameIn(tree['frameTree'], undefined);
    if (urlProtected(str(root?.['url']) ?? '') || urlProtected(str(root?.['securityOrigin']) ?? ''))
      refuse(PROTECTED_RULES.refusal);
    await this.prove(tree['frameTree']);
    return this.documents.bind(
      method,
      params,
      this.worlds.bindingContexts(),
      tree['frameTree'],
      str(root?.['id']) ?? this.mainFrameId
    );
  }

  private retryReady(): boolean {
    return (
      !this.blockedFlag &&
      this.frames.get(this.mainFrameId)?.[0] !== ERROR_PAGE &&
      this.pendingFrames.size === 0 &&
      this.startedFrames.size === 0
    );
  }

  private commitMismatch(tab: ChromeTab, historyUrl?: string): boolean {
    const committed = this.frames.get(this.mainFrameId)?.[0];
    if (committed === tab.url && isProtectedUrl(tab.url)) return false;
    const pending = historyUrl || tab.pendingUrl;
    return Boolean(committed && (committed !== tab.url || (pending && committed !== pending)));
  }

  private async retryShown(error: unknown): Promise<ChromeTab> {
    const deadline = Date.now() + 250;
    const check = () => {
      if (!this.retryReady() || Date.now() >= deadline) throw error;
    };
    const work = async () => {
      for (;;) {
        check();
        await new Promise<void>((resolve) =>
          setTimeout(resolve, Math.min(10, deadline - Date.now()))
        );
        check();
        const fresh = await this.readLive();
        check();
        let historyUrl: string | undefined;
        try {
          this.refuseShown(fresh);
          await this.protectedHistory((url) => {
            historyUrl = url;
          });
          check();
          return fresh;
        } catch (next) {
          if (!(next instanceof Error) || next.message !== PROTECTED_RULES.refusal) throw error;
          if (!this.commitMismatch(fresh, historyUrl)) throw error;
        }
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work(),
        new Promise<ChromeTab>((_, reject) => {
          timer = setTimeout(() => reject(error), 250);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async gate(method: string, params: CDPPayload): Promise<void> {
    if (BROWSER_LEVEL.has(method)) return;
    if (FETCH_SETTLES.has(method)) {
      this.admitSettle(params);
      return;
    }
    let tab = await this.readLive();
    if (this.setupLock && errorContentMethod(method, tab.url, params)) {
      await this.refreshSetupLock();
      if (this.setupLock) refuse(PROTECTED_RULES.refusal);
    }
    const confirmed = await this.confirmedError(tab);
    if (
      errorContentMethod(method, tab.url, params) &&
      (this.sealedFailedUrl ||
        (confirmed && frameContentProtected({ url: ERROR_PAGE, unreachableUrl: tab.url })))
    )
      refuse(PROTECTED_RULES.refusal);
    let historyUrl: string | undefined;
    try {
      this.refuseShown(confirmed ? errorView(tab) : tab);
      if (method.startsWith('Input.') && tab.status === 'loading') refuse(UNSETTLED_REFUSAL);
      if (tab.status === 'loading' && !confirmed) {
        await this.protectedHistory((url) => {
          historyUrl = url;
        });
      }
    } catch (error) {
      if (!(error instanceof Error) || error.message !== PROTECTED_RULES.refusal) throw error;
      if (confirmed || !this.retryReady() || !this.commitMismatch(tab, historyUrl)) throw error;
      tab = await this.retryShown(error);
      if (method.startsWith('Input.') && tab.status === 'loading') refuse(UNSETTLED_REFUSAL);
    }
  }

  private async readLive(): Promise<ChromeTab> {
    let tab: ChromeTab | undefined;
    try {
      tab = await this.readTab();
    } catch {
      refuse(PROTECTED_RULES.refusal);
    }
    if (!tab) refuse(PROTECTED_RULES.refusal);
    return tab;
  }

  private failedAt(url: string): boolean {
    if (!url) return false;
    return this.failedDocuments.has(unfragmented(url));
  }

  private failedView(tab: ChromeTab): ChromeTab {
    if (!this.failedAt(tab.url ?? '')) return tab;
    const pendingUrl = this.failedAt(tab.pendingUrl ?? '') ? '' : tab.pendingUrl;
    return { ...tab, url: ERROR_PAGE, title: '', pendingUrl };
  }

  private refuseShown(tab: ChromeTab): void {
    if (isProtectedTarget(tab.url ?? '') || isProtectedTarget(tab.pendingUrl ?? ''))
      refuse(PROTECTED_RULES.refusal);
  }

  private admitSettle(params: CDPPayload | undefined): void {
    const stored = this.pausedUrls.get(str(params?.['requestId']) ?? '') ?? '';
    if (stored !== '' && urlProtected(stored)) refuse(PROTECTED_RULES.refusal);
    const next = str(params?.['url']);
    if (next !== undefined && urlProtected(next)) refuse(PROTECTED_RULES.refusal);
  }

  private async confirmedError(tab: ChromeTab): Promise<boolean> {
    const url = tab.url ?? '';
    if (!this.failedAt(url) && !isProtectedTarget(url)) return false;
    const tree = await shieldProbe(this.send('Page.getFrameTree', {})).catch(() => undefined);
    const root = tree?.['frameTree'];
    const frame = isObj(root) && isObj(root['frame']) ? root['frame'] : undefined;
    if (!isObj(frame) || str(frame['url']) !== ERROR_PAGE) return false;
    const unreachable = str(frame['unreachableUrl']);
    return unreachable !== undefined && unfragmented(unreachable) === unfragmented(url);
  }

  private async protectedHistory(onRefused?: (url: string) => void): Promise<void> {
    const history = await this.send('Page.getNavigationHistory', {}).catch(() =>
      refuse(UNSETTLED_REFUSAL)
    );
    const entries = Array.isArray(history['entries']) ? history['entries'] : [];
    const index = history['currentIndex'];
    const entry = typeof index === 'number' ? entries[index] : undefined;
    if (!isObj(entry) || typeof entry['url'] !== 'string' || !entry['url'])
      refuse(UNSETTLED_REFUSAL);
    if (urlProtected(entry['url'])) {
      this.setupProbe++;
      this.setupLock = true;
      onRefused?.(entry['url']);
      refuse(PROTECTED_RULES.refusal);
    }
  }

  private async checkOriginRead(method: string, params: CDPPayload): Promise<void> {
    if (!this.residual.size || !originContentMethod(method, params)) return;
    for (const id of new Set([this.mainFrameId, str(params['frameId'])])) {
      if (!id || !this.residual.has(id)) continue;
      const frame = await this.frameOf(id);
      if (!frame || (await this.observedFrameProtected(frame))) refuse(PROTECTED_RULES.refusal);
    }
  }

  private async checkContent(method: string, params: CDPPayload = {}): Promise<void> {
    if (method === 'Page.getFrameTree' && (await this.confirmedError(await this.readLive())))
      return;
    if (method === 'IO.read' && this.streams.get(str(params['handle']) ?? '')?.page === false)
      return;
    const reads = errorPageRead(method);
    const frameId = str(params['frameId']);
    if (!reads && frameId === undefined) return;
    const tree =
      reads && !method.startsWith('Runtime.')
        ? await this.witnessed(frameId, !method.startsWith('Debugger.'))
        : await this.contentTree();
    if (frameId !== undefined) {
      const frame = frameIn(tree.frameTree, frameId);
      if (this.residual.has(frameId)) await this.resolveTree(tree.frameTree);
      if (!frame || (await this.observedFrameProtected(frame)) || this.frameProtected(frameId))
        refuse(PROTECTED_RULES.refusal);
    }
    if (reads && tree.sealed) refuse(PROTECTED_RULES.refusal);
  }

  private async witnessed(frameId: string | undefined, empty: boolean): Promise<ContentTree> {
    const epoch = this.epoch;
    const frames = await this.contentFrames(empty);
    if (frames.length === 0) return this.blobTree();
    const key = framesKey(frames);
    const cached = this.content;
    if (
      key !== undefined &&
      cached?.key === key &&
      cached.epoch === this.epoch &&
      (frameId === undefined || frameIn(cached.frameTree, frameId))
    )
      return cached;
    const tree = await this.contentTree();
    if (key !== undefined) {
      const confirmed = framesKey(await this.contentFrames());
      if (confirmed === key && epoch === this.epoch) this.content = { ...tree, key, epoch };
    }
    return tree;
  }

  private async contentFrames(empty = false): Promise<unknown[]> {
    const read = await shieldProbe(
      Promise.resolve()
        .then(() => this.readFrames())
        .then((frames) => ({ frames }))
    ).catch(() => refuse(UNSETTLED_REFUSAL));
    const frames = read['frames'];
    if (!Array.isArray(frames) || (!empty && frames.length === 0)) refuse(UNSETTLED_REFUSAL);
    for (const frame of frames) {
      if (!isObj(frame) || frame['errorOccurred'] !== true) continue;
      if (urlProtected(str(frame['url']) ?? '') || errorUrlProtected(frame['url']))
        refuse(PROTECTED_RULES.refusal);
    }
    return frames;
  }

  blobFrameProtected(tree: unknown): boolean {
    return blobTreeProtected(tree, (frame) => this.frameProtected(str(frame['id']) ?? ''));
  }

  private async blobTree(): Promise<ContentTree> {
    const tab = await this.readLive();
    const url = tab.url ?? '';
    const origin = blobOrigin(url);
    if (!origin || (tab.pendingUrl && tab.pendingUrl !== url)) refuse(UNSETTLED_REFUSAL);
    const revision = this.frameRevision;
    const tree = await this.contentTree();
    const root = frameIn(tree.frameTree, undefined);
    if (root?.['url'] !== url || root['securityOrigin'] !== origin) refuse(UNSETTLED_REFUSAL);
    await this.resolveTree(tree.frameTree, revision);
    if (this.blobFrameProtected(tree.frameTree)) refuse(PROTECTED_RULES.refusal);
    return tree;
  }

  private async contentTree(): Promise<ContentTree> {
    const tree = await shieldProbe(this.send('Page.getFrameTree', {})).catch(() =>
      refuse(UNSETTLED_REFUSAL)
    );
    const root = frameIn(tree['frameTree'], undefined);
    const url = str(root?.['url']);
    const origin = str(root?.['securityOrigin']);
    if (!root || !str(root['id']) || !url || origin === undefined) refuse(UNSETTLED_REFUSAL);
    return {
      frameTree: tree['frameTree'],
      sealed: frameContentProtected(root) || treeNamesProtected(tree['frameTree'], true),
    };
  }

  private async checkReturn(method: string, params: CDPPayload): Promise<void> {
    if (
      this.blockedFlag ||
      (this.sealedDocument &&
        errorContentMethod(method, undefined, params) &&
        !FETCH_SETTLES.has(method))
    )
      refuse(PROTECTED_RULES.refusal);
    await this.checkContent(method, params);
    if (contentResult(method) && !FETCH_SETTLES.has(method)) await this.committed();
  }

  private async committed(): Promise<void> {
    const tab = await this.readLive();
    if (await this.confirmedError(tab)) {
      this.refuseShown(errorView(tab));
      return;
    }
    this.refuseShown(tab);
    const url = tab.url ?? '';
    const wrapped = PROTECTED_RULES.innerSchemes.some((scheme) => url.startsWith(`${scheme}:`));
    if (!wrapped && tab.pendingUrl && tab.pendingUrl !== url) return;
    await this.protectedHistory();
  }

  private async admit(method: string, params: CDPPayload): Promise<void> {
    if (method === 'Network.setBypassServiceWorker' && params['bypass'] !== true) {
      refuse("service workers stay bypassed so seven's pages cannot load from cache");
    }
    this.admitUrls(method, params);
    if (namesProtectedStorage(params)) refuse(PROTECTED_RULES.refusal);
    this.admitFrame(params);
    this.admitWorlds(method, params);
    this.admitRequestIds(method, params);
    if (method === 'Page.navigateToHistoryEntry') await this.admitHistory(params);
    if (!(this.sealedDocument && sealedSetup(method))) await this.checkContent(method, params);
    if (ERROR_PAGE_READS.has(method)) {
      const tree = await this.send('Page.getFrameTree', {});
      if (treeNamesProtected(tree['frameTree'])) refuse(PROTECTED_RULES.refusal);
    }
  }

  private admitUrls(method: string, params: CDPPayload): void {
    if ((COOKIE_SETTERS.has(method) || COOKIE_READERS.has(method)) && cookieUrlUnparseable(params))
      refuse(PROTECTED_RULES.unparseableRefusal);
    if (COOKIE_SETTERS.has(method)) {
      if (cookieRefused(params)) refuse(COOKIES_REFUSAL);
      return;
    }
    const url = str(params['url']);
    refuseUnparseableDestination(url);
    if (NAVIGATES.has(method) && url !== undefined && url !== '' && !URL.canParse(url)) {
      refuse("a relative url would open one of the extension's own pages");
    }
    if (NAVIGATES.has(method) && wrapsAbout(url, PROTECTED_RULES.innerSchemes)) {
      refuse(ABOUT_WRAPPED);
    }
    if (url && urlProtected(url, method.startsWith('Debugger.'))) refuse(PROTECTED_RULES.refusal);
  }

  private admitFrame(params: CDPPayload): void {
    const frameId = str(params['frameId']);
    if (frameId && this.frameProtected(frameId) && !this.residual.has(frameId))
      refuse(PROTECTED_RULES.refusal);
  }

  private admitWorlds(method: string, params: CDPPayload): void {
    if (profiled(method) && this.worlds.foreign) refuse(PROFILED);
    if (params['worldName'] === ABOUT_WORLD) refuse(RESERVED_WORLD);
    if (this.worlds.named(params['worldName'])) refuse(WORLD);
    const reason = this.worlds.refusal(params);
    if (reason) refuse(reason);
  }

  private admitPaused(method: string, id: string, params: CDPPayload): void {
    if (answerNamesProtected(params, this.pausedUrls.get(id) ?? '')) {
      refuse(PROTECTED_RULES.refusal);
    }
    if (!FETCH_READS.has(method)) return;
    if (this.namedBodies.has(id)) refuse(PROTECTED_RULES.refusal);
    const read = this.bodyReads.get(id);
    if (read !== undefined && read !== method) refuse(BODY_READ_REFUSAL);
    this.bodyReads.set(id, method);
  }

  private admitRequestIds(method: string, params: CDPPayload): void {
    if (FETCH_ANSWERS.has(method)) {
      const id = str(params['requestId']);
      if (!id || !this.forwarded.has(id)) refuse(PAUSE_REFUSAL);
      this.admitPaused(method, id, params);
      return;
    }
    if (BODY_METHODS.has(method)) {
      const id = requestKey(params);
      if (id && this.sealedRequests.has(id)) refuse(PROTECTED_RULES.refusal);
      const state = id ? this.requests.get(id) : undefined;
      if (state === undefined) refuse(UNSEEN_REFUSAL);
      if (state) refuse(PROTECTED_RULES.refusal);
      return;
    }
    if (method === 'IO.read' && !this.streams.has(str(params['handle']) ?? ''))
      refuse(STREAM_REFUSAL);
  }

  private async admitHistory(params: CDPPayload): Promise<void> {
    const history = await this.send('Page.getNavigationHistory', {});
    const entries = Array.isArray(history['entries']) ? history['entries'] : [];
    const entry = entries.find((e) => isObj(e) && e['id'] === params['entryId']);
    const url = isObj(entry) ? (str(entry['url']) ?? '') : '';
    if (urlProtected(url)) refuse(PROTECTED_RULES.refusal);
  }

  private rewrite(method: string, params: CDPPayload): CDPPayload | null {
    if (method === 'Fetch.enable') {
      const patterns = Array.isArray(params['patterns'])
        ? params['patterns']
        : [{ urlPattern: '*' }];
      this.clientFetch = { patterns, handleAuthRequests: params['handleAuthRequests'] === true };
      return this.fetchParams();
    }
    if (method === 'Fetch.disable') {
      this.clientFetch = null;
      void this.send('Fetch.enable', this.fetchParams()).catch(() => this.block());
      return null;
    }
    if (method === 'Fetch.continueRequest' && params['url'] !== undefined) {
      return { ...params, interceptResponse: true };
    }
    if (method === 'Page.addScriptToEvaluateOnNewDocument') {
      return { ...params, source: initScriptGuard() + (str(params['source']) ?? '') };
    }
    if (method === 'Page.addScriptToEvaluateOnLoad') {
      return { ...params, scriptSource: initScriptGuard() + (str(params['scriptSource']) ?? '') };
    }
    return params;
  }

  private async targetInfo(info: CDPPayload): Promise<CDPPayload> {
    if (isProtectedTargetType(info['type'])) refuse(PROTECTED_RULES.refusal);
    const sealed = this.sealedInfo(info);
    if (sealed) return sealed;
    if (inheritedDocument(info)) return this.popupInfo(info);
    return isProtectedTarget(str(info['url']) ?? '') ? redacted(info) : info;
  }

  private async after(
    method: string,
    result: CDPPayload,
    params: CDPPayload,
    revision = this.frameRevision
  ): Promise<CDPPayload> {
    if (method === 'Page.captureSnapshot') {
      const data = (str(result['data']) ?? '').replace(/=\r?\n/g, '');
      if (redactText(data) !== data) refuse(PROTECTED_RULES.refusal);
    }
    this.worlds.learn(result);
    if (method === 'Page.createIsolatedWorld') this.worlds.seen(result['executionContextId']);
    const stream = str(result['stream']);
    if (stream) {
      const opened = new UrlStream();
      opened.page = !BODY_METHODS.has(method);
      this.streams.set(stream, opened);
    }
    const resource = result['resource'];
    const resourceStream = isObj(resource) ? str(resource['stream']) : undefined;
    if (resourceStream) this.streams.set(resourceStream, new UrlStream());
    if (method === 'Page.getFrameTree' || method === 'Page.getResourceTree') {
      if (method === 'Page.getFrameTree' && revision !== this.frameRevision) {
        revision = this.frameRevision;
        result['frameTree'] = (await this.send(method, {}))['frameTree'];
      }
      await this.resolveTree(result['frameTree'], revision);
      this.pruneFrames(result['frameTree']);
    }
    if (COOKIE_READERS.has(method)) dropProtectedCookies(result);
    if (method === 'Page.getNavigationHistory') redactHistory(result);
    if (method === 'Target.getTargetInfo' && isObj(result['targetInfo']))
      result['targetInfo'] = await this.targetInfo(result['targetInfo']);
    if (method === 'Network.streamResourceContent') {
      return this.networkStreams.buffer(str(params['requestId']) ?? '', result);
    }
    const read = method === 'IO.read' ? this.streams.get(str(params['handle']) ?? '') : undefined;
    return read ? streamRead(read, result) : result;
  }

  private projectFailedRead(method: string, p: CDPPayload): ShieldEvent[] | undefined {
    if (
      !sealedPayload(
        method,
        p,
        this.mainFrameId,
        this.residual.has(this.mainFrameId),
        this.sealedRequests,
        this.setupLock
      )
    )
      return undefined;
    const id = str(p['requestId']);
    if (id) this.requests.set(id, true);
    const projected = sealedEventParams(method, p);
    return projected ? [{ method, params: projected }] : [];
  }

  onEvent(method: string, params: CDPPayload | undefined): ShieldEvent[] | Promise<ShieldEvent[]> {
    if (this.blockedFlag) return [];
    const p = params ?? {};
    if (invalidates(method, p)) this.invalidate();
    return this.projectFailedRead(method, p) ?? this.trackEvent(method, p);
  }

  private trackEvent(method: string, p: CDPPayload): ShieldEvent[] | Promise<ShieldEvent[]> {
    const id = str(p['requestId']) ?? '';
    if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      this.networkStreams.end(id);
    }
    if (method === 'Network.dataReceived' && typeof p['data'] === 'string') {
      try {
        this.networkStreams.read(id, p['data']);
      } catch {
        return [];
      }
    }
    if (method === 'Fetch.requestPaused') return this.onPaused(p);
    if (method === 'Fetch.authRequired') return this.onAuth(p);
    if (this.wake.hides(method, p)) return [];
    if (['Page.frameAttached', 'Page.frameDetached', 'Page.frameNavigated'].includes(method))
      this.frameRevision++;
    if (method === 'Page.frameAttached') return this.onAttached(p);
    if (method === 'Page.frameDetached') {
      this.residual.delete(str(p['frameId']) ?? '');
      this.sealedChildren.delete(str(p['frameId']) ?? '');
    }
    if (method === 'Page.frameNavigated' && isObj(p['frame'])) {
      const frame = p['frame'];
      const id = str(frame['id']);
      if (id) this.residual.delete(id);
      if (id && needsOrigin(frame)) {
        const revision = this.frameRevision;
        this.documents.frame(frame);
        this.hiddenFrames.set(id, true);
        this.residual.set(id, str(frame['loaderId']) ?? '');
        return this.frameOrigin(frame).then(
          (origin) =>
            revision !== this.frameRevision
              ? []
              : this.routeEvent(method, { ...p, frame: { ...frame, securityOrigin: origin } }, ''),
          () => []
        );
      }
    }
    return this.routeEvent(method, p, id);
  }

  private routeEvent(
    method: string,
    p: CDPPayload,
    id: string
  ): ShieldEvent[] | Promise<ShieldEvent[]> {
    if (
      (method === 'Network.webSocketFrameReceived' ||
        method === 'Network.webSocketFrameSent' ||
        method === 'Network.dataReceived') &&
      (this.requestOwners.get(id) !== false || this.requests.get(id) !== false)
    )
      return [];
    this.track(p);
    if (
      this.watchCommit(method, p) ||
      (this.sealedEvents && sealedContentEvent(method)) ||
      (profiled(method) && this.worlds.foreign) ||
      this.worlds.hides(p)
    )
      return [];
    if (this.frameProtected(this.eventFrame(p))) {
      if (id) {
        this.requestOwners.set(id, true);
        this.requests.set(id, true);
      }
      return [];
    }
    const pending = this.subscriptionCheck;
    if (pending && !this.sealedEvents && holdSetupEvent(method)) {
      return orderedSetupEvent(pending, async () => {
        const ok = await releaseSetupEvent(
          pending.result,
          () =>
            !this.blockedFlag &&
            pending.revision === this.frameRevision &&
            pending.probe === this.setupProbe
        );
        return ok ? this.finishEvent(method, p) : [];
      });
    }
    return this.finishEvent(method, p);
  }

  private finishEvent(method: string, params: CDPPayload): ShieldEvent[] | Promise<ShieldEvent[]> {
    if (DISCOVERY_EVENTS.has(method)) return [];
    if (
      this.setupLock &&
      method === 'Page.frameNavigated' &&
      isObj(params['frame']) &&
      !params['frame']['parentId']
    ) {
      const loader = params['frame']['loaderId'];
      const current = () =>
        !!loader &&
        !this.blockedFlag &&
        this.documents.frames.get(this.mainFrameId)?.loaderId === loader &&
        !this.sealedDocument;
      const check = confirmRecovery(() => this.refreshSetupLock(current), current);
      this.unlocking = check;
      return check
        .then(
          () => this.deliver({ method, params }),
          () => []
        )
        .finally(() => {
          if (this.unlocking === check) this.unlocking = undefined;
        });
    }
    if (this.setupLock && sealedContentEvent(method)) {
      const revision = this.frameRevision;
      return (
        this.unlocking?.then(
          () =>
            this.setupLock || this.blockedFlag || this.frameRevision !== revision
              ? []
              : this.finishEvent(method, params),
          () => []
        ) ?? []
      );
    }
    if (errorPageRead(method)) return this.finishRead(method, params);
    if (!method.startsWith('Target.')) return this.deliver({ method, params });
    if (isObj(params['targetInfo']) && isProtectedTargetType(params['targetInfo']['type']))
      return [];
    return [this.redactTarget(method, params)];
  }

  private finishRead(method: string, params: CDPPayload): Promise<ShieldEvent[]> {
    return this.checkContent(method, params).then(
      async () => {
        if (sealedRead(method) && !(await this.sealEvent(method, params))) return [];
        return this.deliver({ method, params });
      },
      () => []
    );
  }

  private initiatedByProtected(paused: CDPPayload): boolean {
    const frameId = str(paused['frameId']) ?? '';
    const prior = this.fetchOwners.get(str(paused['requestId']) ?? '');
    const network = this.requestOwners.get(str(paused['networkId']) ?? '');
    if (
      this.frameProtected(frameId) ||
      network === true ||
      prior === true ||
      (this.unplacedOwner(frameId) && network !== false && prior !== false)
    )
      return true;
    const request = paused['request'];
    const headers = isObj(request) && isObj(request['headers']) ? request['headers'] : {};
    return Object.entries(headers).some(([name, value]) => {
      const lower = name.toLowerCase();
      return (
        (lower === 'referer' || lower === 'origin') &&
        value !== 'null' &&
        urlProtected(str(value) ?? '')
      );
    });
  }

  private onPaused(paused: CDPPayload): ShieldEvent[] {
    const id = str(paused['requestId']) ?? '';
    if (this.rerouted(paused, id)) return [];
    const protectedUrl = urlProtected(requestUrl(paused) ?? '');
    const protectedOwner = this.initiatedByProtected(paused);
    const tainted = protectedUrl || protectedOwner;
    this.fetchOwners.set(id, tainted);
    const networkId = str(paused['networkId']);
    if (networkId) {
      this.requestOwners.set(
        networkId,
        protectedOwner || this.requestOwners.get(networkId) === true
      );
      this.requests.set(networkId, tainted || this.requests.get(networkId) === true);
    }
    if (protectedUrl && paused['resourceType'] === 'Document') {
      this.failedDocuments.clear();
      this.failedDocuments.set((requestUrl(paused) ?? '').split('#')[0] ?? '', true);
      this.answer('Fetch.failRequest', { requestId: id, errorReason: 'BlockedByClient' });
      return [];
    }
    if (
      (networkId && this.requests.get(networkId) === true) ||
      headersNameProtected(paused['responseHeaders'], requestUrl(paused))
    ) {
      this.namedBodies.set(id, true);
      if (networkId) this.requests.set(networkId, true);
    }
    const wanted =
      this.clientFetch?.patterns.some((pattern) => patternMatches(pattern, paused)) === true;
    if (tainted || this.blockedFlag || !wanted) {
      this.answer('Fetch.continueRequest', { requestId: id });
      return [];
    }
    this.forwarded.set(id, true);
    this.pausedUrls.set(id, requestUrl(paused) ?? '');
    return [{ method: 'Fetch.requestPaused', params: paused }];
  }

  private onAuth(event: CDPPayload): ShieldEvent[] {
    const id = str(event['requestId']) ?? '';
    const protectedUrl = urlProtected(requestUrl(event) ?? '') || this.initiatedByProtected(event);
    if (protectedUrl || this.blockedFlag || this.clientFetch?.handleAuthRequests !== true) {
      this.answer('Fetch.continueWithAuth', {
        requestId: id,
        authChallengeResponse: { response: 'Default' },
      });
      return [];
    }
    this.forwarded.set(id, true);
    return [{ method: 'Fetch.authRequired', params: event }];
  }

  private answer(method: string, params: CDPPayload): void {
    this.send(method, params).catch(() => {});
  }

  private unplacedOwner(frameId: string): boolean {
    return !this.frames.has(frameId) && this.hiddenFrames.size > 0;
  }

  private track(params: CDPPayload): void {
    const id = str(params['requestId']);
    const url = requestUrl(params);
    if (!id || url === undefined) return;
    const initiator = params['initiator'];
    const frameId = str(params['frameId']) ?? '';
    const fromProtected =
      urlProtected(str(params['documentURL']) ?? '') ||
      urlProtected(isObj(initiator) ? (str(initiator['url']) ?? '') : '') ||
      this.frameProtected(frameId) ||
      (this.unplacedOwner(frameId) &&
        inheritedDocument({ url: params['documentURL'] }) &&
        !this.requestOwners.has(id));
    this.requestOwners.set(id, fromProtected || this.requestOwners.get(id) === true);
    const tainted = fromProtected || urlProtected(url) || this.requests.get(id) === true;
    this.requests.set(id, tainted);
  }

  private frameProtected(frameId: string): boolean {
    if (!frameId) return false;
    if (this.hiddenFrames.has(frameId)) return true;
    return (this.frames.get(frameId) ?? []).some((url) => urlProtected(url));
  }

  private navigation(method: string, params: CDPPayload): void {
    const id = str(params['frameId']) ?? '';
    if (['Page.frameStartedLoading', 'Page.frameStartedNavigating'].includes(method)) {
      this.startedFrames.add(id);
      this.pendingFrames.add(id);
    }
    if (['Page.frameRequestedNavigation', 'Page.frameScheduledNavigation'].includes(method)) {
      this.pendingFrames.add(id);
    }
    if (
      method === 'Page.lifecycleEvent' &&
      params['name'] === 'init' &&
      params['frameId'] === this.mainFrameId &&
      params['loaderId'] !== this.documents.frames.get(this.mainFrameId)?.loaderId
    ) {
      this.pendingFrames.add(id);
      this.startedFrames.add(id);
    }
    if (
      ['Page.frameStoppedLoading', 'Page.frameDetached', 'Page.navigatedWithinDocument'].includes(
        method
      ) ||
      (method === 'Page.frameClearedScheduledNavigation' && !this.startedFrames.has(id))
    ) {
      this.pendingFrames.delete(id);
      this.startedFrames.delete(id);
    }
    if (method !== 'Page.frameNavigated' || !isObj(params['frame'])) return;
    const frame = params['frame'];
    this.documents.frame(frame);
    this.pendingFrames.delete(str(frame['id']) ?? '');
    this.pendingFrames.delete('');
    this.startedFrames.delete(str(frame['id']) ?? '');
    this.startedFrames.delete('');
    if (frame['parentId'] === undefined) {
      this.pendingFrames.clear();
      this.startedFrames.clear();
    }
  }

  private watchCommit(method: string, params: CDPPayload): boolean {
    this.navigation(method, params);
    if (method === 'Page.frameNavigated' && isObj(params['frame'])) {
      return this.commitNavigated(params['frame']);
    }
    if (method === 'Runtime.executionContextDestroyed') {
      const id = params['executionContextId'] as number;
      const unique = str(params['executionContextUniqueId']);
      if (unique && this.documents.contexts.get(id)?.uniqueId !== unique) return true;
      this.documents.contexts.delete(id);
      return this.worlds.remove(id);
    }
    if (method === 'Runtime.executionContextsCleared') {
      this.documents.contexts.clear();
      this.worlds.clear();
      return false;
    }
    if (method === 'Runtime.executionContextCreated' && isObj(params['context'])) {
      return this.watchContext(params['context']);
    }
    return false;
  }

  private commitNavigated(frame: CDPPayload): boolean {
    const id = str(frame['id']) ?? '';
    const url = str(frame['url']) ?? '';
    const origin = str(frame['securityOrigin']) ?? '';
    if (id) this.frames.set(id, [url, origin]);
    const hidden = frameContentProtected(frame) || this.residual.has(id);
    if (frame['parentId'] === undefined) {
      if (id) this.mainFrameId = id;
      this.sealedChildren.clear();
      this.sealedFailedUrl = sealedFailedUrl(frame);
      if (!url.startsWith('chrome-error:') && frameProtected({ url, securityOrigin: origin }))
        this.block();
      if (this.residual.has(id)) this.hiddenFrames.set(id, true);
      else this.hiddenFrames.delete(id);
      return hidden;
    }
    if (id) {
      if (sealedFailedUrl(frame)) this.sealedChildren.add(id);
      else this.sealedChildren.delete(id);
      if (hidden) this.hiddenFrames.set(id, true);
      else this.hiddenFrames.delete(id);
    }
    return hidden;
  }

  private watchContext(context: CDPPayload): boolean {
    this.documents.context(context);
    const aux = isObj(context['auxData']) ? context['auxData'] : {};
    const origin = str(context['origin']) ?? '';
    const frame = str(aux['frameId']);
    if (frame && aux['isDefault'] === true && frameProtected({}, origin)) {
      this.frameRevision++;
      this.residual.delete(frame);
      if (frame === this.mainFrameId) {
        this.block();
        return true;
      }
    }
    if (
      frame &&
      this.frameProtected(frame) &&
      !(aux['isDefault'] === true && origin && this.residual.has(frame))
    ) {
      if (this.worlds.add(context, this.worlds.kindOf(context, urlProtected) ?? 'foreign'))
        this.quietProfilers();
      return true;
    }
    const learned = this.learnDefault(
      aux,
      origin,
      frame,
      this.worlds.kindOf(context, urlProtected)
    );
    if (learned.blocked) return true;
    if (this.worlds.add(context, learned.kind)) this.quietProfilers();
    return learned.kind !== undefined;
  }

  private learnDefault(
    aux: CDPPayload,
    origin: string,
    frame: string | undefined,
    kind: WorldKind
  ): { kind: WorldKind; blocked: boolean } {
    if (!(aux['isDefault'] !== false && kind === undefined)) return { kind, blocked: false };
    const protectedContext = frameProtected({}, origin);
    if (frame && protectedContext) {
      this.frames.set(frame, [...(this.frames.get(frame) ?? []), origin]);
    }
    const child = frame !== undefined && frame !== this.mainFrameId;
    if (child && extensionOrigin(origin)) {
      if (frame) this.hiddenFrames.set(frame, true);
      return { kind: 'foreign', blocked: false };
    }
    if (protectedContext) {
      this.block();
      return { kind, blocked: true };
    }
    return { kind, blocked: false };
  }

  private pruneFrames(tree: unknown): void {
    if (!isObj(tree) || !Array.isArray(tree['childFrames'])) return;
    tree['childFrames'] = tree['childFrames'].flatMap((node: unknown) => {
      if (!isObj(node) || !isObj(node['frame'])) return [];
      const frame = node['frame'];
      const id = str(frame['id']);
      const hidden = this.frameHidden(frame);
      if (hidden && id) this.hiddenFrames.set(id, true);
      this.pruneFrames(node);
      if (!hidden) {
        if (this.frameProtected(str(frame['parentId']) ?? '')) {
          const visible = { ...frame };
          delete visible['parentId'];
          return [{ ...node, frame: visible }];
        }
        return [node];
      }
      const children = node['childFrames'];
      if (!Array.isArray(children) || !children.length) return [];
      return [{ frame: { url: nameSeedOrigin(frame) }, childFrames: children }];
    });
  }

  private eventFrame(params: CDPPayload): string {
    const direct = str(params['frameId']);
    if (direct) return direct;
    const frame = params['frame'];
    if (isObj(frame)) {
      const id = str(frame['id']);
      if (id) return id;
    }
    const context = params['context'];
    const aux = isObj(context) ? context['auxData'] : undefined;
    return isObj(aux) ? (str(aux['frameId']) ?? '') : '';
  }

  private onAttached(params: CDPPayload): ShieldEvent[] {
    const id = str(params['frameId']) ?? '';
    const parent = str(params['parentFrameId']) ?? '';
    if (!id) return [];
    if (!this.frames.has(id) && (this.frames.has(parent) || this.frameProtected(parent))) {
      this.frames.set(id, []);
      if (this.frameProtected(parent)) this.hiddenFrames.set(id, true);
    }
    if (this.frameProtected(id)) return [];
    const out = { ...params };
    if (this.frameProtected(parent)) delete out['parentFrameId'];
    return [{ method: 'Page.frameAttached', params: out }];
  }

  private quietProfilers(): void {
    for (const method of ['Debugger.disable', 'Profiler.disable', 'HeapProfiler.disable']) {
      this.send(method, {}).catch(() => {});
    }
  }

  private redactTarget(method: string, params: CDPPayload): ShieldEvent {
    const info = params['targetInfo'];
    if (!isObj(info)) return { method, params };
    if (!isProtectedTarget(str(info['url']) ?? '', str(info['type']))) return { method, params };
    return { method, params: { ...params, targetInfo: redacted(info) } };
  }

  private redirectHop(params: CDPPayload, id: string): boolean {
    const redirect = params['redirectResponse'];
    const from = isObj(redirect) ? str(redirect['url']) : undefined;
    if (!from || urlProtected(from) || !urlProtected(requestUrl(params) ?? '')) return false;
    this.requests.set(id, true);
    this.held.delete(id);
    if (
      this.unplacedOwner(str(params['frameId']) ?? '') &&
      inheritedDocument({ url: params['documentURL'] })
    )
      return false;
    if (this.hops.get(id) !== 'done') this.hops.set(id, hopOf(redirect as CDPPayload));
    stripSetCookie(redirect as CDPPayload);
    stripCookie((redirect as CDPPayload)['requestHeaders']);
    const request = params['request'];
    if (isObj(request)) stripCookie(request['headers']);
    return true;
  }

  private redirectExtra(params: CDPPayload, id: string): boolean {
    const status = params['statusCode'];
    if (typeof status !== 'number' || !REDIRECTS.has(status)) return false;
    const awaited = hopMatches(this.hops.get(id), params);
    const named = responseNamesProtected('Network.responseReceivedExtraInfo', params);
    if (this.requests.get(id) !== false ? !awaited : !named) return false;
    this.hops.set(id, 'done');
    this.requests.set(id, true);
    stripSetCookie(params);
    return true;
  }

  private redirected(event: ShieldEvent, id: string | undefined): boolean {
    const params = event.params ?? {};
    if (!id) return false;
    if (event.method === 'Network.requestWillBeSent') return this.redirectHop(params, id);
    if (event.method === 'Network.responseReceivedExtraInfo') return this.redirectExtra(params, id);
    return false;
  }

  private settle(id: string): ShieldEvent[] {
    const held = this.held.delete(id) ?? [];
    if (this.requests.get(id) !== false) return [];
    this.settled.set(id, true);
    return held;
  }

  private deliver(event: ShieldEvent): ShieldEvent[] {
    const params = event.params ?? {};
    const id = str(params['requestId']);
    if (event.method.startsWith('Network.')) stripProtectedCookies(params);
    if (this.redirected(event, id)) return [event];
    if (id && this.requests.get(id) === true) {
      this.held.delete(id);
      return [];
    }
    if (mentions(params) || responseNamesProtected(event.method, params)) {
      if (id) {
        this.requests.set(id, true);
        this.held.delete(id);
      }
      return [];
    }
    if (id && event.method.endsWith('ExtraInfo')) {
      if (!this.settled.has(id)) {
        this.held.set(id, [...(this.held.get(id) ?? []), event]);
        return [];
      }
    }
    const released = id && SETTLES.has(event.method) ? this.settle(id) : [];
    if (event.method.startsWith('DOM.') || event.method.startsWith('Runtime.')) {
      this.documents.event(params, this.mainFrameId);
    }
    this.worlds.learn(params);
    const frame = params['frame'];
    if (
      event.method === 'Page.frameNavigated' &&
      isObj(frame) &&
      this.frameProtected(str(frame['parentId']) ?? '')
    ) {
      const visible = { ...frame };
      delete visible['parentId'];
      return [{ ...event, params: { ...params, frame: visible } }, ...released];
    }
    return [event, ...released];
  }
}
