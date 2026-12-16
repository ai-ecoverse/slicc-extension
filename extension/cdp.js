if (typeof URL.canParse !== 'function') {
  URL.canParse = function (url, base) {
    try {
      new URL(url, base);
      return true;
    } catch {
      return false;
    }
  };
}

import { DebuggerGate, debuggerDomain, FrameWitnessMoved } from './debugger.js';
import { debuggerRescue } from './debugger-rescue.js';
import {
  childFramesProtected,
  confirmRecovery,
  errorContentMethod,
  errorDocuments,
  errorView,
  frameAccessProtected,
  frameContentProtected,
  frameProtected,
  guard,
  holdSetupEvent,
  lockSetup,
  matchingFailure,
  nativeRootProtected,
  needsSetupHistory,
  networkResets,
  networkSetting,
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
  verifiedErrorDocument,
  verifiedErrorRoot,
  withholdSetupEvent,
} from './guard.js';
import { PageLogs } from './logs.js';
import { protectedRules } from './protected-rules.js';
import { projectSealedTree, sealedTreePage } from './sealed-tree.js';
import {
  ABOUT_OTHER,
  ABOUT_STUCK,
  ABOUT_WORLD,
  ABOUT_WRAPPED,
  aboutUrl,
  assignExpression,
  binaryHeadersNameProtected,
  blobOrigin,
  blobTreeProtected,
  bodyMethod,
  boundIds,
  COOKIES,
  contentResult,
  cookieReader,
  cookieRefused,
  cookieSetter,
  cookieUrlUnparseable,
  DocumentBindings,
  dropProtectedCookies,
  EXTENSION_FRAME,
  errorPageRead,
  errorUrlProtected,
  foreignFrame,
  frameIn,
  frameLoaders,
  frameSets,
  framesKey,
  headersNameProtected,
  hopMatches,
  hopOf,
  inheritedDocument,
  initScriptPrefix,
  invalidates,
  NetworkStreams,
  namesProtectedStorage,
  needsOrigin,
  nodeSelectors,
  PROFILED,
  patternMatches,
  patternProtected,
  profiled,
  pruneSealed,
  pruneSnapshot,
  RESERVED_WORLD,
  realmEventId,
  redactHistory,
  redactProtected,
  redactText,
  refusedOutright,
  requestKey,
  requestUrl,
  resolveFrameOrigins,
  responseNamesProtected,
  Sheets,
  sameDocument,
  scopedBinding,
  sealedEvent,
  sealedNodes,
  sealedRead,
  sheetIds,
  sheetList,
  sheetMentions,
  sheetScope,
  streamRead,
  stripProtectedCookies,
  treeNamesProtected,
  UNANSWERED,
  UNSEEN,
  UNSEEN_CONTEXT,
  UNSETTLED,
  UNWATCHED,
  UrlStream,
  urlProtected,
  WORLD,
  Worlds,
  wholePage,
  withoutCookieHeaders,
  withoutSetCookie,
  wrapsAbout,
} from './shield.js';
import { Wake } from './wake.js';

const prefix = initScriptPrefix(protectedRules);
const ERROR_PAGE = 'chrome-error://chromewebdata/';
const logReadLimit = 2;

const BACKEND = { urlPattern: '*', resourceType: 'Document', requestStage: 'Request' };
const FETCH_ANSWERS = new Set([
  'Fetch.continueRequest',
  'Fetch.fulfillRequest',
  'Fetch.failRequest',
  'Fetch.continueResponse',
  'Fetch.continueWithAuth',
]);
const FETCH_READS = new Set(['Fetch.getResponseBody', 'Fetch.takeResponseBodyAsStream']);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const SETTLES = new Set([
  'Network.responseReceived',
  'Network.loadingFinished',
  'Network.loadingFailed',
]);
const HELD_DOCUMENT_CAP = 32;
const HELD_DOCUMENT_MS = 10000;
const REALM_CHECK_MS = 2000;
const REALM_MOVED = Symbol();
const PAGE_LOGS = new Set(['Console.messageAdded', 'Log.entryAdded']);
const WORKERS = new Set(['worker', 'shared_worker', 'service_worker']);
const REROUTE = guard.refusal('request.redirect');
const BODY_READ = guard.refusal('request.bodyMode');
const ERROR_PAGE_READS = new Set([
  'Page.captureSnapshot',
  'Page.getResourceContent',
  'Page.searchInResource',
]);

function erroredFrame(frame) {
  return Boolean(frame.errorOccurred) || textOf(frame.url).startsWith('chrome-error:');
}

function nativeFailed(frame, errors) {
  return !errors && erroredFrame(frame) && errorUrlProtected(guard, frame.url);
}

const LEASE_MOVED = 'slicc: refused: frames revision moved';
const FRAMES_UNSETTLED = 'slicc: refused: unsettled frame list';
const ARRIVALS_OFF = 'slicc: refused: arrivals are not enabled';
const SESSIONS_CHANGED = 'slicc: refused: tab sessions changed';
const UNISSUED = 'slicc: refused: proof not issued on this connection';
const WIRE = Object.freeze({
  arrivals: 'privateArrivals',
  arrival: 'privateArrival',
  fence: 'privateFence',
  moved: 'privateMoved',
});
const NOT_DISPATCHED = 'not-dispatched';
const WITHHELD = 'result-withheld';
const LEASED = new Set([
  'Page.captureScreenshot',
  'Page.printToPDF',
  'Page.captureSnapshot',
  'Page.startScreencast',
  'LayerTree.makeSnapshot',
  'LayerTree.replaySnapshot',
  'LayerTree.profileSnapshot',
]);
const CAST_KEEP = 256;
let revisionClock = 0;

function nextRevision() {
  revisionClock = Math.max(revisionClock + 1, Date.now() * 1024);
  return revisionClock;
}

function leasedMethod(method, params) {
  return (
    LEASED.has(method) ||
    (method === 'HeadlessExperimental.beginFrame' && params.screenshot !== undefined)
  );
}

function nativeKey(frames) {
  if (!Array.isArray(frames) || !frames.length) return undefined;
  return JSON.stringify(
    frames
      .map((frame) =>
        JSON.stringify([
          frame?.frameId,
          frame?.parentFrameId,
          frame?.documentId,
          frame?.documentLifecycle ?? '',
        ])
      )
      .sort()
  );
}

function keep(set, value) {
  set.add(value);
  while (set.size > CAST_KEEP) set.delete(set.values().next().value);
}

class LeaseMoved extends Error {
  constructor(stage) {
    super(LEASE_MOVED);
    this.stage = stage;
  }
}

function anyProtected(text, options) {
  return urlProtected(guard, text, options);
}

function readProtected(text) {
  return urlProtected(guard, text, { readOnly: true });
}

function sheetUrlWithheld(text) {
  return readProtected(text) && !/^(?:https?|wss?):\/\//.test(guard.urlClass(text).origin ?? '');
}

const CLIENT_SHEETS = new Set(['injected', 'inspector', 'user-agent']);

function remember(collection, key, value) {
  collection.delete(key);
  if (collection instanceof Map) collection.set(key, value);
  else collection.add(key);
  if (collection.size > 5000) collection.delete(collection.keys().next().value);
}

function sheetNamed(names, value) {
  if (typeof value === 'string') {
    if (!value.includes('://')) return value;
    let out = value;
    for (const [url, origin] of names) out = out.replaceAll(url, origin);
    return out;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => sheetNamed(names, item));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, sheetNamed(names, item)])
  );
}

function redacted(value, method) {
  return redactProtected(value, anyProtected, method);
}

function unfolded(text) {
  return textOf(text).replace(/=\r?\n/g, '');
}

function snapshotChecked(result) {
  const data = unfolded(result.data);
  if (redactText(data, anyProtected) !== data) refusal();
}

function headersProtected(params, base) {
  return (
    headersNameProtected(params.responseHeaders, anyProtected, base) ||
    headersNameProtected(params.headers, anyProtected, base) ||
    binaryHeadersNameProtected(params.binaryResponseHeaders, anyProtected)
  );
}

function textOf(value) {
  return typeof value === 'string' ? value : '';
}

function refusal() {
  throw new Error(protectedRules.refusal);
}

function sealedRoot(tab) {
  return tab.sealedFailedUrl || tab.residual.has(tab.mainFrameId);
}

function treeRead(method) {
  return protectedRules.documentLock.projectedTreeReads.includes(method);
}

function needsTreeProjection(frame) {
  return frame?.url === ERROR_PAGE && frameContentProtected(frame);
}

function sealsEvents(tab) {
  return tab && (tab.sealedFailedUrl || tab.residual.size || tab.sealedChildren.size);
}

function holdsContentEvents(tab) {
  return tab.setupLock || sealsEvents(tab);
}

function holdOrigin(tab, id, loader) {
  tab.holdRevision++;
  tab.residual.set(id, loader);
}

function unsettled() {
  throw new Error(UNSETTLED);
}

const FRAME_LOAD_EVENTS = ['onDOMContentLoaded', 'onCompleted'];
const SHEET_RESPONSES = { urls: ['<all_urls>'], types: ['stylesheet'] };

function labelled(header) {
  return header?.hasSourceURL === true && typeof header.isInline === 'boolean';
}
const FRAME_EVENTS = [
  'onBeforeNavigate',
  'onCommitted',
  'onErrorOccurred',
  'onHistoryStateUpdated',
  'onReferenceFragmentUpdated',
  'onTabReplaced',
];

const RELATIVE = "slicc: refused: a relative url would open one of the extension's own pages";
const NAVIGATES = new Set(['Page.navigate', 'Network.loadNetworkResource']);

function unparseableDestination(url) {
  if (typeof url === 'string' && /^\s*[a-z][a-z0-9+.-]*:/i.test(url) && guard.unparseable(url)) {
    throw new Error(protectedRules.unparseableRefusal);
  }
}

function relative(url) {
  return typeof url === 'string' && url !== '' && !URL.canParse(url);
}

function unfragmented(url) {
  const at = url.indexOf('#');
  return at < 0 ? url : url.slice(0, at);
}

function signInMarker(url) {
  return /^about:blank#slicc-sign-in-[A-Za-z0-9_-]{1,64}$/.test(url);
}

function redactedUrl(url) {
  try {
    const origin = new URL(url).origin;
    return origin && origin !== 'null' ? origin : 'about:blank';
  } catch {
    return 'about:blank';
  }
}

function blocked(url, type) {
  return guard.targetClass({ url: textOf(url), type }).protected;
}

function targetClass(info) {
  return guard.targetClass({
    url: textOf(info.url),
    type: info.type,
    contextOrigin: info.contextOrigin,
    securityOrigin: info.securityOrigin,
    unreachableURL: info.unreachableUrl ?? info.unreachableURL,
    originRead: info.originRead,
  });
}

function staleChild(info, revision) {
  return info.revision !== revision || (info.type === 'iframe' && info.logRevision === -1);
}

function retainTargetFrame(tab, id, type, judged, changed) {
  if (type !== 'iframe' || !textOf(id) || !(judged?.protected || judged?.sealed)) return;
  if (!tab.logs.protectedTargets.has(id))
    tab.logs.protectedTargets.set(id, tab.frames.get(id) === true);
  tab.frames.set(id, true);
  changed();
}

function releaseTargetFrame(tab, id) {
  if (tab.logs.protectedTargets.get(id) === false) tab.frames.delete(id);
  tab.logs.protectedTargets.delete(id);
}

function ordinaryWorker(info, judged) {
  return (
    WORKERS.has(info.type) &&
    !inheritedDocument(info) &&
    !erroredFrame(info) &&
    !judged.protected &&
    !judged.sealed
  );
}

function uiType(type) {
  return typeof type === 'string' && blocked('', type);
}

async function readTab(api, tabId) {
  try {
    const tab = await bounded(api.tabs.get(tabId), 2000, 'live tab');
    if (tab && typeof tab === 'object') return tab;
  } catch {
    refusal();
  }
  refusal();
}

const sources = new Map();
const fronts = new Map();
const tracked = new WeakSet();

function frontBefore(windowId, tabId) {
  const seen = fronts.get(windowId);
  return seen?.current === tabId ? seen.previous : seen?.current;
}

function seedFronts(api) {
  api.tabs
    .query({ active: true })
    .then((tabs) => {
      for (const tab of tabs) {
        if (!fronts.has(tab.windowId)) fronts.set(tab.windowId, { current: tab.id });
      }
    })
    .catch(() => undefined);
}

function trackSources(api) {
  if (tracked.has(api)) return;
  tracked.add(api);
  api.webNavigation?.onCreatedNavigationTarget?.addListener((details) => {
    if (typeof details?.tabId === 'number' && typeof details?.sourceTabId === 'number') {
      sources.set(details.tabId, details.sourceTabId);
    }
  });
  api.tabs.onRemoved?.addListener((tabId) => sources.delete(tabId));
  api.tabs.onActivated?.addListener(({ tabId, windowId }) => {
    fronts.set(windowId, { current: tabId, previous: fronts.get(windowId)?.current });
  });
  api.windows?.onRemoved?.addListener((windowId) => fronts.delete(windowId));
}

function openerIdOf(tab) {
  const source = sources.get(tab?.id);
  if (typeof source === 'number') return source;
  return typeof tab?.openerTabId === 'number' ? tab.openerTabId : undefined;
}

function demandTab(tab) {
  const url = textOf(tab?.url);
  if (blocked(url) || blocked(tab?.pendingUrl)) refusal();
  return { url };
}

export function trusted(sender, extensionId) {
  if (!sender || sender.id !== extensionId || !URL.canParse(sender.url)) return false;
  const { protocol, hostname, origin } = new URL(sender.url);
  if (protocol !== 'https:' || sender.origin !== origin || origin !== `https://${hostname}`)
    return false;
  try {
    return guard.urlClass(sender.url).role === 'seven';
  } catch {
    return false;
  }
}

export function internal(sender, extensionId) {
  if (!sender || sender.id !== extensionId) return false;
  const prefix = 'chrome-extension://' + extensionId;
  return typeof sender.url === 'string' && sender.url.startsWith(prefix);
}

function isCdp(message) {
  return (
    message !== null &&
    typeof message === 'object' &&
    typeof message.id === 'number' &&
    typeof message.method === 'string'
  );
}

function bag(params) {
  return params !== null && typeof params === 'object' ? params : {};
}

function readTargetId(params) {
  const targetId = params.targetId;
  if (typeof targetId !== 'string') throw new Error(`Invalid targetId: ${String(targetId)}`);
  return targetId;
}

function tabFrom(targetId) {
  const tabId = Number.parseInt(targetId, 10);
  if (!Number.isFinite(tabId) || tabId <= 0 || String(tabId) !== targetId) {
    throw new Error(`slicc: refused: Invalid targetId: ${targetId} is not a tab`);
  }
  return tabId;
}

function version() {
  const userAgent = textOf(globalThis.navigator?.userAgent);
  const found = /(?:Chrome|Chromium)\/([\d.]+)/.exec(userAgent);
  return {
    protocolVersion: '1.3',
    product: `Chrome/${found ? found[1] : '0.0.0.0'}`,
    revision: '',
    userAgent,
    jsVersion: '',
    slicc: { route: 'extension' },
  };
}

async function activate(api, tabId) {
  try {
    const tab = await api.tabs.update(tabId, { active: true });
    if (typeof tab?.windowId === 'number') {
      await api.windows.update(tab.windowId, { focused: true });
    }
  } catch {
    return undefined;
  }
}

class Late extends Error {}
class OriginMoved extends Error {}

async function inRealmOrder(realm, work) {
  const before = realm.delivery;
  let finish;
  const turn = new Promise((resolve) => {
    finish = resolve;
  });
  realm.delivery = turn;
  try {
    return await work(before);
  } finally {
    if (before) await before;
    finish();
    if (realm.delivery === turn) delete realm.delivery;
  }
}

function bounded(promise, ms, label) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Late(`${label}: no answer in ${ms} ms`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

function frameTree(send) {
  return bounded(send('Page.getFrameTree', {}), 5000, 'frames').catch((error) => {
    if (error instanceof Late) throw new Error(UNANSWERED);
    return undefined;
  });
}

function plainContinue(params) {
  return Object.keys(params).every((key) => key === 'requestId');
}

function outgoing(message, params) {
  if (message.method === 'Page.addScriptToEvaluateOnNewDocument') {
    return { ...params, source: prefix + textOf(params.source) };
  }
  if (message.params === undefined && message.method !== 'Runtime.addBinding') return undefined;
  return params;
}

class Connection {
  constructor(port, api) {
    this.port = port;
    this.api = api;
    this.nativeError = errorDocuments(api);
    trackSources(api);
    seedFronts(api);
    this.state = {
      sessions: new Map(),
      tabs: new Map(),
      ownedTabs: new Set(),
      inflight: new Map(),
      seen: new Set(),
      failed: new Map(),
      streams: new Map(),
      cut: new Set(),
      discover: false,
      counter: 0,
    };
    this.closed = false;
    this.arrivals = false;
    this.replies = 0;
    this.issued = new Map();
    this.frameTrees = new WeakMap();
    this.castFrames = new WeakMap();
    this.sheetTabs = new Set();
    this.sheetLoads = new Map();
    this.sheetHops = new Set();
    this.debuggerGate = new DebuggerGate(this);
    this.chain = Promise.resolve();
    this.pending = Promise.resolve();
    this.onEvent = this.onEvent.bind(this);
    this.onDetach = this.onDetach.bind(this);
    this.onUpdated = this.onUpdated.bind(this);
    this.onCreated = this.onCreated.bind(this);
    this.onRemoved = this.onRemoved.bind(this);
    this.onSource = this.onSource.bind(this);
    this.onFrames = this.onFrames.bind(this);
    this.onLoadProgress = (details) => this.invalidateFrames(details, false);
    this.onCommit = this.onCommit.bind(this);
    this.onSheetResponse = this.onSheetResponse.bind(this);
    this.onSheetRedirect = this.onSheetRedirect.bind(this);
    this.shutdown = this.shutdown.bind(this);
    api.debugger.onEvent.addListener(this.onEvent);
    api.debugger.onDetach.addListener(this.onDetach);
    api.tabs.onUpdated?.addListener(this.onUpdated);
    api.tabs.onCreated?.addListener(this.onCreated);
    api.tabs.onRemoved?.addListener(this.onRemoved);
    api.webNavigation?.onCreatedNavigationTarget?.addListener(this.onSource);
    for (const name of FRAME_EVENTS) api.webNavigation?.[name]?.addListener(this.onFrames);
    for (const name of FRAME_LOAD_EVENTS)
      api.webNavigation?.[name]?.addListener(this.onLoadProgress);
    api.webNavigation?.onCommitted?.addListener(this.onCommit);
    api.webRequest?.onResponseStarted?.addListener(this.onSheetResponse, SHEET_RESPONSES);
    api.webRequest?.onBeforeRedirect?.addListener(this.onSheetRedirect, SHEET_RESPONSES);
    port.onDisconnect.addListener(this.shutdown);
  }

  post(message, method = message.method, worker, arrival) {
    if (this.closed) return;
    const tabId = this.state.sessions.get(message.sessionId)?.tabId;
    const tab = this.tabState(tabId);
    let out;
    try {
      if (tab && message.method?.startsWith('CSS.')) message = this.sheetEvent(tabId, tab, message);
      if (
        message.method &&
        tab?.setupLock &&
        withholdSetupEvent(
          message.method,
          message.params,
          tab.sealedFailedUrl,
          tab.mainFrameId,
          tab.documents.frames.get(tab.mainFrameId)?.loaderId,
          tab.sealedRequests
        )
      )
        return;
      const childOnly =
        worker &&
        !sealedRoot(tab) &&
        !tab.setupLock &&
        worker === this.logWorker(tab, message.params.entry.workerId);
      if (
        message.method &&
        ((sealsEvents(tab) && !childOnly) || (tab?.setupLock && setupDialog(message.method)))
      ) {
        const params = sealedEventParams(message.method, message.params);
        if (!params) return;
        message = { ...message, params };
      }
      out = redacted(message, method);
    } catch (error) {
      if (typeof message?.id !== 'number') return;
      out = { id: message.id, error: String(error?.message ?? error) };
    }
    try {
      const shown = tab?.runtime.get(message.sessionId);
      if (!this.sessionEvent(tabId, tab, shown, message)) return;
      this.port.postMessage(
        this.arrivals && message.method ? this.stamped(tab, out, arrival, message.sessionId) : out
      );
      if (message.method === 'Runtime.executionContextCreated') shown?.add(message.params.context);
    } catch {
      return undefined;
    }
  }

  stamped(tab, event, token, sessionId) {
    return { [WIRE.arrival]: { arrival: this.arrivalRecord(tab, token, sessionId), event } };
  }

  arrivalRecord(tab, token, sessionId) {
    if (!token) return { fresh: false, framesRevision: null, rootLoaderId: null, ingress: null };
    const fresh = Boolean(
      token.live &&
        token.settled &&
        tab === token.tab &&
        this.state.tabs.get(token.tabId) === tab &&
        tab.framesRevision === token.framesRevision &&
        this.rootLoader(tab) === token.rootLoaderId &&
        this.replies === token.replies &&
        !token.delivered.has(sessionId)
    );
    if (token.live) token.delivered.add(sessionId);
    this.issue(token.tabId, token.tab, token.framesRevision, token.rootLoaderId);
    return {
      fresh,
      framesRevision: token.framesRevision,
      rootLoaderId: token.rootLoaderId,
      ingress: token.ingress,
    };
  }

  arrive(tabId, tab) {
    if (!this.arrivals || !tab) return undefined;
    const ingress = nextRevision();
    return {
      tab,
      tabId,
      ingress,
      framesRevision: tab.framesRevision,
      rootLoaderId: this.rootLoader(tab) ?? null,
      settled: this.placementSettled(tab),
      replies: this.replies,
      live: true,
      delivered: new Set(),
    };
  }

  later(token) {
    return token && { ...token, live: false };
  }

  rootLoader(tab) {
    return tab.documents.frames.get(tab.mainFrameId)?.loaderId;
  }

  placementSettled(tab) {
    const gate = this.debuggerGate;
    const targets = [...tab.debuggerChildInfo.values()]
      .filter((info) => info.type === 'iframe')
      .map((info) => info.target);
    return Boolean(
      tab.pageObserved &&
        this.rootLoader(tab) &&
        !tab.pendingFrames.size &&
        !tab.debuggerFrameBlocks?.size &&
        tab.debuggerChildInfo.size === tab.debuggerChildren.size &&
        new Set(targets).size === targets.length &&
        gate.knownChildren(tab) &&
        this.realmsPlaced(tab) &&
        ![...tab.documents.frames.values()].some((frame) => gate.frameBlocked(frame))
    );
  }

  realmsPlaced(tab) {
    const shown = [...tab.worlds.ids.values()].filter(
      (entry) => !entry.hidden || entry.context?.auxData?.isDefault === true
    );
    return (
      shown.some(
        (entry) =>
          !entry.hidden &&
          entry.context?.auxData?.isDefault === true &&
          entry.context.auxData.frameId === tab.mainFrameId
      ) &&
      shown.every((entry) => {
        if (entry.hidden) return false;
        const context = entry.context;
        const document = tab.documents.contexts.get(context?.id);
        const frame = tab.documents.frames.get(context?.auxData?.frameId);
        return Boolean(
          context?.uniqueId &&
            document &&
            frame &&
            document.uniqueId === context.uniqueId &&
            document.loaderId === frame.loaderId
        );
      })
    );
  }

  moved(tabId, tab, lost) {
    if (!this.arrivals || this.closed) return undefined;
    const ingress = nextRevision();
    try {
      this.port.postMessage({
        [WIRE.moved]: { tabId, framesRevision: tab.framesRevision, ingress, lost },
      });
    } catch {}
    return ingress;
  }

  sessionsChanged(tabId, tab) {
    const ingress = this.moved(tabId, tab, true);
    if (ingress !== undefined) tab.sessionChange = ingress;
  }

  fence({ tabId, framesRevision, rootLoaderId, since }) {
    if (!this.arrivals || this.closed) throw new Error(ARRIVALS_OFF);
    const tab = this.tabState(tabId);
    if (
      !tab ||
      !Number.isSafeInteger(framesRevision) ||
      tab.framesRevision !== framesRevision ||
      typeof rootLoaderId !== 'string' ||
      this.rootLoader(tab) !== rootLoaderId
    )
      throw new Error(LEASE_MOVED);
    if (!this.issuedTo(tabId, tab, framesRevision, rootLoaderId)) throw new Error(UNISSUED);
    if (since !== undefined && (!Number.isSafeInteger(since) || tab.sessionChange > since))
      throw new Error(SESSIONS_CHANGED);
    if (!this.placementSettled(tab)) throw new Error(FRAMES_UNSETTLED);
    return { framesRevision, rootLoaderId, ingress: nextRevision() };
  }

  issue(tabId, tab, framesRevision, rootLoaderId) {
    if (this.state.tabs.get(tabId) !== tab || typeof rootLoaderId !== 'string') return;
    let entry = this.issued.get(tabId);
    if (entry?.tab !== tab) {
      entry = { tab, proofs: new Set() };
      this.issued.set(tabId, entry);
    }
    keep(entry.proofs, `${framesRevision} ${rootLoaderId}`);
  }

  issuedReply(tabId, reply) {
    this.issue(tabId, this.tabState(tabId), reply.revision, reply.rootLoaderId);
    return reply;
  }

  issuedTo(tabId, tab, framesRevision, rootLoaderId) {
    const entry = this.issued.get(tabId);
    return entry?.tab === tab && entry.proofs.has(`${framesRevision} ${rootLoaderId}`);
  }

  inventoryCurrent(tabId, result) {
    const tab = this.tabState(tabId);
    if (
      !tab ||
      this.closed ||
      tab.framesRevision !== result.framesRevision ||
      this.rootLoader(tab) !== result.rootLoaderId
    )
      return false;
    if (tab.framesLease?.revision !== tab.framesRevision) return true;
    if (tab.framesLease.key === nativeKey(result.frames)) return true;
    this.framesMoved(tabId, tab);
    return false;
  }

  sessionEvent(tabId, tab, shown, { method, params, sessionId }) {
    if (method === 'Runtime.executionContextCreated') {
      const context = params.context;
      const world = tab?.worlds.ids.get(context.id);
      return (
        world?.context === context &&
        !world.hidden &&
        !shown?.has(context) &&
        !this.fenceEvent(tabId, tab, method, params) &&
        !this.mentions(context)
      );
    }
    const id = realmEventId(method, params);
    if (id === undefined) return true;
    const context = tab?.worlds.ids.get(id)?.context;
    if (shown && context && !shown.has(context))
      this.post({ method: 'Runtime.executionContextCreated', params: { context }, sessionId });
    return shown?.has(context);
  }

  tabState(tabId) {
    return this.state.tabs.get(tabId);
  }

  checkFrameWitness(tab, frames, revision, framesRevision = tab.framesRevision) {
    if (tab.frameEvents === revision) {
      if (tab.framesRevision !== framesRevision)
        throw new Error('slicc: refused: unsettled frame list');
      return;
    }
    if (
      !tab.worlds.foreign &&
      !tab.pendingFrames.size &&
      !tab.debuggerFrameBlocks?.size &&
      this.debuggerGate.knownChildren(tab) &&
      !this.debuggerGate.unplaced(tab) &&
      ![...tab.documents.frames.values()].some((entry) => this.debuggerGate.frameBlocked(entry)) &&
      frames.every(
        (entry) =>
          /^https?:\/\//.test(entry.url) &&
          URL.canParse(entry.url) &&
          !this.protectedOrigin(entry.url)
      )
    )
      throw new FrameWitnessMoved(protectedRules.refusal);
    throw new Error('slicc: refused: unsettled frame list');
  }

  async frames(tabId, { errors = false } = {}) {
    const tab = this.tabState(tabId);
    const refuse = () => {
      throw new Error('slicc: refused: unsettled frame list');
    };
    if (this.closed || !Number.isSafeInteger(tabId) || !tab) refuse();
    const revision = tab.frameEvents;
    const framesRevision = tab.framesRevision;
    const debuggerRevision = tab.debuggerRevision;
    const generation = tab.documents.frames.get(tab.mainFrameId)?.loaderId;
    const children = this.debuggerGate.childKey(tab);
    const [frames, tree, remoteOwners, childTrees] = await bounded(
      (async () => {
        if (!generation || !this.debuggerGate.knownChildren(tab)) refuse();
        const entries = [...tab.debuggerChildInfo.values()].filter(
          (info) => info.type === 'iframe'
        );
        const targets = new Set(entries.map((info) => info.target));
        if (
          targets.size !== entries.length ||
          tab.debuggerChildInfo.size !== tab.debuggerChildren.size
        )
          refuse();
        const [native, page, owners] = await Promise.all([
          this.api.webNavigation?.getAllFrames?.({ tabId }),
          this.send(tabId, 'Page.getFrameTree', {}),
          Promise.all(
            entries.map(async (info) => {
              const owner = await this.send(tabId, 'DOM.getFrameOwner', { frameId: info.target });
              if (!Number.isSafeInteger(owner?.backendNodeId) || owner.backendNodeId <= 0) refuse();
              return { frameId: info.target, backendNodeId: owner.backendNodeId };
            })
          ),
        ]);
        if (new Set(owners.map((owner) => owner.backendNodeId)).size !== owners.length) refuse();
        return [native, page, owners, await this.childTrees(tabId, tab, native)];
      })(),
      2000,
      'frame list'
    ).catch(refuse);
    if (
      this.closed ||
      this.tabState(tabId) !== tab ||
      tab.debuggerRevision !== debuggerRevision ||
      tab.documents.frames.get(tab.mainFrameId)?.loaderId !== generation ||
      this.debuggerGate.childKey(tab) !== children ||
      !Array.isArray(frames) ||
      !frames.length
    )
      refuse();
    const ids = new Set(frames.map((frame) => frame?.frameId));
    const root = frames.find((frame) => frame?.frameId === 0);
    if (
      ids.size !== frames.length ||
      root?.parentFrameId !== -1 ||
      !root.documentId ||
      frames.some(
        (frame) =>
          !Number.isSafeInteger(frame.frameId) ||
          typeof frame.documentId !== 'string' ||
          !frame.documentId ||
          typeof frame.url !== 'string' ||
          !frame.url ||
          nativeFailed(frame, errors) ||
          (frame.documentLifecycle !== undefined && frame.documentLifecycle !== 'active')
      )
    )
      refuse();
    for (const frame of frames) {
      const seen = new Set();
      let current = frame;
      while (current.frameId !== 0) {
        if (seen.has(current.frameId)) refuse();
        seen.add(current.frameId);
        current = frames.find((candidate) => candidate.frameId === current.parentFrameId);
        if (!current) refuse();
      }
    }
    const frame = tree?.frameTree?.frame;
    if (
      typeof frame?.id !== 'string' ||
      !frame.id ||
      typeof frame.loaderId !== 'string' ||
      !frame.loaderId ||
      frame.id !== tab.mainFrameId ||
      frame.loaderId !== generation
    )
      refuse();
    const localFrames = [];
    const pending = [tree.frameTree];
    while (pending.length) {
      const entry = pending.pop();
      if (
        typeof entry?.frame?.id !== 'string' ||
        !entry.frame.id ||
        typeof entry.frame.loaderId !== 'string' ||
        !entry.frame.loaderId ||
        (entry.childFrames !== undefined && !Array.isArray(entry.childFrames))
      )
        refuse();
      localFrames.push(entry.frame.id);
      pending.push(...(entry.childFrames ?? []));
    }
    if (
      new Set(localFrames).size !== localFrames.length ||
      remoteOwners.some((owner) => localFrames.includes(owner.frameId)) ||
      localFrames.length + remoteOwners.length !== frames.length
    )
      refuse();
    this.checkFrameWitness(tab, frames, revision, framesRevision);
    return {
      protectedFrameIds: this.placementProtection(tab, frames, tree.frameTree, childTrees, refuse),
      inheritedPlaced: this.inheritedPlaced(frames, tree.frameTree, childTrees),
      version: 1,
      rootDocumentId: root.documentId,
      revision,
      framesRevision,
      rootFrameId: frame.id,
      rootLoaderId: frame.loaderId,
      frames,
      localFrames,
      remoteOwners,
    };
  }

  childTrees(tabId, tab, native) {
    if (
      !Array.isArray(native) ||
      !native.some((entry) => erroredFrame(entry ?? {}) || inheritedDocument(entry ?? {}))
    )
      return [];
    return Promise.all(
      [...tab.debuggerChildInfo]
        .filter(([, info]) => info.type === 'iframe')
        .map(([sessionId, info]) =>
          this.inflight(
            tabId,
            this.api.debugger.sendCommand({ tabId, sessionId }, 'Page.getFrameTree', {})
          ).then(
            async (result) => {
              const tree = result?.frameTree;
              if (!native.some((frame) => frame && inheritedDocument(frame)))
                return { target: info.target, tree };
              const check = await this.api.debugger
                .sendCommand({ tabId, sessionId }, 'Page.getFrameTree', {})
                .catch(() => undefined);
              const frame = check?.frameTree?.frame;
              const confirmed = Boolean(
                frame?.id === info.target &&
                  frame.loaderId &&
                  tree?.frame.id === info.target &&
                  frame.loaderId === tree.frame.loaderId &&
                  frame.url === tree.frame.url &&
                  frame.securityOrigin === tree.frame.securityOrigin
              );
              return { target: info.target, tree, confirmed };
            },
            () => ({ target: info.target })
          )
        )
    );
  }

  inheritedPlaced(native, local, remote) {
    const expected = native.filter((frame) => !erroredFrame(frame) && inheritedDocument(frame));
    if (!expected.length) return true;
    if (remote.some((child) => !child.tree || !child.confirmed)) return false;
    const seen = [];
    const pending = [local, ...remote.map((child) => child.tree)];
    while (pending.length) {
      const node = pending.pop();
      if (inheritedDocument(node.frame)) {
        if (!node.frame.loaderId || needsOrigin(node.frame)) return false;
        seen.push(textOf(node.frame.url));
      }
      pending.push(...(node.childFrames ?? []));
    }
    return JSON.stringify(seen.sort()) === JSON.stringify(expected.map((f) => f.url).sort());
  }

  placementProtection(tab, frames, localTree, childTrees, refuse) {
    const protectedIds = new Set(
      frames
        .filter((frame) => {
          if (!erroredFrame(frame)) return frameProtected(frame);
          return guard.url(textOf(frame.url)) || this.failedUrlProtected(frame.url);
        })
        .map((frame) => frame.frameId)
    );
    let errorPages = 0;
    const pending = [localTree];
    for (const { target, tree } of childTrees) {
      if (!tree) continue;
      if (
        tree.frame?.id !== target ||
        !tree.frame.loaderId ||
        (tree.childFrames !== undefined && !Array.isArray(tree.childFrames))
      )
        refuse();
      pending.push(tree);
    }
    while (pending.length) {
      const node = pending.pop();
      const frame = node?.frame;
      if (!frame) refuse();
      if (erroredFrame(frame)) errorPages++;
      if (this.frameHidden(tab, frame)) {
        this.markPlacement(frames, frame, protectedIds, refuse);
      }
      pending.push(...(node.childFrames ?? []));
    }
    if (errorPages !== frames.filter(erroredFrame).length) refuse();
    return protectedIds;
  }

  markPlacement(frames, frame, protectedIds, refuse) {
    const error = erroredFrame(frame);
    const group = frames.filter((item) => erroredFrame(item) === error);
    const url = error ? frame.unreachableUrl : frame.url;
    const matching = group.filter((item) => item.url === url);
    const candidates = matching.length ? matching : group;
    if (
      !candidates.length ||
      (candidates.length > 1 && !candidates.every((item) => protectedIds.has(item.frameId)))
    )
      refuse();
    for (const item of candidates) protectedIds.add(item.frameId);
  }

  frameReply(snapshot) {
    const kinds = snapshot.frames.map((frame) =>
      erroredFrame(frame)
        ? 'error'
        : snapshot.protectedFrameIds.has(frame.frameId)
          ? 'protected'
          : snapshot.inheritedPlaced === false && inheritedDocument(frame)
            ? 'unknown'
            : 'ordinary'
    );
    const errorProtected = snapshot.frames.map((frame) =>
      snapshot.protectedFrameIds.has(frame.frameId)
    );
    const ordinary = kinds.every(
      (kind, index) => kind === 'ordinary' || (kind === 'error' && errorProtected[index] === false)
    );
    return {
      version: 2,
      revision: snapshot.framesRevision,
      ...(ordinary ? { rootFrameId: snapshot.rootFrameId } : {}),
      rootLoaderId: snapshot.rootLoaderId,
      frames: snapshot.frames.map((frame, index) => ({
        ...(ordinary ? { frameId: frame.frameId, parentFrameId: frame.parentFrameId } : {}),
        kind: kinds[index],
        ...(kinds[index] === 'error' ? { errorProtected: errorProtected[index] } : {}),
      })),
      localFrames: ordinary ? [...snapshot.localFrames] : [],
      remoteOwners: ordinary
        ? snapshot.remoteOwners.map(({ frameId, backendNodeId }) => ({ frameId, backendNodeId }))
        : [],
    };
  }

  sessionsOf(tabId) {
    return [...(this.tabState(tabId)?.sessions ?? [])];
  }

  inflight(tabId, command) {
    let entry;
    const dropped = new Promise((_, reject) => {
      entry = reject;
    });
    let set = this.state.inflight.get(tabId);
    if (!set) {
      set = new Set();
      this.state.inflight.set(tabId, set);
    }
    set.add(entry);
    return Promise.race([command, dropped]).finally(() => {
      set.delete(entry);
      if (set.size === 0 && this.state.inflight.get(tabId) === set)
        this.state.inflight.delete(tabId);
    });
  }

  drop(tabId) {
    const set = this.state.inflight.get(tabId);
    if (!set) return;
    this.state.inflight.delete(tabId);
    for (const reject of set) reject(new Error('Target detached'));
  }

  send(tabId, method, params) {
    const revision = this.tabState(tabId)?.originRevision ?? 0;
    return this.inflight(tabId, this.api.debugger.sendCommand({ tabId }, method, params)).then(
      (result) => {
        if (
          ['Page.getFrameTree', 'Page.getResourceTree'].includes(method) &&
          result?.frameTree &&
          typeof result.frameTree === 'object'
        )
          this.frameTrees.set(result.frameTree, revision);
        return result;
      }
    );
  }

  failedAt(tabId, url) {
    const failed = this.state.failed.get(tabId);
    return Boolean(failed) && unfragmented(textOf(url)) === failed;
  }

  view(tab) {
    if (!this.failedAt(tab?.id, tab?.url)) return tab;
    const pendingUrl = this.failedAt(tab.id, tab.pendingUrl) ? '' : tab.pendingUrl;
    return { ...tab, url: ERROR_PAGE, title: '', pendingUrl };
  }

  async read(tabId) {
    return this.view(await readTab(this.api, tabId));
  }

  async confirmed(tabId) {
    const tab = await readTab(this.api, tabId);
    if (!blocked(tab.url) && !this.failedAt(tabId, tab.url)) return tab;
    if (await this.nativeError(tabId, tab)) return errorView(tab);
    if (!this.tabState(tabId) && !this.failedAt(tabId, tab.url)) return tab;
    return (await this.confirmedError(tabId, tab, true)) ? errorView(tab) : tab;
  }

  async observedInfo(tab) {
    const info = this.info(tab);
    const state = this.tabState(tab.id);
    if (state?.sealedFailedUrl || state?.residual.has(state.mainFrameId))
      return sealedInfo(info, state.sealedFailedUrl);
    if (
      urlProtected(guard, tab.pendingUrl) ||
      !inheritedDocument({ url: tab.url }) ||
      !this.sessionsOf(tab.id).length ||
      this.firstLoadPending(tab)
    )
      return info;
    try {
      if (blocked(tab.url)) return info;
      const frame = await this.frameOf(tab.id);
      if (!frame?.loaderId || frame.url !== tab.url || this.protectedOrigin(frame.securityOrigin))
        return info;
      if (this.frameProtected(this.tabState(tab.id), frame.id)) return info;
      const answer = await this.readWorld(tab.id, frame.id, '[self.origin, document.title]');
      if (
        !Array.isArray(answer) ||
        typeof answer[0] !== 'string' ||
        !answer[0] ||
        this.protectedOrigin(answer[0]) ||
        typeof answer[1] !== 'string'
      )
        return info;
      if (
        (await this.frameOf(tab.id))?.loaderId === frame.loaderId &&
        this.sessionsOf(tab.id).length
      )
        return { ...info, url: tab.url, title: answer[1] };
    } catch {}
    return info;
  }

  firstLoadPending(tab) {
    const state = this.tabState(tab.id);
    if (tab.url !== 'about:blank' || tab.status === 'complete' || !state?.mainFrameId) return false;
    if (state.startedFrames.has(state.mainFrameId)) return true;
    return [...state.paused.values()].some(
      ({ method, params }) =>
        method === 'Fetch.requestPaused' &&
        params.resourceType === 'Document' &&
        params.frameId === state.mainFrameId &&
        params.responseStatusCode === undefined &&
        params.responseErrorReason === undefined
    );
  }

  info(tab) {
    const url = textOf(tab.url);
    const pending = textOf(tab.pendingUrl);
    const shown = urlProtected(guard, url) ? redactedUrl(url) : url;
    const unknown = inheritedDocument({ url });
    const hidden = unknown || shown !== url || urlProtected(guard, pending);
    const reported = shown || (urlProtected(guard, pending) ? redactedUrl(pending) : pending);
    const marked = signInMarker(url) || (!url && signInMarker(pending));
    const out = {
      targetId: String(tab.id),
      type: 'page',
      title: hidden ? (reported === url ? '' : reported) : (tab.title ?? ''),
      url: unknown && !marked && !urlProtected(guard, pending) ? 'about:blank' : reported,
      attached: this.sessionsOf(tab.id).length > 0,
      canAccessOpener: false,
    };
    const openerId = openerIdOf(tab);
    if (openerId !== undefined) out.openerId = String(openerId);
    return out;
  }

  forget(tabId) {
    void this.debuggerGate.drop(tabId);
    this.debuggerGate.placements.delete(tabId);
    this.drop(tabId);
    const tab = this.tabState(tabId);
    if (tab) for (const sessionId of tab.sessions) this.state.sessions.delete(sessionId);
    this.state.tabs.delete(tabId);
    this.state.ownedTabs.delete(tabId);
    this.issued.delete(tabId);
    if (tab) this.moved(tabId, tab, true);
  }

  release(tabId) {
    const sessions = this.sessionsOf(tabId);
    const owned = this.state.ownedTabs.has(tabId);
    if (sessions.length === 0 && !owned) return;
    for (const sessionId of sessions) this.state.cut.add(sessionId);
    while (this.state.cut.size > 1000) this.state.cut.delete(this.state.cut.values().next().value);
    this.forget(tabId);
    for (const sessionId of sessions) {
      this.post({
        method: 'Target.detachedFromTarget',
        params: { sessionId, targetId: String(tabId) },
        sessionId,
      });
    }
    if (owned) void this.unattach(tabId).catch(() => undefined);
  }

  unattach(tabId) {
    const rescue = debuggerRescue(this.api);
    const detaching = Promise.resolve(this.api.debugger.detach({ tabId }));
    detaching.then(
      () => rescue.unclaim(tabId, this),
      (error) =>
        /not attached|No tab with id/i.test(String(error?.message)) && rescue.unclaim(tabId, this)
    );
    return detaching;
  }

  async applyFetch(tabId) {
    const tab = this.tabState(tabId);
    if (!tab) return;
    const patterns = [BACKEND];
    let handleAuthRequests = false;
    for (const sessionId of tab.sessions) {
      const session = this.state.sessions.get(sessionId);
      if (!session?.patterns) continue;
      patterns.push(...session.patterns);
      handleAuthRequests ||= session.auth;
    }
    await this.send(tabId, 'Fetch.enable', { patterns, handleAuthRequests });
  }

  async targets() {
    const listed = this.api.tabs.query({});
    const active = this.api.tabs
      .query({ active: true, lastFocusedWindow: true })
      .then((found) => (typeof found[0]?.id === 'number' ? found[0].id : undefined))
      .catch(() => undefined);
    const [tabs, activeId] = await Promise.all([listed, active]);
    const targetInfos = [];
    for (const tab of tabs) {
      if (typeof tab.id !== 'number') continue;
      this.state.seen.add(tab.id);
      targetInfos.push({ ...(await this.observedInfo(tab)), active: tab.id === activeId });
    }
    return { targetInfos };
  }

  async targetInfo(params) {
    if (typeof params.targetId !== 'string') {
      return {
        targetInfo: {
          targetId: 'browser',
          type: 'browser',
          title: '',
          url: '',
          attached: true,
          canAccessOpener: false,
        },
      };
    }
    const tabId = tabFrom(params.targetId);
    const tab = await readTab(this.api, tabId);
    this.state.seen.add(tabId);
    return { targetInfo: await this.observedInfo(tab) };
  }

  async discover(params) {
    const on = params.discover === true;
    const was = this.state.discover;
    this.state.discover = on;
    if (!on || was) return {};
    const tabs = await this.api.tabs.query({});
    for (const tab of tabs) {
      if (typeof tab.id !== 'number') continue;
      this.state.seen.add(tab.id);
      this.post({
        method: 'Target.targetCreated',
        params: { targetInfo: await this.observedInfo(tab) },
      });
    }
    return {};
  }

  async create(params) {
    const url = typeof params.url === 'string' ? params.url : '';
    unparseableDestination(url);
    if (relative(url)) throw new Error(RELATIVE);
    if (wrapsAbout(url, protectedRules.innerSchemes)) throw new Error(ABOUT_WRAPPED);
    if (blocked(url)) refusal();
    if (params.newWindow === true) {
      const created = await this.api.windows.create({
        url: url || 'about:blank',
        type: params.decorated === false ? 'popup' : 'normal',
        focused: typeof params.focus === 'boolean' ? params.focus : params.background === false,
      });
      const tabId = created?.tabs?.[0]?.id;
      if (typeof tabId !== 'number')
        throw new Error('chrome.windows.create did not return a tab id');
      return this.opened(created.tabs[0]);
    }
    const tab = await bounded(
      this.api.tabs.create({ url: url || 'about:blank', active: false }),
      10000,
      'Target.createTarget'
    );
    if (typeof tab?.id !== 'number') throw new Error('chrome.tabs.create did not return a tab id');
    return this.opened(tab);
  }

  async opened(tab) {
    const landed = [textOf(tab.pendingUrl), textOf(tab.url)];
    if (landed.some((url) => url && guard.url(url))) {
      await this.api.tabs.remove(tab.id).catch(() => undefined);
      refusal();
    }
    return { targetId: String(tab.id) };
  }

  async guarded(params) {
    const tabId = tabFrom(readTargetId(params));
    await demandTab(await this.confirmed(tabId));
    return tabId;
  }

  async closeTarget(params) {
    const tabId = await this.guarded(params);
    const owned = this.state.ownedTabs.has(tabId);
    const sessions = this.sessionsOf(tabId);
    this.forget(tabId);
    for (const sessionId of sessions) {
      this.post({
        method: 'Target.detachedFromTarget',
        params: { sessionId, targetId: String(tabId) },
        sessionId,
      });
    }
    if (owned) {
      await bounded(this.unattach(tabId), 5000, 'detach').catch(() => undefined);
    }
    await bounded(this.api.tabs.remove(tabId), 10000, 'Target.closeTarget');
    return { success: true };
  }

  async rootProtected(tabId, frame) {
    if (frameAccessProtected(frame)) return true;
    if (frame.url !== ERROR_PAGE) return false;
    const entries = await bounded(
      Promise.resolve(this.api.webNavigation?.getAllFrames?.({ tabId })),
      2000,
      'error root'
    );
    return nativeRootProtected(entries);
  }

  async abortAttach(tabId) {
    await this.send(tabId, 'Fetch.disable', {}).catch(() => undefined);
    this.forget(tabId);
    await bounded(this.unattach(tabId), 5000, 'detach').catch(() => undefined);
  }

  async inventory(tabId, tab) {
    for (let attempt = 0; attempt < 3 && this.tabState(tabId) === tab; attempt++) {
      try {
        const root = await this.inventoryRoot(tabId, tab);
        if (root !== false) return root;
      } catch (error) {
        if (!(error instanceof OriginMoved) || attempt === 2) throw error;
      }
    }
    return undefined;
  }

  async inventoryRoot(tabId, tab) {
    const read = (method, params) => this.send(tabId, method, params);
    let tree = await frameTree(read);
    if (!tree) return undefined;
    let main = tree?.frameTree?.frame;
    if (!main || typeof main.id !== 'string' || main.id === '') return undefined;
    const url = textOf(main.url);
    const unsettled =
      typeof main.loaderId !== 'string' || main.loaderId === '' || guard.inheriting(url);
    if (unsettled) {
      if ((await this.observedFrameProtected(tabId, main)) && !tab.residual.has(main.id))
        return undefined;
      tree = await frameTree(read);
      if (!tree) return undefined;
      main = tree?.frameTree?.frame;
      if (!main || typeof main.id !== 'string' || main.id === '') return undefined;
    }
    if (typeof main.loaderId !== 'string' || main.loaderId === '') return undefined;
    if (this.frameProtected(tab, main.id) && !tab.residual.has(main.id)) return undefined;
    if (await this.rootProtected(tabId, main)) return undefined;
    if ((await this.observedFrameProtected(tabId, main)) && !tab.residual.has(main.id))
      return undefined;
    if (!tab.mainFrameId) tab.mainFrameId = main.id;
    tab.attachRoot = {
      frameId: main.id,
      loaderId: main.loaderId,
      unreachableUrl: textOf(main.unreachableUrl),
    };
    if (!(await this.indexFrames(tabId, tab, tree.frameTree))) return false;
    tab.sealedFailedUrl = sealedFailedUrl(main);
    if (sealsEvents(tab)) tab.holdRevision++;
    tab.documents.remember(tree.frameTree);
    return {
      frameId: main.id,
      loaderId: main.loaderId,
      unreachableUrl: textOf(main.unreachableUrl),
    };
  }

  async sameInventoriedRoot(tabId, tab, expected) {
    if (!expected?.frameId || !expected?.loaderId) return false;
    let tree;
    try {
      tree = await bounded(this.send(tabId, 'Page.getFrameTree', {}), 5000, 'frames');
    } catch {
      return false;
    }
    const main = tree?.frameTree?.frame;
    if (!main || main.id !== expected.frameId || main.loaderId !== expected.loaderId) return false;
    if (textOf(main.url).startsWith('chrome-error:')) {
      if (textOf(main.unreachableUrl) !== expected.unreachableUrl) return false;
    }
    if (await this.rootProtected(tabId, main)) return false;
    return true;
  }

  async stabilizeInventoriedRoot(tabId, tab, judged) {
    let current = judged;
    for (let attempt = 0; ; attempt++) {
      if (await this.sameInventoriedRoot(tabId, tab, current)) return current;
      if (attempt === 3) return undefined;
      await new Promise((resolve) => setTimeout(resolve, 50));
      current = await this.inventory(tabId, tab);
      if (!current) return undefined;
    }
  }

  async indexFrames(tabId, tab, tree) {
    const revision = this.frameTrees.get(tree) ?? tab.originRevision;
    const pending = [{ node: tree, parentId: '' }];
    while (pending.length > 0) {
      const { node, parentId } = pending.pop();
      const frame = node?.frame;
      const id = typeof frame?.id === 'string' ? frame.id : '';
      if (revision !== tab.originRevision) return false;
      if (id && parentId) {
        tab.frameParents.set(id, parentId);
        if (sealedFailedUrl(frame)) tab.sealedChildren.add(id);
      }
      if (id && tab.frames.get(id) !== true) {
        const protectedDoc = await this.observedFrameProtected(tabId, frame).catch((error) => {
          if (revision !== tab.originRevision) return true;
          throw error;
        });
        if (revision !== tab.originRevision) return false;
        tab.frames.set(id, protectedDoc);
      }
      if (!Array.isArray(node?.childFrames)) continue;
      for (const child of node.childFrames) pending.push({ node: child, parentId: id || parentId });
    }
    return true;
  }

  async frameOf(tabId, frameId) {
    const tree = await bounded(this.send(tabId, 'Page.getFrameTree', {}), 5000, 'frames');
    return frameIn(tree?.frameTree, frameId);
  }

  async readWorld(tabId, frameId, expression) {
    const world = await bounded(
      this.send(tabId, 'Page.createIsolatedWorld', { frameId, worldName: ABOUT_WORLD }),
      5000,
      'origin'
    );
    if (!Number.isInteger(world?.executionContextId)) throw new Error('no isolated world');
    const answer = await bounded(
      this.send(tabId, 'Runtime.evaluate', {
        expression,
        contextId: world?.executionContextId,
        returnByValue: true,
      }),
      5000,
      'origin'
    );
    if (answer?.exceptionDetails) throw new Error('no world result');
    return answer?.result?.value;
  }

  async documentOrigin(tabId, frameId) {
    const origin = await this.readWorld(tabId, frameId, 'self.origin');
    if (typeof origin !== 'string') throw new Error('no origin');
    return origin;
  }

  async frameOrigin(tabId, frame) {
    const tab = this.tabState(tabId);
    const revision = tab?.originRevision;
    const origin = await this.documentOrigin(tabId, frame.id).catch(() => undefined);
    const current = await this.frameOf(tabId, frame.id);
    if (!frame.loaderId || !current?.loaderId) throw new Error(UNSETTLED);
    if (current.loaderId !== frame.loaderId || tab?.originRevision !== revision)
      throw new OriginMoved(UNSETTLED);
    if (frameProtected(current)) {
      tab.frames.set(frame.id, true);
      tab.residual.delete(frame.id);
      refusal();
    }
    const result = origin ?? textOf(current.securityOrigin);
    const failed = origin === undefined && needsOrigin(current);
    if (failed) holdOrigin(tab, frame.id, frame.loaderId);
    if (tab.residual.get(frame.id) === frame.loaderId) {
      tab.frames.set(
        frame.id,
        tab.logs.protectedTargets.has(frame.id) ||
          frameContentProtected({
            ...current,
            securityOrigin: result,
            originRead: failed ? 'failed' : 'ok',
          })
      );
      if (!failed) tab.residual.delete(frame.id);
    }
    return result;
  }

  async resolveTree(tabId, tree) {
    const tab = this.tabState(tabId);
    const revision = this.frameTrees.get(tree) ?? tab.originRevision;
    const check = () => {
      if (tab.originRevision !== revision) throw new Error(UNSETTLED);
    };
    check();
    await resolveFrameOrigins(
      tree,
      (_id, frame) => this.frameOrigin(tabId, frame),
      (frame) => {
        check();
        if (tab.residual.get(frame.id) === frame.loaderId && !needsOrigin(frame)) {
          tab.frames.set(
            frame.id,
            tab.logs.protectedTargets.has(frame.id) || frameContentProtected(frame)
          );
          tab.residual.delete(frame.id);
        }
      }
    );
    check();
  }

  async observedFrameProtected(tabId, frame) {
    if (frame.parentId ? frameContentProtected(frame) : frameAccessProtected(frame)) return true;
    if (!needsOrigin(frame)) return false;
    frame.securityOrigin = await this.frameOrigin(tabId, frame);
    return this.tabState(tabId).residual.has(frame.id) || frameProtected(frame);
  }

  async openBlank(tabId, params, about) {
    if (about.pathname !== 'blank') throw new Error(ABOUT_OTHER);
    const url = about.href;
    const before = await this.frameOf(tabId, textOf(params.frameId));
    if (!before) throw new Error('No frame with given id found');
    const world = await this.send(tabId, 'Page.createIsolatedWorld', {
      frameId: before.id,
      worldName: ABOUT_WORLD,
    });
    const ran = await this.send(tabId, 'Runtime.evaluate', {
      expression: assignExpression(url),
      contextId: world?.executionContextId,
    });
    if (ran?.exceptionDetails) throw new Error(ABOUT_STUCK);
    if (sameDocument(`${textOf(before.url)}${textOf(before.urlFragment)}`, url)) {
      return { frameId: before.id };
    }
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const now = await this.frameOf(tabId, before.id);
      if (!now || now.loaderId === before.loaderId) continue;
      if (await this.observedFrameProtected(tabId, now)) refusal();
      return { frameId: before.id, loaderId: now.loaderId, isDownload: false };
    }
    throw new Error(ABOUT_STUCK);
  }

  async attach(params) {
    if (params.flatten !== true) throw new Error('only flatten: true is supported');
    const targetId = readTargetId(params);
    const tabId = tabFrom(targetId);
    const seen = await demandTab(await this.confirmed(tabId));
    let tab = this.tabState(tabId);
    let created = false;
    if (!tab) {
      if (!this.state.ownedTabs.has(tabId)) {
        const rescue = debuggerRescue(this.api);
        await rescue.claim(tabId, this);
        const attaching = Promise.resolve(this.api.debugger.attach({ tabId }, '1.3'));
        attaching.catch(() => rescue.unclaim(tabId, this));
        await bounded(attaching, 10000, 'Target.attachToTarget').catch((error) => {
          if (foreignFrame(error)) throw new Error(EXTENSION_FRAME);
          throw error;
        });
        this.state.ownedTabs.add(tabId);
      }
      tab = {
        sessions: new Set(),
        mainFrameId: '',
        pageUrl: seen.url,
        frames: new Map(),
        worlds: new Worlds(),
        documents: new DocumentBindings(),
        sheets: new Sheets(),
        sheetNames: new Map(),
        sheetMasks: new Set(),
        logs: new PageLogs(),
        pendingFrames: new Set(),
        startedFrames: new Set(),
        ordinaryStarts: new Set(),
        page: new Set(),
        lifecycle: new Set(),
        pageObserved: false,
        runtime: new Map(),
        requests: new Map(),
        sealedRequests: new Map(),
        fetchOwners: new Map(),
        interceptions: new Map(),
        requestOwners: new Map(),
        networkStreams: new NetworkStreams(anyProtected),
        held: new Map(),
        heldDocuments: new Map(),
        frameParents: new Map(),
        swappedParents: new Map(),
        settled: new Set(),
        hops: new Map(),
        reroutes: new Map(),
        paused: new Map(),
        settings: new Set(),
        epoch: 0,
        frameEvents: 0,
        framesRevision: nextRevision(),
        framesLease: undefined,
        cast: undefined,
        castHalting: 0,
        lostCasts: new Map(),
        retiredFrames: new Set(),
        withheldSnapshots: new Set(),
        originRevision: 0,
        holdRevision: 0,
        workerRoot: 0,
        residual: new Map(),
        sealedChildren: new Set(),
        placementPending: new Set(),
        debuggerChildren: new Set(),
        debuggerChildInfo: new Map(),
        debuggerRevision: 0,
        childReobserveRunning: null,
        childReobservePending: null,
        wake: new Wake((method, params) => this.send(tabId, method, params)),
      };
      this.state.tabs.set(tabId, tab);
      created = true;
      try {
        await bounded(this.applyFetch(tabId), 10000, 'Target.attachToTarget');
      } catch (error) {
        await this.abortAttach(tabId);
        throw error;
      }
      tab.pageObserved = await bounded(
        this.send(tabId, 'Page.enable', {}).then(() =>
          this.send(tabId, 'Page.setLifecycleEventsEnabled', { enabled: true })
        ),
        2000,
        'page'
      ).then(
        () => true,
        () => false
      );
      let judged;
      try {
        judged = await this.inventory(tabId, tab);
      } catch (error) {
        await this.abortAttach(tabId);
        throw error;
      }
      const unwatched = !judged ? protectedRules.refusal : await this.watchRuntime(tabId);
      if (unwatched) {
        await this.abortAttach(tabId);
        throw new Error(unwatched);
      }
      return this.announceAttach(tabId, targetId, created, judged);
    }
    const judged = await this.inventory(tabId, tab);
    if (!judged) refusal();
    return this.announceAttach(tabId, targetId, created, judged);
  }

  async announceAttach(tabId, targetId, created, judged) {
    let tab = this.tabState(tabId);
    let stable;
    try {
      stable = tab ? await this.stabilizeInventoriedRoot(tabId, tab, judged) : undefined;
    } catch (error) {
      if (created) await this.abortAttach(tabId);
      throw error;
    }
    if (!tab || !stable) {
      if (created) await this.abortAttach(tabId);
      refusal();
    }
    const current = await readTab(this.api, tabId).catch(() => undefined);
    if (!current) {
      if (created) await this.abortAttach(tabId);
      refusal();
    }
    const viewed = matchingFailure(current, stable.unreachableUrl) ? errorView(current) : current;
    let seen;
    try {
      seen = await demandTab(viewed);
    } catch (error) {
      if (created) await this.abortAttach(tabId);
      throw error;
    }
    tab = this.tabState(tabId);
    if (!tab) {
      if (created) await this.abortAttach(tabId);
      refusal();
    }
    if (created) {
      await bounded(
        this.send(tabId, 'Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
        }),
        5000,
        'children'
      ).catch(() => undefined);
    }
    tab.pageUrl = seen.url;
    const sessionId = this.state.sessions.has(targetId)
      ? `${targetId}.${++this.state.counter}`
      : targetId;
    this.state.cut.delete(sessionId);
    this.state.sessions.set(sessionId, { tabId, patterns: null, auth: false, losses: 0 });
    tab.sessions.add(sessionId);
    this.sessionsChanged(tabId, tab);
    this.state.seen.add(tabId);
    this.post({
      method: 'Target.attachedToTarget',
      params: {
        sessionId,
        targetInfo: { ...(await this.observedInfo(current)), attached: true },
        waitingForDebugger: false,
      },
    });
    return { sessionId };
  }

  async watchRuntime(tabId) {
    try {
      await bounded(this.send(tabId, 'Runtime.enable', {}), 10000, 'runtime');
      return undefined;
    } catch {
      return UNWATCHED;
    }
  }

  async settlePaused(tabId, sessionId) {
    const tab = this.tabState(tabId);
    if (!tab) return;
    for (const [requestId, entry] of tab.paused) {
      if (entry.owner !== sessionId || entry.claimed) continue;
      await this.advance(tabId, requestId, entry).catch(() => undefined);
    }
  }

  async detach(params) {
    const sessionId = params.sessionId;
    if (typeof sessionId !== 'string') return {};
    const session = this.state.sessions.get(sessionId);
    if (!session) return {};
    const { tabId } = session;
    const tab = this.tabState(tabId);
    if (tab?.cast?.lease && tab.cast.session === session) this.haltCast(tabId, tab, tab.cast);
    tab?.lostCasts.delete(session);
    await this.debuggerGate.drop(tabId, sessionId);
    this.state.sessions.delete(sessionId);
    tab?.sessions.delete(sessionId);
    tab?.runtime.delete(sessionId);
    tab?.logs.detach(sessionId);
    if (tab && tab.sessions.size > 0) {
      this.sessionsChanged(tabId, tab);
      await bounded(this.settlePaused(tabId, sessionId), 5000, 'detach').catch(() => undefined);
      await bounded(this.applyFetch(tabId), 5000, 'detach').catch(() => undefined);
      return {};
    }
    const owned = this.state.ownedTabs.has(tabId);
    this.forget(tabId);
    if (owned) {
      await bounded(this.unattach(tabId), 5000, 'detach').catch(() => undefined);
    }
    return {};
  }

  candidates(tabId, paused, after) {
    const out = [];
    let passed = after === undefined;
    const sessions = this.sessionsOf(tabId);
    const outgoingStage =
      paused.authChallenge === undefined &&
      paused.responseStatusCode === undefined &&
      paused.responseErrorReason === undefined;
    if (outgoingStage) sessions.reverse();
    for (const sessionId of sessions) {
      if (!passed) {
        if (sessionId === after) passed = true;
        continue;
      }
      const session = this.state.sessions.get(sessionId);
      if (!session?.patterns) continue;
      if (paused.authChallenge !== undefined) {
        const matched = session.patterns.some((p) =>
          patternMatches({ ...p, requestStage: 'Request' }, paused)
        );
        if (session.auth && matched) out.push(sessionId);
        continue;
      }
      if (session.patterns.some((p) => patternMatches(p, paused))) out.push(sessionId);
    }
    return out;
  }

  addressed(tab, params, sessionId) {
    const { requestId, redirectedRequestId } = params;
    if (typeof requestId !== 'string') return params;
    let given = tab.interceptions.get(requestId);
    if (!given) {
      given = new Map();
      tab.interceptions.set(requestId, given);
      if (tab.interceptions.size > 5000)
        tab.interceptions.delete(tab.interceptions.keys().next().value);
    }
    if (!given.has(sessionId))
      given.set(sessionId, given.size === 0 ? requestId : `${requestId}~${given.size}`);
    const out = { ...params, requestId: given.get(sessionId) };
    const before = tab.interceptions.get(redirectedRequestId)?.get(sessionId);
    if (before !== undefined) out.redirectedRequestId = before;
    return out;
  }

  unaddressed(tab, params, sessionId) {
    const { requestId } = params;
    if (typeof requestId !== 'string') return params;
    const [base] = requestId.split('~');
    const given = tab.interceptions.get(base);
    if (!given) return params;
    return { ...params, requestId: given.get(sessionId) === requestId ? base : '' };
  }

  async advance(tabId, requestId, entry) {
    const tab = this.tabState(tabId);
    if (!tab) return;
    const [next] = this.candidates(tabId, entry.params, entry.owner);
    if (next !== undefined) {
      entry.owner = next;
      entry.claimed = false;
      this.post(
        {
          method: entry.method,
          params: this.addressed(tab, entry.params, next),
          sessionId: next,
        },
        entry.method,
        undefined,
        entry.arrival
      );
      return;
    }
    tab.paused.delete(requestId);
    if (entry.method === 'Fetch.authRequired') {
      await this.answer(tabId, 'Fetch.continueWithAuth', {
        requestId,
        authChallengeResponse: { response: 'Default' },
      });
      return;
    }
    await this.answer(tabId, 'Fetch.continueRequest', { requestId });
  }

  async rerouted(tabId, tab, requestId, params) {
    const waiting = tab.reroutes.get(requestId);
    const settled =
      params.responseStatusCode !== undefined || params.responseErrorReason !== undefined;
    if (!waiting || !settled) return false;
    tab.reroutes.delete(requestId);
    const url = requestUrl(params);
    const named =
      urlProtected(guard, url) || headersNameProtected(params.responseHeaders, anyProtected, url);
    if (named && typeof params.networkId === 'string') tab.requests.set(params.networkId, true);
    waiting(!named);
    if (!named) return false;
    await this.send(tabId, 'Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
    return true;
  }

  async reroute(tabId, tab, requestId, params) {
    const seen = new Promise((resolve) => tab.reroutes.set(requestId, resolve));
    try {
      await this.answer(tabId, 'Fetch.continueRequest', { ...params, interceptResponse: true });
    } catch (error) {
      tab.reroutes.delete(requestId);
      throw error;
    }
    const late = new Promise((resolve) => setTimeout(resolve, 10000, true));
    const allowed = await Promise.race([seen, late]);
    tab.reroutes.delete(requestId);
    if (!allowed) throw new Error(REROUTE);
    return {};
  }

  async onPaused(tabId, method, params, arrival) {
    const tab = this.tabState(tabId);
    if (!tab) return;
    const requestId = textOf(params?.requestId);
    if (await this.rerouted(tabId, tab, requestId, params ?? {})) return;
    const url = requestUrl(params);
    const frameId = textOf(params?.frameId);
    const prior = tab.fetchOwners.get(requestId);
    const network = tab.requestOwners.get(params?.networkId);
    const initiated = Object.entries(params?.request?.headers ?? {}).some(
      ([name, value]) => /^(origin|referer)$/i.test(name) && urlProtected(guard, value)
    );
    const unknown = this.unplacedOwner(tab, frameId) && network !== false && prior !== false;
    const protectedOwner =
      this.frameProtected(tab, frameId) ||
      network === true ||
      prior === true ||
      initiated ||
      unknown;
    const isProtected = urlProtected(guard, url) || protectedOwner;
    tab.fetchOwners.set(requestId, isProtected);
    if (tab.fetchOwners.size > 5000) tab.fetchOwners.delete(tab.fetchOwners.keys().next().value);
    if (typeof params?.networkId === 'string') {
      this.noteOwner(tab, params.networkId, protectedOwner);
      const before = tab.requests.get(params.networkId) === true;
      tab.requests.set(params.networkId, before || isProtected);
    }
    if (isProtected) {
      const atRequest =
        params.responseStatusCode === undefined && params.responseErrorReason === undefined;
      if (method === 'Fetch.authRequired') {
        await this.send(tabId, 'Fetch.continueWithAuth', {
          requestId,
          authChallengeResponse: { response: 'Default' },
        }).catch(() => undefined);
        return;
      }
      if (params.resourceType === 'Document' && atRequest && urlProtected(guard, url)) {
        await this.protectedDocument(tabId, tab, requestId, frameId, url);
        return;
      }
      await this.send(tabId, 'Fetch.continueRequest', { requestId }).catch(() => undefined);
      return;
    }
    const named =
      tab.requests.get(params?.networkId) === true ||
      headersNameProtected(params.responseHeaders, anyProtected, url);
    if (named && typeof params.networkId === 'string') tab.requests.set(params.networkId, true);
    const [first] = this.candidates(tabId, params);
    if (first === undefined) {
      if (method === 'Fetch.authRequired') {
        await this.send(tabId, 'Fetch.continueWithAuth', {
          requestId,
          authChallengeResponse: { response: 'Default' },
        }).catch(() => undefined);
        return;
      }
      await this.send(tabId, 'Fetch.continueRequest', { requestId }).catch(() => undefined);
      return;
    }
    tab.paused.set(requestId, {
      owner: first,
      params,
      method,
      named,
      arrival: this.later(arrival),
    });
    const addressed = this.addressed(tab, params, first);
    this.post({ method, params: addressed, sessionId: first }, method, undefined, arrival);
  }

  frameProtected(tab, frameId) {
    return typeof frameId === 'string' && tab.frames.get(frameId) === true;
  }

  frameHidden(tab, frame) {
    return this.frameProtected(tab, frame.id) || frameContentProtected(frame);
  }

  async seal(tabId, tab, method, params, document) {
    const tree = await bounded(this.send(tabId, 'Page.getFrameTree', {}), 5000, 'frames').catch(
      () => refusal()
    );
    await this.resolveTree(tabId, tree?.frameTree);
    const hidden = (frame) => this.frameHidden(tab, frame);
    const frames = frameSets(tree?.frameTree, hidden);
    if (frames.visible.size === 0) refusal();
    if (
      document &&
      (!frames.visible.has(document.frameId) ||
        !tab.documents.current(document, tree.frameTree) ||
        !tab.documents.current(tab.documents.frames.get(tab.mainFrameId), tree.frameTree) ||
        frameContentProtected(tree.frameTree.frame))
    )
      refusal();
    const seal = { ...frames, nodes: new Set(), loaders: frameLoaders(tree?.frameTree, hidden) };
    tab.seal = seal;
    if (frames.sealed.size === 0) return seal;
    if (typeof params.frameId === 'string' && !frames.visible.has(params.frameId)) refusal();
    if (method === 'DOMSnapshot.captureSnapshot') return seal;
    const snapshot = await bounded(
      this.send(tabId, 'DOMSnapshot.captureSnapshot', { computedStyles: [] }),
      10000,
      'snapshot'
    ).catch(() => refusal());
    seal.nodes = sealedNodes(snapshot, frames.visible);
    if (seal.nodes.size === 0) return seal;
    if (wholePage(method)) refusal();
    if (method.startsWith('CSS.')) this.scopeSheets(tab, seal, method, params);
    const { backend, dom, objects } = nodeSelectors(params);
    const ids = [...backend];
    const lookup = (nodeId) => this.backendOf(tabId, { nodeId }, true);
    const styled = method.startsWith('CSS.');
    for (const nodeId of dom)
      ids.push(await (styled ? lookup(nodeId).catch(() => refusal()) : lookup(nodeId)));
    for (const objectId of objects) ids.push(await this.backendOf(tabId, { objectId }, false));
    if (ids.some((id) => seal.nodes.has(id))) refusal();
    return seal;
  }

  scopeSheets(tab, seal, method, params) {
    const scope = sheetScope(method);
    if (!scope || sealedRoot(tab)) refusal();
    if (scope === 'frame' && !seal.loaders.has(params.frameId)) refusal();
    if (scope !== 'sheet') return;
    const ids = sheetIds(params);
    const frameId = params.header === undefined ? undefined : params.header?.frameId;
    if (params.header !== undefined && typeof frameId !== 'string') refusal();
    if (ids.length === 0 || !ids.every((id) => tab.sheets.shown(id, seal.loaders, frameId)))
      refusal();
  }

  sheetReply(tab, seal, method, result) {
    if (sheetScope(method) === 'list')
      return sheetList(method, result, (id) => tab.sheets.shown(id, seal.loaders));
    if (sheetMentions(result, (id) => tab.sheets.withheld(id, seal.loaders))) refusal();
    return result;
  }

  async backendOf(tabId, params, strict) {
    try {
      return (await this.send(tabId, 'DOM.describeNode', params))?.node?.backendNodeId;
    } catch (error) {
      if (strict) throw error;
      return undefined;
    }
  }

  async unseal(tabId, tab, seal, method, result) {
    if (method === 'DOMSnapshot.captureSnapshot') return pruneSnapshot(result, seal.visible);
    if (seal.sealed.size === 0) return result;
    this.cutNodes(tab, pruneSealed(result, seal));
    if (seal.nodes.size === 0) return result;
    if (method.startsWith('CSS.')) result = this.sheetReply(tab, seal, method, result);
    if (seal.nodes.has(result.backendNodeId) || seal.sealed.has(result.frameId)) refusal();
    if (typeof result.nodeId === 'number') {
      if (seal.nodes.has(await this.backendOf(tabId, { nodeId: result.nodeId }, false))) refusal();
    }
    if (Array.isArray(result.nodeIds)) {
      const kept = [];
      for (const nodeId of result.nodeIds) {
        const id = await this.backendOf(tabId, { nodeId }, false);
        if (!seal.nodes.has(id)) kept.push(nodeId);
      }
      result.nodeIds = kept;
    }
    return result;
  }

  cutNodes(tab, ids) {
    tab.cut ??= new Set();
    for (const id of ids) tab.cut.add(id);
    while (tab.cut.size > 100000) tab.cut.delete(tab.cut.values().next().value);
  }

  async sealEvent(tabId, tab, method, p, document) {
    if (method === 'DOM.documentUpdated') {
      tab.cut?.clear();
      return true;
    }
    try {
      await this.seal(
        tabId,
        tab,
        method,
        {
          ...p,
          nodeId: p.nodeId ?? p.parentId ?? p.parentNodeId ?? p.hostId ?? p.insertionPointId,
        },
        document
      );
    } catch {
      return false;
    }
    if (sealedEvent(p, tab.cut ?? new Set())) {
      this.cutNodes(tab, boundIds(p));
      return false;
    }
    const seal = {
      nodes: tab.seal?.nodes ?? new Set(),
      sealed: { has: (id) => this.frameProtected(tab, id) || tab.seal?.sealed.has(id) === true },
      visible: {
        has: (id) =>
          !this.frameProtected(tab, id) &&
          (tab.frames.get(id) === false || tab.seal?.visible.has(id) === true),
      },
    };
    try {
      this.cutNodes(tab, pruneSealed(p, seal));
    } catch {
      return false;
    }
    return true;
  }

  checkParams(method, params, tab) {
    if ((cookieSetter(method) || cookieReader(method)) && cookieUrlUnparseable(guard, params)) {
      throw new Error(protectedRules.unparseableRefusal);
    }
    unparseableDestination(params.url);
    if (NAVIGATES.has(method) && relative(params.url)) throw new Error(RELATIVE);
    if (NAVIGATES.has(method) && wrapsAbout(params.url, protectedRules.innerSchemes)) {
      throw new Error(ABOUT_WRAPPED);
    }
    if (cookieSetter(method)) {
      if (cookieRefused(guard, params)) throw new Error(COOKIES);
    } else if (
      urlProtected(guard, textOf(params.url), { readOnly: method.startsWith('Debugger.') })
    ) {
      refusal();
    }
    if (namesProtectedStorage(guard, params)) refusal();
    if (this.frameProtected(tab, params.frameId) && !tab.residual.has(params.frameId)) refusal();
    if (profiled(method) && tab.worlds.foreign) throw new Error(PROFILED);
    if (params.worldName === ABOUT_WORLD) throw new Error(RESERVED_WORLD);
    if (tab.worlds.named(params.worldName)) throw new Error(WORLD);
    const world = tab.worlds.refusal(params);
    if (world) throw new Error(world);
    if (method === 'Fetch.enable') {
      const patterns = Array.isArray(params.patterns) ? params.patterns : [];
      if (patterns.some((p) => patternProtected(guard, protectedRules, p))) refusal();
    }
  }

  async checkOriginRead(tabId, tab, frameId) {
    for (const id of new Set([tab.mainFrameId, frameId])) {
      if (!tab.residual.has(id)) continue;
      const frame = await this.frameOf(tabId, id);
      if (!frame || (await this.observedFrameProtected(tabId, frame))) refusal();
    }
  }

  async check(method, params, tabId, sessionId) {
    const tab = this.tabState(tabId);
    if (tab.residual.size && originContentMethod(method, params))
      await this.checkOriginRead(tabId, tab, params.frameId);
    this.checkParams(method, params, tab);
    if (method === 'Page.navigateToHistoryEntry') {
      const history = await this.send(tabId, 'Page.getNavigationHistory', {});
      const entry = (history?.entries ?? []).find((item) => item.id === params.entryId);
      if (urlProtected(guard, textOf(entry?.url))) refusal();
    }
    if (FETCH_ANSWERS.has(method) || FETCH_READS.has(method)) {
      this.checkPaused(tab, method, params, sessionId);
    } else if (bodyMethod(method)) {
      const key = textOf(requestKey(params));
      if (tab.sealedRequests.has(key)) refusal();
      const known = tab.requests.get(key);
      if (known === true) refusal();
      if (known !== false) throw new Error(UNSEEN);
    }
    if (!(sealedRoot(tab) && sealedSetup(method))) await this.checkContent(tabId, method, params);
    if (ERROR_PAGE_READS.has(method)) await this.checkErrorPage(tabId);
    if (
      (method === 'IO.read' || method === 'IO.close') &&
      !this.state.streams.has(textOf(params.handle))
    ) {
      throw new Error(UNSEEN);
    }
  }

  checkPaused(tab, method, params, sessionId) {
    const entry = tab.paused.get(textOf(params.requestId));
    if (!entry || entry.owner !== sessionId || entry.claimed) throw new Error(UNSEEN);
    if (FETCH_ANSWERS.has(method) && headersProtected(params, requestUrl(entry.params))) refusal();
    if (FETCH_READS.has(method)) {
      if (entry.named) refusal();
      if (entry.read !== undefined && entry.read !== method) throw new Error(BODY_READ);
      entry.read = method;
    }
    if (FETCH_ANSWERS.has(method)) entry.claimed = true;
  }

  async checkContent(tabId, method, params = {}) {
    if (
      method === 'Page.getFrameTree' &&
      (await this.confirmedError(tabId, await readTab(this.api, tabId)))
    )
      return;
    if (method === 'IO.read' && this.state.streams.get(textOf(params.handle))?.page === false)
      return;
    const reads = errorPageRead(method);
    const frameId = typeof params.frameId === 'string' ? params.frameId : undefined;
    if (!reads && frameId === undefined) return;
    const tree =
      reads && !method.startsWith('Runtime.')
        ? await this.witnessed(tabId, frameId, !method.startsWith('Debugger.'))
        : await this.contentTree(tabId);
    if (frameId !== undefined) {
      const frame = frameIn(tree.frameTree, frameId);
      const tab = this.tabState(tabId);
      if (tab?.residual.has(frameId)) await this.resolveTree(tabId, tree.frameTree);
      if (
        !frame ||
        (await this.observedFrameProtected(tabId, frame)) ||
        this.frameProtected(tab, frameId)
      )
        refusal();
    }
    if (reads && tree.sealed) refusal();
    return tree.frameTree;
  }

  async witnessed(tabId, frameId, empty) {
    const tab = this.tabState(tabId);
    const epoch = tab?.epoch;
    const frames = await this.contentFrames(tabId, empty);
    if (frames.length === 0) return this.blobTree(tabId);
    const key = framesKey(frames);
    const cached = tab?.content;
    if (
      key !== undefined &&
      cached?.key === key &&
      cached.epoch === tab.epoch &&
      (frameId === undefined || frameIn(cached.frameTree, frameId))
    )
      return cached;
    const tree = await this.contentTree(tabId);
    if (tab && key !== undefined) {
      const confirmed = framesKey(await this.contentFrames(tabId));
      if (confirmed === key && epoch === tab.epoch) tab.content = { ...tree, key, epoch };
    }
    return tree;
  }

  async contentFrames(tabId, empty = false) {
    const frames = await bounded(
      Promise.resolve().then(() => this.api.webNavigation?.getAllFrames?.({ tabId })),
      2000,
      'content frames'
    ).catch(() => unsettled());
    if (!Array.isArray(frames) || (!empty && frames.length === 0)) unsettled();
    if (
      frames.some(
        (frame) =>
          frame?.errorOccurred === true &&
          (guard.url(textOf(frame.url)) || this.failedUrlProtected(frame.url))
      )
    )
      refusal();
    return frames;
  }

  blobFrameProtected(tree, tab) {
    return blobTreeProtected(tree, (frame) => tab && this.frameProtected(tab, frame.id));
  }

  async blobTree(tabId) {
    const raw = await readTab(this.api, tabId);
    const url = textOf(raw.url);
    const origin = blobOrigin(url, anyProtected);
    if (!origin || (raw.pendingUrl && raw.pendingUrl !== url)) unsettled();
    const tree = await this.contentTree(tabId);
    const root = frameIn(tree.frameTree);
    if (root?.url !== url || root.securityOrigin !== origin) unsettled();
    await this.resolveTree(tabId, tree.frameTree);
    if (this.blobFrameProtected(tree.frameTree, this.tabState(tabId))) refusal();
    return tree;
  }

  async contentTree(tabId, read = this.send(tabId, 'Page.getFrameTree', {})) {
    const tree = await bounded(read, 2000, 'content frame').catch(() => unsettled());
    const root = frameIn(tree?.frameTree);
    if (
      !root ||
      typeof root.id !== 'string' ||
      !root.id ||
      typeof root.url !== 'string' ||
      !root.url ||
      typeof root.securityOrigin !== 'string'
    )
      unsettled();
    return {
      frameTree: tree.frameTree,
      sealed: frameContentProtected(root) || treeNamesProtected(tree.frameTree, true),
    };
  }

  async checkErrorPage(tabId) {
    const tree = await this.send(tabId, 'Page.getFrameTree', {});
    if (treeNamesProtected(tree?.frameTree)) refusal();
  }

  async protectedHistory(tabId, onRefused) {
    const history = await this.send(tabId, 'Page.getNavigationHistory', {}).catch(() =>
      unsettled()
    );
    const entry = history?.entries?.[history.currentIndex];
    if (!entry || typeof entry.url !== 'string' || !entry.url) unsettled();
    if (urlProtected(guard, entry.url)) {
      const tab = this.tabState(tabId);
      if (tab) {
        tab.setupProbe = Symbol();
        tab.setupLock = true;
        tab.holdRevision++;
      }
      onRefused?.(entry.url);
      refusal();
    }
  }

  async confirmedError(tabId, tab, forTarget = false) {
    const url = textOf(tab.url);
    if (!this.failedAt(tabId, url) && !blocked(url)) return false;
    const tree = await frameTree((method, params) => this.send(tabId, method, params));
    const frame = tree?.frameTree?.frame;
    return forTarget ? verifiedErrorRoot(tab, frame) : verifiedErrorDocument(tab, frame);
  }

  async retryTab(tabId, tab, error) {
    const deadline = Date.now() + 250;
    const check = () => {
      if (!this.retryReady(tabId, tab) || Date.now() >= deadline) throw error;
    };
    const work = async () => {
      for (;;) {
        check();
        await new Promise((resolve) => setTimeout(resolve, Math.min(10, deadline - Date.now())));
        check();
        const raw = await readTab(this.api, tabId);
        check();
        let historyUrl;
        try {
          const seen = await demandTab(raw);
          await this.protectedHistory(tabId, (url) => {
            historyUrl = url;
          });
          check();
          return { raw, seen };
        } catch (next) {
          if (next?.message !== protectedRules.refusal) throw error;
          if (!this.commitMismatch(tab, raw, historyUrl)) throw error;
        }
      }
    };
    return bounded(work(), 250, 'live tab').catch(() => {
      throw error;
    });
  }

  retryReady(tabId, tab) {
    return Boolean(
      tab &&
        !this.closed &&
        this.tabState(tabId) === tab &&
        !this.state.failed.has(tabId) &&
        tab.pageUrl !== ERROR_PAGE &&
        tab.pendingFrames.size === 0 &&
        tab.startedFrames.size === 0
    );
  }

  commitMismatch(tab, raw, historyUrl) {
    if (tab?.pageUrl === raw.url && blocked(raw.url)) return false;
    const pending = historyUrl || raw.pendingUrl;
    return Boolean(
      tab?.pageUrl && (tab.pageUrl !== raw.url || (pending && tab.pageUrl !== pending))
    );
  }

  async checkSetupLock(tabId, tab, method, params, raw, replying) {
    if (!tab?.setupLock || replying || !errorContentMethod(method, raw.url, params)) return;
    const revision = tab.originRevision;
    await this.refreshSetupLock(tabId, tab);
    await this.supersededSetupLock(tab, revision);
    if (tab.setupLock) refusal();
    if (tab.missedRealms && !tab.unlocking) await this.replayMissed(tabId, tab);
  }

  async admit(tabId, tab, method, params, sessionId) {
    let raw = await readTab(this.api, tabId);
    const pause = tab?.paused.get(textOf(params?.requestId));
    const replying =
      method === 'Fetch.continueRequest' &&
      plainContinue(params) &&
      pause?.method === 'Fetch.requestPaused' &&
      pause.owner === sessionId &&
      !pause.claimed &&
      this.state.sessions.get(sessionId)?.tabId === tabId;
    await this.checkSetupLock(tabId, tab, method, params, raw, replying);
    const confirmed = !replying && (await this.confirmedError(tabId, raw));
    if (
      !replying &&
      errorContentMethod(method, raw.url, params) &&
      (tab?.sealedFailedUrl ||
        (confirmed && frameContentProtected({ url: ERROR_PAGE, unreachableUrl: raw.url })))
    )
      refusal();
    const view = replying ? this.view(raw) : confirmed ? errorView(raw) : raw;
    if (this.held(tab, method, params, sessionId)) {
      try {
        return await demandTab(view);
      } catch (error) {
        if (error.message !== protectedRules.refusal) throw error;
        return demandTab({ ...view, pendingUrl: '' });
      }
    }
    let seen;
    let historyUrl;
    try {
      seen = await demandTab(view);
      if (raw.status === 'loading' && view === raw) {
        await this.protectedHistory(tabId, (url) => {
          historyUrl = url;
        });
      }
    } catch (error) {
      if (error?.message !== protectedRules.refusal) throw error;
      if (replying || view !== raw || !this.retryReady(tabId, tab)) throw error;
      if (!this.commitMismatch(tab, raw, historyUrl)) throw error;
      ({ raw, seen } = await this.retryTab(tabId, tab, error));
    }
    return seen;
  }

  async committed(tabId) {
    const raw = await readTab(this.api, tabId);
    if (await this.confirmedError(tabId, raw)) {
      await demandTab(errorView(raw));
      return;
    }
    await demandTab(raw);
    const url = textOf(raw.url);
    const wrapped = protectedRules.innerSchemes.some((scheme) => url.startsWith(`${scheme}:`));
    if (!wrapped && raw.pendingUrl && raw.pendingUrl !== url) return;
    await this.protectedHistory(tabId);
  }

  held(tab, method, params, sessionId) {
    if (!FETCH_ANSWERS.has(method) && !FETCH_READS.has(method)) return false;
    return tab?.paused.get(textOf(params?.requestId))?.owner === sessionId;
  }

  async answer(tabId, method, params) {
    try {
      return (await this.send(tabId, method, params)) ?? {};
    } catch (error) {
      if (/Invalid InterceptionId|not found|No such request/i.test(String(error?.message))) {
        throw new Error(UNSEEN);
      }
      throw error;
    }
  }

  sessionOf(sessionId) {
    const session = typeof sessionId === 'string' ? this.state.sessions.get(sessionId) : undefined;
    if (session) return session;
    if (this.state.cut.has(sessionId)) refusal();
    throw new Error(
      `No tab attached for sessionId: ${sessionId ?? '(none)'}. Attach to a target first.`
    );
  }

  async prove(tabId, tab, tree) {
    for (const context of tab.worlds.bindingContexts()) {
      const frame = frameIn(tree, context.auxData?.frameId);
      const current = tab.documents.current(tab.documents.contexts.get(context.id), tree);
      if (
        typeof context.uniqueId !== 'string' ||
        (tab.documents.proven.has(context.uniqueId) && current) ||
        !frame ||
        anyProtected(frame.url) ||
        anyProtected(frame.securityOrigin)
      )
        continue;
      if (!current && context.origin !== frame.securityOrigin && frame.url !== ERROR_PAGE) continue;
      let answer;
      try {
        answer = await bounded(
          this.send(tabId, 'Runtime.evaluate', {
            expression: '({})',
            uniqueContextId: context.uniqueId,
            objectGroup: 'slicc:document-binding',
          }),
          2000,
          'context probe'
        );
      } catch (error) {
        if (!current) continue;
        throw error;
      }
      if (!current) {
        const checked = await bounded(
          this.send(tabId, 'Page.getFrameTree', {}),
          2000,
          'context frame'
        );
        if (frameIn(checked?.frameTree, frame.id)?.loaderId !== frame.loaderId) continue;
        tab.documents.frame(frame);
        tab.documents.context(context);
      }
      const objectId = answer?.result?.objectId;
      if (!tab.documents.proof(context, objectId)) throw new Error(UNSEEN_CONTEXT);
      void this.send(tabId, 'Runtime.releaseObject', { objectId }).catch(() => undefined);
    }
  }

  async bind(tabId, tab, method, params) {
    if (method.startsWith('Input.') && (!tab.pageObserved || tab.pendingFrames.size > 0))
      unsettled();
    if (!sealedRead(method) && !method.startsWith('Runtime.')) return { params };
    const tree = await bounded(
      this.send(tabId, 'Page.getFrameTree', {}),
      2000,
      'binding frame'
    ).catch(() => unsettled());
    const root = frameIn(tree?.frameTree);
    if (anyProtected(root?.url) || anyProtected(root?.securityOrigin)) refusal();
    await this.prove(tabId, tab, tree?.frameTree);
    return tab.documents.bind(
      method,
      params ?? {},
      tab.worlds.bindingContexts(),
      tree?.frameTree,
      root?.id ?? tab.mainFrameId
    );
  }

  async returned(tabId, sessionId, method, params) {
    if (this.state.cut.has(sessionId)) refusal();
    await this.checkReturn(tabId, sessionId, method, params);
  }

  requireSession(sessionId, expected) {
    if (this.state.sessions.get(sessionId) !== expected) refusal();
  }

  async sealedTreeSnapshot(tabId, tab, sessionId, optional = false) {
    const revision = tab.originRevision;
    const session = this.state.sessions.get(sessionId);
    const current = () =>
      session &&
      session.tabId === tabId &&
      this.state.sessions.get(sessionId) === session &&
      this.tabState(tabId) === tab &&
      !this.closed;
    const tree = (await frameTree((m, p) => this.send(tabId, m, p)))?.frameTree;
    const root = tree?.frame;
    if (!current() || !root?.id || root.id !== tab.mainFrameId || !root.loaderId) refusal();
    const liveSeal = needsTreeProjection(root);
    if (!sealedRoot(tab) && !liveSeal && optional) {
      if (frameContentProtected(root)) refusal();
      return undefined;
    }
    const raw = await readTab(this.api, tabId);
    if (!current() || tab.originRevision !== revision) refusal();
    if (sealedRoot(tab) && root.loaderId !== tab.documents.frames.get(root.id)?.loaderId) refusal();
    if (tab.sealedFailedUrl || liveSeal) {
      const expected = tab.sealedFailedUrl ? { url: tab.sealedFailedUrl } : raw;
      if (!verifiedErrorDocument(expected, root)) refusal();
      await demandTab(verifiedErrorDocument(raw, root) ? errorView(raw) : raw);
    } else {
      if (tab.residual.get(root.id) !== root.loaderId || !needsOrigin(root)) refusal();
      await demandTab(raw);
    }
    await this.resolveTree(tabId, tree);
    if (!current() || tab.originRevision !== revision) refusal();
    return sealedTreePage(tree, tab);
  }

  async treeCommand(message, params, tabId, tab) {
    const { method, sessionId } = message;
    const session = this.sessionOf(sessionId);
    const before = await this.sealedTreeSnapshot(tabId, tab, sessionId, true);
    if (!before) return this.ordinaryTreeCommand(message, params, tabId, tab, session);
    const decision = guard.command({ page: before, method, params });
    if (decision.action !== 'allow' || decision.replyFilter !== 'frameTree') refusal();
    const observed = { revision: before.revision, mixed: guard.page(before).mixed };
    const result = await bounded(this.send(tabId, method, params), 5000, 'sealed tree').catch(() =>
      refusal()
    );
    const after = await this.sealedTreeSnapshot(tabId, tab, sessionId);
    if (this.state.sessions.get(sessionId) !== session) refusal();
    return projectSealedTree(method, params, after, result, observed);
  }

  async ordinaryTreeCommand(message, params, tabId, tab, session) {
    const { sessionId } = message;
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await this.ordinarySessionCommand(message, params, tabId, tab, session);
      const revision = this.frameTrees.get(result.frameTree);
      if (
        needsTreeProjection(result?.frameTree?.frame) ||
        (await this.sealedTreeSnapshot(tabId, tab, sessionId, true))
      )
        refusal();
      this.requireSession(sessionId, session);
      if (revision === tab.originRevision) return result;
    }
    unsettled();
  }

  async sessionCommand(message, params, claim) {
    const { method, sessionId } = message;
    const session = this.sessionOf(sessionId);
    const { tabId } = session;
    const tab = this.tabState(tabId);
    if (FETCH_ANSWERS.has(method) || FETCH_READS.has(method))
      params = this.unaddressed(tab, params, sessionId);
    if (lockSetup(method)) return this.subscribe(tabId, tab, method, params, sessionId, session);
    if (treeRead(method)) return this.treeCommand(message, params, tabId, tab);
    if (networkSetting(method, params))
      return this.settingCommand(message, params, tabId, tab, session, claim);
    return this.ordinarySessionCommand(message, params, tabId, tab, session, claim);
  }

  async localProtected(tabId) {
    const tree = await bounded(
      this.send(tabId, 'Page.getFrameTree', {}),
      2000,
      'local frames'
    ).catch(() => unsettled());
    if (!tree?.frameTree?.frame) unsettled();
    return childFramesProtected(tree.frameTree);
  }

  resetSettings(tabId, tab) {
    for (const method of tab.settings)
      void this.send(tabId, method, networkResets[method]).catch(() => undefined);
    tab.settings.clear();
  }

  async recheckSettings(tabId, tab, frame) {
    if (frame?.parentId) {
      if (frameProtected(frame)) this.resetSettings(tabId, tab);
      return;
    }
    if (await this.localProtected(tabId).catch(() => true)) this.resetSettings(tabId, tab);
  }

  async settingCommand(message, params, tabId, tab, session, claim) {
    if (await this.localProtected(tabId)) refusal();
    tab.settings.add(message.method);
    const result = await this.ordinarySessionCommand(message, params, tabId, tab, session, claim);
    if (!(await this.localProtected(tabId))) return result;
    this.resetSettings(tabId, tab);
    refusal();
  }

  async ordinarySessionCommand(message, params, tabId, tab, session, claim) {
    const { method, sessionId } = message;
    const seen = await this.admit(tabId, tab, method, params, sessionId);
    tab.pageUrl = seen.url;
    if (method.startsWith('Target.')) {
      throw new Error(`slicc: refused: ${method} is not supported on a page session`);
    }
    await this.check(method, params, tabId, sessionId);
    if (method === 'Fetch.enable') {
      session.patterns = Array.isArray(params.patterns) ? params.patterns : [{ urlPattern: '*' }];
      session.auth = params.handleAuthRequests === true;
      await this.applyFetch(tabId);
      return {};
    }
    if (method === 'Fetch.disable') {
      session.patterns = null;
      session.auth = false;
      await this.settlePaused(tabId, sessionId);
      await this.applyFetch(tabId);
      return {};
    }
    if (FETCH_ANSWERS.has(method)) {
      const requestId = textOf(params.requestId);
      const entry = tab.paused.get(requestId);
      if (method === 'Fetch.continueRequest' && plainContinue(params)) {
        await this.advance(tabId, requestId, entry);
        return {};
      }
      tab.paused.delete(requestId);
      if (method === 'Fetch.continueRequest' && params.url !== undefined) {
        return this.reroute(tabId, tab, requestId, params);
      }
      return this.answer(tabId, method, params);
    }
    const forwarded = outgoing(message, params);
    const about = method === 'Page.navigate' ? aboutUrl(params.url) : undefined;
    if (about) return this.openBlank(tabId, params, about);
    if (method === 'Page.bringToFront') await activate(this.api, tabId);
    const seal = sealedRead(method) ? await this.seal(tabId, tab, method, params) : undefined;
    const binding = await this.bind(tabId, tab, method, forwarded);
    await this.admit(tabId, tab, method, params, sessionId);
    this.inputGate(tab, method);
    this.requireSession(sessionId, session);
    const forward = () => this.leasedCommand(tabId, tab, method, binding.params, sessionId, claim);
    let result =
      (await (method === 'Console.enable'
        ? tab.logs.Console.switch(sessionId, true, forward)
        : forward())) ?? {};
    await this.returned(tabId, sessionId, method, params);
    if (seal) result = await this.unseal(tabId, tab, seal, method, result);
    tab.documents.learn(result, binding.document);
    if (method === 'Page.captureSnapshot') snapshotChecked(result);
    await this.learn(tabId, tab, method, result);
    if (cookieReader(method)) result = dropProtectedCookies(guard, result);
    if (typeof result.stream === 'string') this.openStream(result.stream, method);
    if (method === 'IO.resolveBlob' && typeof result.uuid === 'string') {
      this.openStream(`blob:${result.uuid}`, method);
    }
    const opened = this.readResult(tab, method, params, result);
    await this.checkReturn(tabId, sessionId, method, params);
    return sealedMetadata(method, opened, tab.sealedFailedUrl, tab.residual.has(tab.mainFrameId));
  }

  async supersededSetupLock(tab, revision) {
    const deadline = performance.now() + 250;
    let seen;
    while (tab.setupLock && tab.originRevision === revision && performance.now() < deadline) {
      const check = tab.setupCheck;
      if (!check || check === seen || check.probe !== tab.setupProbe) return;
      seen = check;
      await check.result.catch(() => undefined);
    }
  }

  refreshSetupLock(tabId, tab, current, subscription = false) {
    const revision = tab.originRevision;
    const probe = Symbol();
    tab.setupProbe = probe;
    const result = this.probeSetupLock(tabId, tab, current, subscription, revision, probe);
    tab.setupCheck = { probe, result };
    return result;
  }

  async probeSetupLock(tabId, tab, current, subscription, revision, probe) {
    const raw = await readTab(this.api, tabId);
    if (
      subscription &&
      !needsSetupHistory(raw, tab.pageUrl, tab.setupLock || sealsEvents(tab)) &&
      tab.originRevision === revision &&
      tab.setupProbe === probe
    )
      return true;
    const history = await bounded(
      this.send(tabId, 'Page.getNavigationHistory', {}),
      2000,
      'subscription history'
    ).catch(() => undefined);
    if (this.tabState(tabId) !== tab || this.closed) refusal();
    if (tab.originRevision !== revision || tab.setupProbe !== probe || (current && !current()))
      return false;
    tab.setupLock = setupLocked(raw, history);
    if (tab.setupLock) tab.holdRevision++;
    return !tab.setupLock;
  }

  subscriptionCheck(tabId, tab) {
    const active = tab.subscriptionCheck;
    if (active && active.revision === tab.originRevision && active.probe === tab.setupProbe)
      return active.result;
    const result = this.refreshSetupLock(tabId, tab, undefined, true).finally(() => {
      if (tab.subscriptionCheck?.result === result) tab.subscriptionCheck = undefined;
    });
    tab.subscriptionCheck = { revision: tab.originRevision, probe: tab.setupProbe, result };
    return result;
  }

  async subscribe(tabId, tab, method, params, sessionId, session) {
    if (!tab) refusal();
    this.checkParams(method, params, tab);
    const allowed = await this.subscriptionCheck(tabId, tab);
    if (allowed && tab.missedRealms) await this.replayMissed(tabId, tab);
    this.requireSession(sessionId, session);
    if (method === 'Target.setAutoAttach') return {};
    if (method === 'Runtime.enable' || method === 'Runtime.disable')
      return this.runtimeSwitch(tabId, tab, method, sessionId, allowed);
    if (['Log.enable', 'Log.disable', 'Console.disable'].includes(method)) {
      const [domain, action] = method.split('.');
      return (
        (await tab.logs[domain].switch(sessionId, action === 'enable', () =>
          this.send(tabId, method, params)
        )) ?? {}
      );
    }
    if (!this.pageSwitch(tab, method, params, sessionId)) await this.send(tabId, method, params);
    return {};
  }

  pageSwitch(tab, method, params, sessionId) {
    if (method === 'Page.enable' || method === 'Page.disable') {
      if (method === 'Page.enable') tab.page.add(sessionId);
      else this.subscriptionLost(sessionId, tab.page.delete(sessionId));
      return true;
    }
    if (method !== 'Page.setLifecycleEventsEnabled') return false;
    if (params.enabled === true) tab.lifecycle.add(sessionId);
    else this.subscriptionLost(sessionId, tab.lifecycle.delete(sessionId));
    return true;
  }

  inputGate(tab, method) {
    if (method.startsWith('Input.') && (!tab.pageObserved || tab.pendingFrames.size > 0))
      unsettled();
  }

  async checkReturn(tabId, sessionId, method, params) {
    if (this.state.cut.has(sessionId)) refusal();
    const tab = this.tabState(tabId);
    if (
      sealedRoot(tab) &&
      errorContentMethod(method, undefined, params) &&
      !FETCH_ANSWERS.has(method)
    )
      refusal();
    await this.checkContent(tabId, method, params);
    if (contentResult(method) && !FETCH_ANSWERS.has(method)) await this.committed(tabId);
  }

  readResult(tab, method, params, result) {
    if (method === 'IO.close') this.state.streams.delete(textOf(params.handle));
    if (method === 'IO.read') return streamRead(this.state.streams.get(params.handle), result);
    if (method === 'Network.streamResourceContent') {
      return tab.networkStreams.buffer(textOf(params.requestId), result);
    }
    return result;
  }

  openStream(handle, method) {
    const stream = new UrlStream(anyProtected);
    stream.page = !bodyMethod(method);
    this.state.streams.set(handle, stream);
  }

  async learn(tabId, tab, method, result) {
    tab.worlds.learn(result);
    if (method === 'Page.createIsolatedWorld') tab.worlds.seen(result.executionContextId);
    this.debuggerGate.revoke(tabId);
    if (method === 'Page.getNavigationHistory') redactHistory(result, anyProtected);
    if (method === 'Page.getFrameTree' || method === 'Page.getResourceTree') {
      if (
        method === 'Page.getFrameTree' &&
        this.frameTrees.get(result.frameTree) !== undefined &&
        this.frameTrees.get(result.frameTree) !== tab.originRevision
      ) {
        result.frameTree = (await this.send(tabId, method, {})).frameTree;
      }
      await this.resolveTree(tabId, result.frameTree);
      this.rememberParents(tab, result.frameTree);
      this.pruneFrames(tab, result.frameTree);
    }
  }

  async replayReplacements(tabId, tab) {
    for (const realm of tab.worlds.ids.values()) {
      if (realm.replacing && !realm.announcing)
        await this.publishEvent(
          tabId,
          tab,
          'Runtime.executionContextCreated',
          { context: realm.context },
          false
        );
    }
  }

  async runtimeSwitch(tabId, tab, method, sessionId, allowed = true) {
    if (method === 'Runtime.disable') {
      this.subscriptionLost(sessionId, tab.runtime.delete(sessionId));
      return {};
    }
    if (tab.runtime.has(sessionId)) return {};
    tab.runtime.set(sessionId, new WeakSet());
    if (!allowed) return {};
    this.settleRealms(tab);
    for (const context of tab.worlds.visible()) {
      this.post({ method: 'Runtime.executionContextCreated', params: { context }, sessionId });
    }
    await this.replayReplacements(tabId, tab);
    if (tab.missedRealms) await this.replayMissed(tabId, tab);
    return {};
  }

  async dispatch(message, holder) {
    const params = bag(message.params);
    const outright = refusedOutright(message.method, params, message.sessionId);
    if (outright) throw new Error(outright);
    switch (message.method) {
      case 'Target.getTargets':
        return this.targets();
      case 'Target.getTargetInfo':
        return this.targetInfo(params);
      case 'Target.setDiscoverTargets':
        return this.discover(params);
      case 'Target.createTarget':
        return this.create(params);
      case 'Target.closeTarget':
        return this.closeTarget(params);
      case 'Target.activateTarget':
        await activate(this.api, await this.guarded(params));
        return {};
      case 'Target.attachToTarget':
        return this.attach(params);
      case 'Target.detachFromTarget':
        return this.detach(params);
      case 'Browser.getVersion':
        return version();
      default:
        if (debuggerDomain(message.method)) {
          const { tabId } = this.sessionOf(message.sessionId);
          this.checkParams(message.method, params, this.tabState(tabId));
          return this.debuggerGate.command(tabId, message.sessionId, message.method, params);
        }
        this.castReply(message, params);
        this.withheldHandle(message, params);
        if (holder) holder.claim = this.claimLease(message, params);
        return this.sessionCommand(
          message,
          message.method === 'Runtime.addBinding' ? scopedBinding(params) : params,
          holder?.claim
        );
    }
  }

  leaves(tab, next) {
    if (!next) return false;
    return blocked(next);
  }

  failedUrlProtected(url) {
    return errorUrlProtected(guard, url);
  }

  protectedOrigin(origin) {
    return frameProtected({}, origin);
  }

  contextProtected(_ctx, origin) {
    return this.protectedOrigin(origin);
  }

  isMain(tab, frameId) {
    return !tab.mainFrameId || !frameId || frameId === tab.mainFrameId;
  }

  named(tabId, method, params) {
    if (method !== 'CSS.styleSheetAdded') return this.mentions(params);
    const header = params?.header;
    const own = labelled(header);
    const judged = own ? { ...params, header: { ...header, sourceURL: '' } } : params;
    return (
      this.mentions(judged, 0, sheetUrlWithheld) ||
      (own && header.isInline === false && this.sheetTabs.has(tabId))
    );
  }

  sheetLoad(tabId) {
    const load = this.sheetLoads.get(tabId) ?? { urls: new Map(), vault: false };
    remember(this.sheetLoads, tabId, load);
    return load;
  }

  noteSheet(tabId, url, kind) {
    const { urls } = this.sheetLoad(tabId);
    const key = unfragmented(url);
    if (urls.get(key) !== 'target') remember(urls, key, kind);
  }

  onSheetRedirect(details) {
    const { tabId, requestId, redirectUrl } = details ?? {};
    if (typeof tabId !== 'number' || tabId < 0 || typeof redirectUrl !== 'string') return;
    remember(this.sheetHops, requestId);
    this.noteSheet(tabId, redirectUrl, 'target');
  }

  sheetHeader(tabId, tab, header) {
    if (header === null || typeof header !== 'object') return header;
    const own = header.hasSourceURL === true;
    const url = textOf(header.sourceURL);
    const map = textOf(header.sourceMapURL);
    const linked = header.isInline === false && !CLIENT_SHEETS.has(header.origin);
    const load = this.sheetLoads.get(tabId);
    const cut =
      !own &&
      linked &&
      /^https?:/i.test(url) &&
      !readProtected(url) &&
      load?.urls.get(unfragmented(url)) === 'target';
    const vault = own ? linked && load?.vault === true : readProtected(url);
    if (!cut && !vault && !readProtected(map)) return header;
    remember(tab.sheetMasks, header.styleSheetId);
    const out = { ...header };
    if (cut) {
      out.sourceURL = URL.canParse(url) ? new URL(url).origin : '';
      remember(tab.sheetNames, url, out.sourceURL);
    }
    if (map !== '') out.sourceMapURL = '';
    return out;
  }

  sheetEvent(tabId, tab, message) {
    const params = message.params;
    if (message.method !== 'CSS.styleSheetAdded')
      return tab.sheetNames.size
        ? { ...message, params: sheetNamed(tab.sheetNames, params) }
        : message;
    const header = this.sheetHeader(tabId, tab, params?.header);
    return header === params?.header ? message : { ...message, params: { ...params, header } };
  }

  sheetResult(message, value) {
    const tab =
      message.method?.startsWith('CSS.') &&
      this.tabState(this.state.sessions.get(message.sessionId)?.tabId);
    if (!tab) return value;
    const out = tab.sheetNames.size ? sheetNamed(tab.sheetNames, value) : value;
    const masked =
      message.method === 'CSS.setStyleSheetText' &&
      tab.sheetMasks.has(message.params?.styleSheetId) &&
      textOf(out?.sourceMapURL) !== '';
    return masked ? { ...out, sourceMapURL: '' } : out;
  }

  onSheetResponse(details) {
    const { tabId, initiator, url, requestId } = details ?? {};
    if (typeof tabId !== 'number' || tabId < 0) return;
    if (URL.canParse(initiator) && anyProtected(initiator)) return;
    if (typeof url === 'string') {
      this.noteSheet(tabId, url, this.sheetHops.has(requestId) ? 'target' : 'direct');
      if (readProtected(url)) this.sheetLoad(tabId).vault = true;
    }
    if (URL.canParse(url) && !sheetUrlWithheld(url)) return;
    this.sheetTabs.delete(tabId);
    this.sheetTabs.add(tabId);
    if (this.sheetTabs.size > 5000) this.sheetTabs.delete(this.sheetTabs.values().next().value);
  }

  mentions(value, depth = 0, named = readProtected) {
    if (depth > 12) return false;
    if (typeof value === 'string') return value.includes('://') && named(value);
    if (Array.isArray(value)) return value.some((item) => this.mentions(item, depth + 1, named));
    if (value !== null && typeof value === 'object') {
      return Object.values(value).some((item) => this.mentions(item, depth + 1, named));
    }
    return false;
  }

  unplacedOwner(tab, frameId) {
    return !tab.frames.has(frameId) && [...tab.frames.values()].some(Boolean);
  }

  noteOwner(tab, id, protectedOwner) {
    tab.requestOwners.set(id, tab.requestOwners.get(id) === true || Boolean(protectedOwner));
    if (tab.requestOwners.size > 5000)
      tab.requestOwners.delete(tab.requestOwners.keys().next().value);
  }

  classify(tab, params) {
    const id = params?.requestId;
    if (typeof id !== 'string') return undefined;
    const url = requestUrl(params);
    if (!url && params.documentURL === undefined && params.frameId === undefined) {
      return tab.requests.get(id);
    }
    const started =
      urlProtected(guard, textOf(params.documentURL)) ||
      urlProtected(guard, textOf(params.initiator?.url)) ||
      this.frameProtected(tab, params.frameId) ||
      (this.unplacedOwner(tab, params.frameId) &&
        inheritedDocument({ url: params.documentURL }) &&
        !tab.requestOwners.has(id));
    if (url || started) this.noteOwner(tab, id, started);
    const isProtected = started || urlProtected(guard, url);
    const value = tab.requests.get(id) === true || isProtected;
    if (url || started) tab.requests.set(id, value);
    return tab.requests.get(id);
  }

  broadcast(tabId, method, params, arrival) {
    const tab = this.tabState(tabId);
    const runtime = method.startsWith('Runtime.');
    if (method === 'Page.screencastFrame' && tab && this.castWithheld(tabId, tab, params)) return;
    tab?.worlds.learn(params);
    if (method.startsWith('DOM.') || runtime) tab?.documents.event(params, tab.mainFrameId);
    for (const sessionId of this.sessionsOf(tabId)) {
      if (runtime && !tab?.runtime.has(sessionId)) continue;
      if (method.startsWith('Page.') && !tab?.page.has(sessionId)) continue;
      if (method === 'Page.lifecycleEvent' && !tab?.lifecycle.has(sessionId)) continue;
      this.post({ method, params, sessionId }, method, undefined, arrival);
    }
  }

  hop(tabId, tab, method, p, arrival) {
    if (method !== 'Network.requestWillBeSent' || typeof p.requestId !== 'string') return false;
    const from = textOf(p.redirectResponse?.url);
    if (!from || urlProtected(guard, from) || !urlProtected(guard, textOf(p.request?.url))) {
      return false;
    }
    tab.requests.set(p.requestId, true);
    tab.held.delete(p.requestId);
    if (this.frameProtected(tab, p.frameId) || tab.worlds.hides(p)) return true;
    if (this.unplacedOwner(tab, p.frameId) && inheritedDocument({ url: p.documentURL }))
      return true;
    if (tab.hops.get(p.requestId) !== 'done') tab.hops.set(p.requestId, hopOf(p.redirectResponse));
    if (tab.hops.size > 500) tab.hops.delete(tab.hops.keys().next().value);
    const out = stripProtectedCookies(guard, p);
    const redirect = withoutSetCookie(out.redirectResponse);
    this.broadcast(
      tabId,
      method,
      {
        ...out,
        request: { ...out.request, headers: withoutCookieHeaders(out.request?.headers) },
        redirectResponse: {
          ...redirect,
          requestHeaders: withoutCookieHeaders(redirect.requestHeaders),
        },
      },
      arrival
    );
    return true;
  }

  redirectExtra(tabId, tab, method, params, known, arrival) {
    if (method !== 'Network.responseReceivedExtraInfo') return false;
    if (!REDIRECTS.has(params.statusCode) || typeof params.requestId !== 'string') return false;
    const id = params.requestId;
    const awaited = hopMatches(tab.hops.get(id), params);
    const named = responseNamesProtected(method, params, anyProtected);
    if (known !== false ? !awaited : !named) return false;
    tab.hops.set(id, 'done');
    tab.requests.set(id, true);
    this.broadcast(tabId, method, withoutSetCookie(stripProtectedCookies(guard, params)), arrival);
    return true;
  }

  heldDocumentRequest(tab, requestId) {
    if (typeof requestId !== 'string' || !tab.heldDocuments) return false;
    for (const held of tab.heldDocuments.values()) {
      if (held.requestId === requestId) return true;
    }
    return false;
  }

  dropHeldDocument(tab, frameId, held) {
    tab.heldDocuments?.delete(frameId);
    if (typeof held?.requestId === 'string') {
      tab.requests.set(held.requestId, true);
      tab.held.delete(held.requestId);
    }
  }

  dropAllHeldDocuments(tab) {
    if (!tab.heldDocuments) return;
    for (const [frameId, held] of [...tab.heldDocuments.entries()]) {
      this.dropHeldDocument(tab, frameId, held);
    }
  }

  eventFrame(params) {
    if (typeof params?.frameId === 'string') return params.frameId;
    if (typeof params?.frame?.id === 'string') return params.frame.id;
    if (typeof params?.context?.auxData?.frameId === 'string')
      return params.context.auxData.frameId;
    return '';
  }

  rememberParent(tab, frameId, parentId) {
    if (!frameId) return;
    tab.frameParents ??= new Map();
    tab.swappedParents?.delete(frameId);
    if (parentId) tab.frameParents.set(frameId, parentId);
    else tab.frameParents.delete(frameId);
  }

  rememberParents(tab, tree, parentId = '') {
    const frame = tree?.frame;
    const id = typeof frame?.id === 'string' ? frame.id : '';
    if (id && parentId) this.rememberParent(tab, id, parentId);
    for (const child of tree?.childFrames ?? []) this.rememberParents(tab, child, id || parentId);
  }

  holdChildDocument(tab, method, params, arrival) {
    if (method !== 'Network.responseReceived' || params?.type !== 'Document') return false;
    const frameId = textOf(params.frameId);
    if (!frameId || this.isMain(tab, frameId) || !tab.pendingFrames.has(frameId)) return false;
    tab.heldDocuments ??= new Map();
    const previous = tab.heldDocuments.get(frameId);
    if (previous) this.dropHeldDocument(tab, frameId, previous);
    if (tab.heldDocuments.size >= HELD_DOCUMENT_CAP) {
      const oldest = [...tab.heldDocuments.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.dropHeldDocument(tab, oldest[0], oldest[1]);
    }
    if (tab.heldDocuments.size >= HELD_DOCUMENT_CAP) return false;
    tab.heldDocuments.set(frameId, {
      params,
      at: Date.now(),
      requestId: typeof params.requestId === 'string' ? params.requestId : undefined,
      loaderId: textOf(params.loaderId),
      arrival: this.later(arrival),
    });
    return true;
  }

  releaseHeldDocument(tabId, tab, frame, refused) {
    if (!frame.parentId) {
      this.dropAllHeldDocuments(tab);
      return;
    }
    const frameId = textOf(frame.id);
    const held = tab.heldDocuments?.get(frameId);
    if (!held) return;
    const expired = Date.now() - held.at > HELD_DOCUMENT_MS;
    const loaderOk = held.loaderId !== '' && held.loaderId === textOf(frame.loaderId);
    const bad = refused || expired || !loaderOk || this.frameHidden(tab, frame);
    if (bad) {
      this.dropHeldDocument(tab, frameId, held);
      return;
    }
    tab.heldDocuments.delete(frameId);
    if (tab.worlds.hides(held.params) || this.frameProtected(tab, held.params.frameId)) {
      this.dropHeldDocument(tab, frameId, held);
      return;
    }
    this.deliver(tabId, tab, 'Network.responseReceived', held.params, held.arrival);
  }

  unownedPayload(tab, method, id) {
    return (
      (method === 'Network.webSocketFrameReceived' ||
        method === 'Network.webSocketFrameSent' ||
        method === 'Network.dataReceived') &&
      (tab.requestOwners.get(id) !== false || tab.requests.get(id) !== false)
    );
  }

  publicFrameEvent(tab, method, out) {
    if (method === 'Page.frameNavigated' && this.frameProtected(tab, out.frame?.parentId)) {
      const frame = { ...out.frame };
      delete frame.parentId;
      out = { ...out, frame };
    }
    if (method === 'Page.frameAttached' && this.frameProtected(tab, out.parentFrameId)) {
      out = { ...out };
      delete out.parentFrameId;
    }
    return out;
  }

  deliver(tabId, tab, method, params, arrival) {
    const id = typeof params?.requestId === 'string' ? params.requestId : undefined;
    const known = this.classify(tab, params);
    if (this.redirectExtra(tabId, tab, method, params, known, arrival)) return;
    if (known === true) {
      tab.held.delete(id);
      return;
    }
    let out = params;
    if (method.startsWith('Network.')) out = stripProtectedCookies(guard, out);
    if (this.named(tabId, method, out) || responseNamesProtected(method, out, anyProtected)) {
      if (id !== undefined) {
        tab.requests.set(id, true);
        tab.held.delete(id);
      }
      return;
    }
    if (id !== undefined && method.endsWith('ExtraInfo') && !tab.settled.has(id)) {
      const held = tab.held.get(id) ?? [];
      held.push([method, out, this.later(arrival)]);
      tab.held.set(id, held);
      if (tab.held.size > 500) tab.held.delete(tab.held.keys().next().value);
      return;
    }
    out = this.publicFrameEvent(tab, method, out);
    this.broadcast(tabId, method, out, arrival);
    if (id !== undefined && SETTLES.has(method)) {
      if (
        method !== 'Network.responseReceived' &&
        this.heldDocumentRequest(tab, id) &&
        !tab.settled.has(id)
      ) {
        return;
      }
      const held = tab.held.get(id) ?? [];
      tab.held.delete(id);
      if (known !== false) return;
      tab.settled.add(id);
      if (tab.settled.size > 5000) tab.settled.delete(tab.settled.values().next().value);
      for (const [m, p, a] of held) this.broadcast(tabId, m, p, a);
    }
  }

  async protectedDocument(tabId, tab, requestId, frameId, url) {
    if (this.isMain(tab, frameId)) this.state.failed.set(tabId, unfragmented(url));
    await this.send(tabId, 'Fetch.failRequest', {
      requestId,
      errorReason: 'BlockedByClient',
    }).catch(() => undefined);
  }

  forgetChild(tab, child, targetId) {
    const info = tab.debuggerChildInfo.get(child);
    for (const target of [info?.target, targetId]) {
      tab.swappedParents.delete(target);
      tab.logs.unplacedSwaps.delete(target);
    }
    if (info?.type === 'iframe') tab.logs.frames++;
    tab.debuggerChildren.delete(child);
    tab.debuggerChildInfo.delete(child);
  }

  watchChild(tabId, method, p) {
    const tab = this.tabState(tabId);
    const child =
      textOf(p.sessionId) ||
      [...(tab?.debuggerChildInfo ?? [])].find(
        ([, entry]) => entry.target === p.targetInfo?.targetId
      )?.[0] ||
      textOf(p.targetInfo?.targetId);
    if (method === 'Target.detachedFromTarget') return this.forgetChild(tab, child, p.targetId);
    const info = p.targetInfo ?? {};
    const judged = targetClass(info);
    if (method === 'Target.attachedToTarget' || method === 'Target.targetInfoChanged') {
      retainTargetFrame(tab, info.targetId, info.type, judged, () => this.frameChanged(tabId, tab));
      if (info.type === 'iframe') tab.logs.frames++;
      tab?.debuggerChildren.add(child);
      tab?.debuggerChildInfo.set(child, {
        target: info.targetId,
        type: info.type,
        url: info.url,
        contextOrigin: info.contextOrigin,
        logFrame: info.type === 'iframe' && !!info.url && !judged.protected && !judged.sealed,
        logRevision: tab.debuggerRevision,
        ordinaryWorker: ordinaryWorker(info, judged) && Symbol(),
        workerRoot: tab.workerRoot,
        generation: tab.documents.frames.get(tab.mainFrameId)?.loaderId,
        revision: inheritedDocument(info) || erroredFrame(info) ? -1 : tab.debuggerRevision,
      });
      if (tab?.debuggerChildInfo.get(child)?.revision === -1) this.scheduleChildReobserve(tabId);
      this.debuggerGate.revoke(tabId);
    }
    const hidden = judged.protected;
    if (method === 'Target.attachedToTarget') {
      if (hidden) {
        void this.api.debugger
          .sendCommand({ tabId }, 'Target.detachFromTarget', { sessionId: textOf(p.sessionId) })
          .catch(() => undefined);
        return;
      }
      const sessionId = textOf(p.sessionId);
      if (!sessionId) return;
      void this.api.debugger
        .sendCommand({ tabId, sessionId }, 'Runtime.runIfWaitingForDebugger', {})
        .catch(() => undefined);
      return;
    }
    if (method === 'Target.targetInfoChanged' && hidden) {
      void this.api.debugger
        .sendCommand({ tabId }, 'Target.detachFromTarget', {
          targetId: textOf(p.targetInfo?.targetId),
        })
        .catch(() => undefined);
    }
  }

  headsToProtected(method, p) {
    if (method === 'Network.requestWillBeSent') {
      return p.type === 'Document' && urlProtected(guard, textOf(p.request?.url));
    }
    if (
      method === 'Page.frameRequestedNavigation' ||
      method === 'Page.frameStartedNavigating' ||
      method === 'Page.frameScheduledNavigation'
    ) {
      return urlProtected(guard, textOf(p.url));
    }
    return false;
  }

  watchFrame(tabId, tab, frame) {
    if (!frame.parentId && frame.loaderId !== tab.documents.frames.get(tab.mainFrameId)?.loaderId) {
      tab.placementPending.clear();
      tab.logs.unplacedSwaps.clear();
    }
    tab.logs.unplacedSwaps.delete(frame.id);
    this.debuggerGate.rememberFrame(tab, frame);
    tab.documents.frame(frame);
    tab.pendingFrames.delete(textOf(frame.id));
    tab.pendingFrames.delete('');
    tab.startedFrames.delete(textOf(frame.id));
    tab.startedFrames.delete('');
    tab.ordinaryStarts.delete(frame.id);
    if (!frame.parentId) {
      tab.pendingFrames.clear();
      tab.startedFrames.clear();
      tab.ordinaryStarts.clear();
    }
    const frameId = textOf(frame.id);
    if (frameId) {
      tab.frameParents ??= new Map();
      tab.swappedParents?.delete(frameId);
      const parentId = textOf(frame.parentId);
      if (parentId) tab.frameParents.set(frameId, parentId);
      else tab.frameParents.delete(frameId);
    }
    const url = textOf(frame.url);
    const isProtected = frameContentProtected(frame) || tab.residual.has(frame.id);
    if (!isProtected && frame.loaderId) tab.logs.protectedTargets.delete(frame.id);
    if (isProtected && tab.logs.protectedTargets.has(frame.id))
      tab.logs.protectedTargets.set(frame.id, true);
    if (!frame.parentId) {
      tab.sealedChildren.clear();
      tab.sealedFailedUrl = sealedFailedUrl(frame);
    } else if (sealedFailedUrl(frame)) tab.sealedChildren.add(frame.id);
    else tab.sealedChildren.delete(frame.id);
    if (sealsEvents(tab)) tab.holdRevision++;
    if (!frame.parentId && url.startsWith('chrome-error:')) {
      tab.mainFrameId = textOf(frame.id);
      tab.attachRoot = {
        frameId: textOf(frame.id),
        loaderId: textOf(frame.loaderId),
        unreachableUrl: textOf(frame.unreachableUrl),
      };
      return isProtected;
    }
    if (!frame.parentId) {
      this.state.failed.delete(tabId);
      tab.mainFrameId = textOf(frame.id);
      tab.attachRoot = {
        frameId: textOf(frame.id),
        loaderId: textOf(frame.loaderId),
        unreachableUrl: '',
      };
      if ((!tab.residual.has(frame.id) && isProtected) || this.leaves(tab, url)) {
        this.release(tabId);
        return true;
      }
      tab.pageUrl = url;
    }
    if (typeof frame.id === 'string')
      tab.frames.set(frame.id, isProtected || tab.logs.protectedTargets.has(frame.id));
    this.settleRealms(tab);
    return isProtected;
  }

  watchContext(tabId, tab, ctx) {
    if (holdsContentEvents(tab)) tab.missedRealms = true;
    tab.documents.context(ctx);
    const frameId = textOf(ctx.auxData?.frameId);
    const isProtected = this.contextProtected(ctx, textOf(ctx.origin));
    if (isProtected && ctx.auxData?.isDefault && frameId) {
      this.frameChanged(tabId, tab);
      tab.residual.delete(frameId);
    }
    if (isProtected && ctx.auxData?.isDefault && frameId && frameId === tab.mainFrameId) {
      this.release(tabId);
      return true;
    }
    let kind = tab.worlds.hideable(ctx, tab.mainFrameId, (origin) =>
      this.contextProtected(ctx, origin)
    );
    if (ctx.auxData?.isDefault === true && frameId && (isProtected || !tab.frames.has(frameId)))
      tab.frames.set(frameId, isProtected);
    if (
      this.frameProtected(tab, frameId) &&
      !(ctx.auxData?.isDefault === true && tab.residual.has(frameId) && ctx.origin && !isProtected)
    )
      kind ??= tab.residual.has(frameId) ? 'pending' : 'foreign';
    if (tab.worlds.add(ctx, kind)) this.quietProfilers(tabId);
    const world = tab.worlds.ids.get(ctx.id);
    if (world && !world.replacing) world.document = tab.documents.frames.get(frameId);
    return kind !== undefined || isProtected;
  }

  pruneFrames(tab, tree, revision = this.frameTrees.get(tree)) {
    if (revision !== undefined && revision !== tab.originRevision) return;
    if (!Array.isArray(tree?.childFrames)) return;
    tree.childFrames = tree.childFrames.flatMap((node) => {
      const frame = node?.frame ?? {};
      this.debuggerGate.rememberFrame(tab, frame);
      const hidden = this.frameHidden(tab, frame);
      if (hidden && typeof frame.id === 'string') tab.frames.set(frame.id, true);
      this.pruneFrames(tab, node, revision);
      if (!hidden) {
        if (this.frameProtected(tab, frame.parentId)) {
          const visible = { ...frame };
          delete visible.parentId;
          return [{ ...node, frame: visible }];
        }
        return [node];
      }
      if (!node?.childFrames?.length) return [];
      return [
        {
          frame: {
            url: redactedUrl(
              [frame.securityOrigin, frame.url, frame.unreachableUrl].find(anyProtected)
            ),
          },
          childFrames: node.childFrames,
        },
      ];
    });
  }

  quietProfilers(tabId) {
    for (const method of ['Debugger.disable', 'Profiler.disable', 'HeapProfiler.disable']) {
      void this.send(tabId, method, {}).catch(() => undefined);
    }
  }

  navigation(tabId, tab, method, p) {
    const id = textOf(p.frameId);
    if (['Page.frameStartedLoading', 'Page.frameStartedNavigating'].includes(method)) {
      if (method === 'Page.frameStartedNavigating') {
        const url = textOf(p.url);
        if (URL.canParse(url) && !guard.inheriting(url) && !anyProtected(url))
          tab.ordinaryStarts.add(id);
        else tab.ordinaryStarts.delete(id);
      }
      tab.startedFrames.add(id);
      tab.pendingFrames.add(id);
    }
    if (['Page.frameRequestedNavigation', 'Page.frameScheduledNavigation'].includes(method)) {
      tab.pendingFrames.add(id);
    }
    if (
      method === 'Page.lifecycleEvent' &&
      p.name === 'init' &&
      p.frameId === tab.mainFrameId &&
      p.loaderId !== tab.documents.frames.get(p.frameId)?.loaderId
    ) {
      tab.pendingFrames.add(id);
      tab.startedFrames.add(id);
    }
    if (
      ['Page.frameStoppedLoading', 'Page.frameDetached', 'Page.navigatedWithinDocument'].includes(
        method
      ) ||
      (method === 'Page.frameClearedScheduledNavigation' && !tab.startedFrames.has(id))
    ) {
      tab.pendingFrames.delete(id);
      tab.startedFrames.delete(id);
      tab.ordinaryStarts.delete(id);
    }
    if (method === 'Page.frameDetached' && id) {
      const held = tab.heldDocuments?.get(id);
      if (held) this.dropHeldDocument(tab, id, held);
      tab.residual.delete(id);
      tab.sealedChildren.delete(id);
      if (p.reason !== 'swap') tab.placementPending.delete(id);
      this.keepSwappedParent(tab, id, p.reason);
      tab.frameParents?.delete(id);
      tab.documents.frames.delete(id);
      for (const world of tab.worlds.ids.values()) {
        if (world.context?.auxData?.frameId === id) world.detached = true;
      }
    }
  }

  watch(tabId, tab, method, p) {
    this.navigation(tabId, tab, method, p);
    if (method === 'Page.frameAttached') {
      const frameId = textOf(p.frameId);
      this.rememberParent(tab, frameId, textOf(p.parentFrameId));
      if (frameId && !tab.frames.has(frameId) && tab.frames.has(p.parentFrameId))
        tab.frames.set(frameId, this.frameProtected(tab, p.parentFrameId));
      return this.frameProtected(tab, frameId);
    }
    if (this.headsToProtected(method, p)) return true;
    if (method === 'Page.frameNavigated') return this.watchFrame(tabId, tab, p.frame ?? {});
    if (method === 'Runtime.executionContextCreated') {
      return this.watchContext(tabId, tab, p.context ?? {});
    }
    if (method === 'Runtime.executionContextDestroyed') {
      const id = p.executionContextId;
      if (
        p.executionContextUniqueId &&
        tab.worlds.ids.get(id)?.context?.uniqueId !== p.executionContextUniqueId
      )
        return true;
      tab.documents.contexts.delete(id);
      return tab.worlds.remove(id);
    }
    if (method === 'Runtime.executionContextsCleared') {
      tab.documents.contexts.clear();
      tab.worlds.clear();
      return false;
    }
    if (method === 'Page.navigatedWithinDocument' && this.isMain(tab, textOf(p.frameId))) {
      const next = textOf(p.url);
      if (this.leaves(tab, next)) {
        this.release(tabId);
        return true;
      }
      if (next) tab.pageUrl = next;
    }
    return false;
  }

  touched(tabId, method, params) {
    const tab = this.tabState(tabId);
    if (tab && invalidates(method, params)) tab.epoch += 1;
    if (tab && ['Page.frameAttached', 'Page.frameDetached', 'Page.frameNavigated'].includes(method))
      this.frameChanged(tabId, tab);
    if (tab && this.childFrameMoved(tab, method, params)) this.framesMoved(tabId, tab);
    return tab;
  }

  async onEvent(source, method, params) {
    const tabId = source?.tabId;
    const tab = this.touched(tabId, method, params);
    if (typeof source?.sessionId === 'string') return;
    if (!tab) return;
    const arrival = this.arrive(tabId, tab);
    const input = params ?? {};
    tab.sheets.observe(method, input, tab.documents, (header) =>
      this.named(tabId, method, { header })
    );
    if (method === 'Page.frameNavigated' && tab.settings.size)
      await this.recheckSettings(tabId, tab, input.frame);
    const frame = method === 'Page.frameNavigated' && input.frame;
    if (frame?.id) tab.residual.delete(frame.id);
    if (frame?.id && needsOrigin(frame)) await this.onInheritingCommit(tabId, tab, input, arrival);
    else await this.routeEvent(tabId, tab, method, input, arrival);
    if (tab.missedRealms) await this.replayMissed(tabId, tab);
  }

  async replayMissed(tabId, tab) {
    if (tab.missedRealms && !holdsContentEvents(tab) && this.tabState(tabId) === tab) {
      tab.missedRealms = false;
      this.settleRealms(tab);
      for (const context of tab.worlds.visible()) {
        if ([...tab.runtime.values()].every((shown) => shown.has(context))) continue;
        const realm = this.eventRealm(tab, context.id);
        if (realm)
          await this.publishEvent(
            tabId,
            tab,
            'Runtime.executionContextCreated',
            { context },
            false,
            realm
          );
      }
      await this.replayReplacements(tabId, tab);
    }
  }

  async onInheritingCommit(tabId, tab, p, arrival) {
    const frame = p.frame;
    tab.documents.frame(frame);
    tab.frames.set(frame.id, true);
    holdOrigin(tab, frame.id, frame.loaderId);
    const revision = tab.originRevision;
    try {
      const securityOrigin = await this.frameOrigin(tabId, frame);
      if (tab.originRevision === revision)
        await this.routeEvent(
          tabId,
          tab,
          'Page.frameNavigated',
          { ...p, frame: { ...frame, securityOrigin } },
          arrival
        );
    } catch {}
  }

  projectFailedRead(tabId, tab, method, p, arrival) {
    if (
      !sealedPayload(
        method,
        p,
        tab.mainFrameId,
        tab.residual.has(tab.mainFrameId),
        tab.sealedRequests,
        tab.setupLock
      )
    )
      return false;
    if (typeof p.requestId === 'string') tab.requests.set(p.requestId, true);
    const projected = sealedEventParams(method, p);
    if (projected) this.broadcast(tabId, method, projected, this.later(arrival));
    return true;
  }

  async releaseSetupLock(tabId, tab, frame, previousLoader) {
    if (tab.setupLock && !frame.parentId && !frameContentProtected(frame)) {
      const loader = frame.loaderId;
      const current = () =>
        !!loader &&
        this.tabState(tabId) === tab &&
        tab.documents.frames.get(tab.mainFrameId)?.loaderId === loader &&
        !sealedRoot(tab);
      const check = confirmRecovery(() => this.refreshSetupLock(tabId, tab, current), current);
      tab.unlocking = check;
      if (previousLoader && previousLoader !== loader && current())
        tab.logs.recovery = { document: tab.documents.frames.get(frame.id), check };
      try {
        await check;
      } finally {
        if (tab.unlocking === check) tab.unlocking = undefined;
        if (tab.logs.recovery?.check === check) tab.logs.recovery = undefined;
      }
    }
  }

  async routeEvent(tabId, tab, method, p, arrival) {
    if (method === 'Page.screencastFrame') await this.castFrame(tabId, tab, p);
    if (this.projectFailedRead(tabId, tab, method, p, arrival)) return;
    if (['Network.loadingFinished', 'Network.loadingFailed'].includes(method)) {
      tab.networkStreams.end(textOf(p.requestId));
    }
    if (method === 'Network.dataReceived' && typeof p.data === 'string') {
      try {
        tab.networkStreams.read(textOf(p.requestId), p.data);
      } catch {
        return;
      }
    }
    if (method === 'Fetch.requestPaused' || method === 'Fetch.authRequired') {
      if (p.resourceType === 'Document' && urlProtected(guard, requestUrl(p)))
        tab.ordinaryStarts.delete(p.frameId);
      void this.onPaused(tabId, method, p, arrival).catch(() => undefined);
      return;
    }
    if (method.startsWith('Target.')) {
      this.watchChild(tabId, method, p);
      return;
    }
    if (method === 'Network.requestWillBeSent') {
      if (this.headsToProtected(method, p)) tab.ordinaryStarts.delete(p.frameId);
      this.classify(tab, p);
    }
    if (tab.wake.hides(method, p) || this.unownedPayload(tab, method, p.requestId)) return;
    if (this.hop(tabId, tab, method, p, arrival)) return;
    const previousLoader = tab.attachRoot?.loaderId;
    const watched = this.watch(tabId, tab, method, p);
    this.debuggerGate.revoke(tabId);
    const recovery = this.afterWatch(tabId, tab, method, p, watched, previousLoader);
    if (recovery !== undefined) await recovery;
    return this.publishEvent(tabId, tab, method, p, watched, undefined, arrival);
  }

  placeRealm(tab, context, tree, revision) {
    if (tab.originRevision !== revision) return;
    const world = tab.worlds.ids.get(context?.id);
    const id = context?.auxData?.frameId;
    if (!id || !world || world.context !== context || world.document?.loaderId) return;
    const frame = frameIn(tree, id);
    if (!frame?.loaderId || this.frameHidden(tab, frame) || tab.documents.frames.get(id)?.loaderId)
      return;
    tab.documents.frame(frame);
    world.document = tab.documents.frames.get(id);
  }

  settleRealms(tab) {
    for (const [id, world] of tab.worlds.pending) {
      const doc = world.document;
      if (
        !doc?.loaderId ||
        world.detached ||
        tab.residual.has(doc.frameId) ||
        tab.documents.frames.get(doc.frameId)?.loaderId !== doc.loaderId
      )
        continue;
      const hidden = tab.frames.get(doc.frameId);
      if (hidden === undefined) continue;
      tab.worlds.add(world.context, hidden ? 'foreign' : undefined);
      const settled = tab.worlds.ids.get(id);
      if (!settled.replacing) settled.document = doc;
    }
  }

  eventRealm(tab, id) {
    if (tab.worlds.pending.has(id)) this.settleRealms(tab);
    const world = tab.worlds.ids.get(id);
    const frameId = world?.context?.auxData?.frameId;
    if (
      !frameId ||
      (world.hidden && !world.replacing) ||
      world.detached ||
      this.frameProtected(tab, frameId)
    )
      return;
    for (const frame of [tab.mainFrameId, frameId]) {
      if (tab.startedFrames.has(frame) && !tab.ordinaryStarts.has(frame)) return;
    }
    return world;
  }

  async publishEvent(tabId, tab, method, p, watched, replay, arrival) {
    const live = replay ? undefined : arrival;
    if (PAGE_LOGS.has(method)) return this.publishLog(tabId, tab, method, p, live);
    const notice =
      method === 'Runtime.executionContextCreated' && tab.worlds.ids.get(p.context?.id)?.replacing;
    const token = notice ? this.later(live) : live;
    const id = notice ? p.context.id : realmEventId(method, p);
    const realm = replay ?? (id !== undefined && this.eventRealm(tab, id));
    if (id !== undefined && !realm) return;
    const work = (before) => {
      const publish = (held) =>
        this.publishReady(
          tabId,
          tab,
          method,
          p,
          watched,
          realm,
          before,
          held ? this.later(token) : token
        );
      return notice
        ? this.retryMovedNotice(tabId, tab, realm, publish)
        : this.afterSetup(tabId, tab, method, publish);
    };
    return id === undefined ? work() : inRealmOrder(realm, work);
  }

  async retryMovedNotice(tabId, tab, realm, publish) {
    const frameId = realm.context.auxData.frameId;
    const frames = tab.documents.frames;
    const root = frames.get(tab.mainFrameId);
    const document = frames.get(frameId);
    const hold = tab.holdRevision;
    realm.announcing = true;
    try {
      await this.afterSetup(tabId, tab, 'Runtime.executionContextCreated', async () => {
        if ((await publish()) !== REALM_MOVED) return;
        const pending = tab.subscriptionCheck;
        if (pending && !(await this.setupAllows(tabId, tab, pending))) return;
        if (
          this.tabState(tabId) === tab &&
          this.eventRealm(tab, realm.context.id) === realm &&
          frames.get(tab.mainFrameId) === root &&
          frames.get(frameId) === document
        )
          await publish();
      });
    } finally {
      realm.announcing = false;
      if (
        realm.replacing &&
        tab.worlds.ids.get(realm.context.id) === realm &&
        frames.get(tab.mainFrameId) === root &&
        frames.get(frameId) === document &&
        (holdsContentEvents(tab) || hold !== tab.holdRevision)
      )
        tab.missedRealms = true;
    }
  }

  setupAllows(tabId, tab, pending) {
    return releaseSetupEvent(
      pending.result,
      () =>
        this.tabState(tabId) === tab &&
        pending.revision === tab.originRevision &&
        pending.probe === tab.setupProbe
    );
  }

  afterSetup(tabId, tab, method, publish, worker) {
    const pending = tab.subscriptionCheck;
    if (pending && (!sealsEvents(tab) || worker) && holdSetupEvent(method)) {
      return orderedSetupEvent(pending, async () => {
        if (await this.setupAllows(tabId, tab, pending)) return publish(true);
      });
    }
    return publish();
  }

  async realmNode(tabId, selector) {
    const reply = await this.send(tabId, 'Runtime.evaluate', {
      ...selector,
      expression: 'this.document',
      throwOnSideEffect: true,
      silent: true,
    });
    const objectId = reply?.result?.objectId;
    if (!objectId) return;
    try {
      const { node } = await this.send(tabId, 'DOM.describeNode', { objectId, depth: 0 });
      return node?.nodeType === 9 ? node.backendNodeId : undefined;
    } finally {
      void this.send(tabId, 'Runtime.releaseObject', { objectId }).catch(() => undefined);
    }
  }

  async matchesRealmNode(tabId, frameId, uniqueContextId) {
    if (!uniqueContextId) return false;
    const { executionContextId } = await this.send(tabId, 'Page.createIsolatedWorld', {
      frameId,
      worldName: ABOUT_WORLD,
    });
    if (!Number.isInteger(executionContextId)) return false;
    const [actual, current] = await Promise.all([
      this.realmNode(tabId, { uniqueContextId }),
      this.realmNode(tabId, { contextId: executionContextId }),
    ]);
    return Number.isSafeInteger(current) && current > 0 && current === actual;
  }

  async attestRealm(tabId, tab, realm, tree, revision) {
    const frameId = realm.context.auxData.frameId;
    const frame = frameIn(tree, frameId);
    const known = tab.documents.frames.get(frameId);
    if (
      !frame?.loaderId ||
      (known?.loaderId && known.loaderId !== frame.loaderId) ||
      this.frameHidden(tab, frame)
    )
      return;
    if (known && realm.document?.loaderId === frame.loaderId) return realm.document;
    if (tab.originRevision !== revision) return REALM_MOVED;
    const cached = realm.check;
    if (
      cached?.revision === revision &&
      cached.loader === frame.loaderId &&
      cached.known === known &&
      performance.now() < cached.until
    )
      return cached.result;
    const check = { revision, loader: frame.loaderId, known, until: Infinity };
    realm.check = check;
    check.result = this.recoverRealm(tabId, tab, realm, frame, revision, known).finally(() => {
      check.until = performance.now() + REALM_CHECK_MS;
    });
    return check.result;
  }

  async recoverRealm(tabId, tab, realm, frame, revision, known) {
    const frameId = frame.id;
    if (
      !(await bounded(
        this.matchesRealmNode(tabId, frameId, realm.context.uniqueId),
        REALM_CHECK_MS,
        'realm document'
      )) ||
      this.eventRealm(tab, realm.context.id) !== realm ||
      tab.documents.frames.get(frameId) !== known
    )
      return;
    if (tab.originRevision !== revision) return REALM_MOVED;
    if (!known?.loaderId) tab.documents.frame(frame);
    realm.document = tab.documents.frames.get(frameId);
    return realm.document;
  }

  async publishReady(tabId, tab, method, p, watched, realm, before, arrival) {
    const revision = tab.originRevision;
    const unlocking = tab.unlocking;
    let live = arrival;
    if (unlocking && sealedContentEvent(method)) {
      await unlocking;
      if (this.tabState(tabId) !== tab || tab.originRevision !== revision) return;
      live = this.later(arrival);
    }
    if (debuggerDomain(method)) {
      await this.debuggerGate.event(tabId, method, p);
      return;
    }
    if (watched || (holdsContentEvents(tab) && sealedContentEvent(method))) {
      if (!watched && method === 'Runtime.executionContextCreated') tab.missedRealms = true;
      return;
    }
    if (profiled(method) && tab.worlds.foreign) return;
    const replacing = realm?.replacing;
    if (!replacing && this.fenceEvent(tabId, tab, method, p, live)) return;
    return this.publishContent(tabId, tab, method, p, realm, revision, before, replacing, live);
  }

  publishLog(tabId, tab, method, p, ingress) {
    const domain = method === 'Log.entryAdded' ? tab.logs.Log : tab.logs.Console;
    const recipients = domain.recipients();
    if (!recipients.length) return;
    const revision = tab.originRevision;
    const root = tab.documents.frames.get(tab.mainFrameId);
    const frameVersion = tab.logs.frames;
    const recovery =
      tab.setupLock && tab.logs.recovery?.document === root && tab.logs.recovery?.check;
    const workerRoot = tab.workerRoot;
    const workerId = method === 'Log.entryAdded' ? p.entry?.workerId : undefined;
    const worker = workerId !== undefined && this.logWorker(tab, workerId);
    const attributed = worker && !recovery;
    const framesCurrent = () =>
      tab.originRevision === revision &&
      tab.logs.frames === frameVersion &&
      tab.pageObserved &&
      !tab.pendingFrames.size &&
      !sealsEvents(tab);
    const workerCurrent = () =>
      worker &&
      workerRoot === tab.workerRoot &&
      root?.loaderId &&
      !tab.pendingFrames.has(tab.mainFrameId) &&
      !tab.pendingFrames.has('') &&
      !sealedRoot(tab) &&
      this.logWorker(tab, workerId) === worker;
    const ordinary = (recovering = false) =>
      this.tabState(tabId) === tab &&
      (!tab.setupLock || recovering) &&
      tab.documents.frames.get(tab.mainFrameId) === root &&
      (attributed || framesCurrent()) &&
      (workerId === undefined || workerCurrent());
    if (!ordinary(!!recovery) || this.fenceEvent(tabId, tab, method, p)) return;
    const release = tab.logs.reserve(p);
    if (!release) return;
    const required = new Set();
    const arrival = attributed || this.logFrames(tab, required);
    const publish = async (before, held) => {
      const token = held || recovery ? this.later(ingress) : ingress;
      if (before) await before;
      if (recovery) await recovery;
      if (
        !arrival ||
        !ordinary() ||
        (!attributed && !(await this.framesOrdinary(tabId, tab, required)))
      )
        return;
      if (!ordinary() || this.fenceEvent(tabId, tab, method, p) || this.mentions(p)) return;
      tab.worlds.learn(p);
      for (const [sessionId, generation] of recipients) {
        if (domain.clients.get(sessionId) === generation && tab.sessions.has(sessionId))
          this.post({ method, params: p, sessionId }, method, worker, token);
      }
    };
    return inRealmOrder(tab.logs, (before) =>
      this.afterSetup(tabId, tab, method, (held) => publish(before, held), worker)
    ).finally(release);
  }

  logWorker(tab, id) {
    return (
      typeof id === 'string' &&
      id &&
      [...tab.debuggerChildInfo.values()].find(
        (entry) =>
          entry.target === id &&
          entry.ordinaryWorker &&
          entry.url &&
          entry.generation === tab.documents.frames.get(tab.mainFrameId)?.loaderId &&
          entry.workerRoot === tab.workerRoot
      )?.ordinaryWorker
    );
  }

  localLogFrames(tab, required) {
    for (const id of tab.frameParents.keys()) required.add(id);
    for (const world of tab.worlds.ids.values()) {
      const id = world.context?.auxData?.frameId;
      if (!world.detached && id) required.add(id);
    }
  }

  logFrames(tab, required) {
    const loader = tab.documents.frames.get(tab.mainFrameId)?.loaderId;
    this.localLogFrames(tab, required);
    for (const id of tab.logs.protectedTargets.keys()) required.add(id);
    for (const id of tab.logs.unplacedSwaps) required.add(id);
    for (const [id, swap] of tab.swappedParents) if (swap.generation === loader) required.add(id);
    for (const info of tab.debuggerChildInfo.values()) {
      if (info.type !== 'iframe') continue;
      if (
        !info.target ||
        !info.logFrame ||
        info.generation !== loader ||
        staleChild(info, tab.debuggerRevision)
      )
        return false;
      required.add(info.target);
    }
    return true;
  }

  async framesOrdinary(tabId, tab, missing) {
    if (tab.logs.read || tab.logs.reads >= logReadLimit) return false;
    const revision = tab.originRevision;
    const targets = tab.logs.frames;
    tab.logs.reads++;
    tab.logs.read = this.send(tabId, 'Page.getFrameTree', {}).finally(() => {
      tab.logs.reads--;
    });
    let tree;
    try {
      tree = await this.contentTree(tabId, tab.logs.read);
    } catch {
      return false;
    } finally {
      tab.logs.read = undefined;
    }
    if (
      tree.sealed ||
      tree.frameTree.frame?.id !== tab.mainFrameId ||
      !this.logFrames(tab, missing)
    )
      return false;
    const pending = [tree.frameTree];
    while (pending.length) {
      const node = pending.pop();
      const frame = node?.frame;
      if (
        typeof frame?.id !== 'string' ||
        !frame.loaderId ||
        tab.frames.get(frame.id) !== false ||
        frameContentProtected(frame) ||
        tab.sealedChildren.has(frame.id) ||
        tab.placementPending.has(frame.id) ||
        tab.documents.frames.get(frame.id)?.loaderId !== frame.loaderId ||
        (node.childFrames !== undefined && !Array.isArray(node.childFrames))
      )
        return false;
      missing.delete(frame.id);
      pending.push(...(node.childFrames ?? []));
    }
    if (missing.size && revision === tab.originRevision && targets === tab.logs.frames) {
      const attached = new Set([...tab.debuggerChildInfo.values()].map((entry) => entry.target));
      this.localLogFrames(tab, attached);
      for (const id of missing) {
        if (attached.has(id)) continue;
        releaseTargetFrame(tab, id);
        tab.swappedParents.delete(id);
        tab.logs.unplacedSwaps.delete(id);
      }
    }
    return missing.size === 0;
  }

  async contentChecks(tabId, tab, method, p, realm, revision, replacing) {
    let document;
    if (errorPageRead(method)) {
      try {
        const tree = await this.checkContent(tabId, method, p);
        if (realm) {
          document = await this.attestRealm(tabId, tab, realm, tree, revision);
          if (!document || document === REALM_MOVED) return document;
        }
        if (method === 'Runtime.executionContextCreated')
          this.placeRealm(tab, p.context, tree, revision);
      } catch {
        return;
      }
    }
    if (
      (replacing || sealedRead(method)) &&
      !(await this.sealEvent(tabId, tab, method, p, document))
    )
      return;
    return { document };
  }

  async publishContent(tabId, tab, method, p, realm, revision, before, replacing, arrival) {
    if (!replacing && !errorPageRead(method) && !sealedRead(method)) {
      this.deliver(tabId, tab, method, p, arrival);
      return;
    }
    let checked = await this.contentChecks(tabId, tab, method, p, realm, revision, replacing);
    const moved = checked === REALM_MOVED && realmEventId(method, p) !== undefined;
    if (before && (moved || typeof checked === 'object')) {
      const waited = tab.originRevision;
      await before;
      if ((moved || waited !== tab.originRevision) && this.tabState(tabId) === tab)
        checked = await this.contentChecks(
          tabId,
          tab,
          method,
          p,
          realm,
          tab.originRevision,
          replacing
        );
    }
    if (typeof checked !== 'object') return checked;
    const { document } = checked;
    if (
      realm &&
      (this.tabState(tabId) !== tab ||
        this.eventRealm(tab, realm.context.id) !== realm ||
        tab.documents.frames.get(document.frameId)?.loaderId !== document.loaderId)
    )
      return;
    if (method === 'Runtime.executionContextCreated' && holdsContentEvents(tab)) {
      tab.missedRealms = true;
      return;
    }
    if (replacing) {
      realm.hidden = false;
      realm.replacing = false;
      if (this.fenceEvent(tabId, tab, method, p)) return;
    }
    this.deliver(tabId, tab, method, p, replacing ? this.later(arrival) : arrival);
  }

  afterWatch(tabId, tab, method, p, watched, previousLoader) {
    if (method === 'Page.frameNavigated') {
      this.releaseHeldDocument(tabId, tab, p.frame ?? {}, watched === true);
      if (!watched && tab.setupLock)
        return this.releaseSetupLock(tabId, tab, p.frame ?? {}, previousLoader);
    }
  }

  fenceEvent(tabId, tab, method, p, arrival) {
    if (tab.worlds.hides(p)) return true;
    const frameId = this.eventFrame(p);
    if (this.frameProtected(tab, frameId)) {
      if (!this.holdChildDocument(tab, method, p, arrival) && typeof p.requestId === 'string') {
        this.noteOwner(tab, p.requestId, true);
        tab.requests.set(p.requestId, true);
        tab.held.delete(p.requestId);
      }
      return true;
    }
    return false;
  }

  async announce(tab, created) {
    if (!this.state.discover || typeof tab?.id !== 'number') return;
    const view = this.view(tab);
    if (blocked(view?.url) || blocked(view?.pendingUrl)) this.release(tab.id);
    const known = this.state.seen.has(tab.id);
    this.state.seen.add(tab.id);
    this.post({
      method: known && !created ? 'Target.targetInfoChanged' : 'Target.targetCreated',
      params: { targetInfo: await this.observedInfo(tab) },
    });
  }

  async keepFront(tabId, openerId) {
    const own = this.port.sender?.tab?.id;
    if (typeof tabId !== 'number' || typeof own !== 'number') return;
    if (!this.state.tabs.has(openerId) && !this.state.ownedTabs.has(openerId)) return;
    const [opened, client] = await Promise.all([this.api.tabs.get(tabId), this.api.tabs.get(own)]);
    if (!opened.active || frontBefore(client.windowId, tabId) !== own) return;
    if (opened.windowId === client.windowId) await this.api.tabs.update(own, { active: true });
    else await this.api.windows.update(client.windowId, { focused: true });
  }

  onSource(details) {
    this.onFrames(details);
    this.onFrames({ tabId: details?.sourceTabId });
    void this.keepFront(details?.tabId, details?.sourceTabId).catch(() => undefined);
    if (!this.state.discover || !this.state.seen.has(details?.tabId)) return;
    void this.api.tabs
      .get(details.tabId)
      .then((tab) => this.announce(tab, false))
      .catch(() => undefined);
  }

  onCreated(tab) {
    void this.keepFront(tab?.id, tab?.openerTabId).catch(() => undefined);
    void this.announce(tab, true).catch(() => undefined);
  }

  onCommit(details) {
    const tab = this.tabState(details?.tabId);
    if (!tab) return;
    this.frameChanged(details.tabId, tab);
    if (Number.isInteger(details.frameId) && details.frameId > 0) {
      this.debuggerGate.childCommit(details.tabId, details);
      return;
    }
    tab.workerRoot++;
    tab.debuggerRevision += 1;
    this.debuggerGate.revoke(details.tabId);
    this.scheduleChildReobserve(details.tabId);
  }

  scheduleChildReobserve(tabId) {
    const tab = this.tabState(tabId);
    if (!tab) return;
    const started = tab.debuggerRevision;
    if (tab.childReobserveRunning != null) {
      tab.childReobservePending = started;
      return;
    }
    tab.childReobserveRunning = started;
    tab.childReobservePending = null;
    void this.runChildReobserve(tabId, started);
  }

  async runChildReobserve(tabId, startedRevision) {
    try {
      await bounded(this.reobserveStaleChildren(tabId, startedRevision), 2000, 'child reobserve');
    } catch {
    } finally {
      const tab = this.tabState(tabId);
      if (tab) {
        const bumped = tab.debuggerRevision !== startedRevision;
        const pending = tab.childReobservePending;
        tab.childReobserveRunning = null;
        tab.childReobservePending = null;
        if (
          (bumped || pending != null) &&
          [...tab.debuggerChildInfo.values()].some((info) => staleChild(info, tab.debuggerRevision))
        ) {
          this.scheduleChildReobserve(tabId);
        }
      }
    }
  }

  childReobserveUrl(targetInfo, tree) {
    const root = tree?.frame;
    const liveUrl = textOf(targetInfo?.url);
    if (textOf(root?.url).startsWith('chrome-error:') || liveUrl.startsWith('chrome-error:'))
      return textOf(root?.url) || liveUrl;
    return liveUrl || textOf(root?.url);
  }

  async childReobservePass(_tabId, targetInfo, tree, type, target) {
    const root = tree?.frame;
    if (!root || !target || textOf(root.id) !== target) return false;
    if (!type || uiType(type)) return false;
    if (targetInfo && textOf(targetInfo.targetId) !== target) return false;
    if (targetInfo?.type && targetInfo.type !== type) return false;
    const liveUrl = textOf(targetInfo?.url);
    if (
      guard.targetClass({
        url: liveUrl,
        type,
        documentURL: root.url,
        unreachableURL: root.unreachableUrl,
        contextOrigin: targetInfo?.contextOrigin,
      }).protected
    )
      return false;
    if (
      liveUrl &&
      (inheritedDocument({ url: liveUrl }) || liveUrl.startsWith('chrome-error:')) &&
      liveUrl !== root.url
    )
      return false;
    return !frameContentProtected(root);
  }

  keepSwappedParent(tab, frameId, reason) {
    this.purgeSwappedParents(tab);
    tab.swappedParents ??= new Map();
    if (reason !== 'swap') {
      if (reason === 'remove') releaseTargetFrame(tab, frameId);
      tab.swappedParents.delete(frameId);
      tab.logs.unplacedSwaps.delete(frameId);
      return;
    }
    const parentId = textOf(tab.frameParents?.get(frameId));
    const generation = textOf(tab.documents.frames.get(tab.mainFrameId)?.loaderId);
    if (parentId && generation) tab.swappedParents.set(frameId, { parentId, generation });
    else tab.logs.unplacedSwaps.add(frameId);
  }

  purgeSwappedParents(tab) {
    const generation = textOf(tab.documents.frames.get(tab.mainFrameId)?.loaderId);
    for (const [frameId, kept] of tab.swappedParents ?? []) {
      if (!generation || kept.generation !== generation) tab.swappedParents.delete(frameId);
    }
  }

  recordedParent(tab, frameId) {
    tab.frameParents ??= new Map();
    if (tab.frameParents.has(frameId)) return textOf(tab.frameParents.get(frameId));
    return textOf(tab.swappedParents?.get(frameId)?.parentId);
  }

  childUnderCurrentMain(tab, parentTree, frameId, generation, childTree) {
    if (!frameId || tab.documents.frames.get(tab.mainFrameId)?.loaderId !== generation)
      return false;
    this.purgeSwappedParents(tab);
    const listed = frameIn(parentTree, frameId);
    let parentId = listed ? textOf(listed.parentId) : this.recordedParent(tab, frameId);
    if (!parentId) return false;
    const claimed = textOf(childTree?.frame?.parentId);
    if (claimed && claimed !== parentId) return false;
    if (listed || parentId === tab.mainFrameId) return true;
    const seen = new Set([frameId]);
    for (let depth = 0; parentId && depth < 8; depth += 1) {
      if (seen.has(parentId)) return false;
      seen.add(parentId);
      if (parentId === tab.mainFrameId) return true;
      parentId = this.recordedParent(tab, parentId);
    }
    return parentId === tab.mainFrameId;
  }

  childReobserveGeneration(tab, parentTree) {
    const main = parentTree?.frame;
    const generation = textOf(main?.loaderId);
    if (
      !generation ||
      textOf(main?.id) !== tab.mainFrameId ||
      tab.documents.frames.get(tab.mainFrameId)?.loaderId !== generation
    )
      return '';
    return generation;
  }

  async readChildReobserve(tabId, sessionId, info) {
    const tree = await this.inflight(
      tabId,
      this.api.debugger.sendCommand({ tabId, sessionId }, 'Page.getFrameTree', {})
    ).then(
      (result) => result?.frameTree,
      () => undefined
    );
    const targetInfo = await this.inflight(
      tabId,
      this.api.debugger.sendCommand({ tabId, sessionId }, 'Target.getTargetInfo', {})
    ).then(
      (answer) => answer?.targetInfo,
      () => undefined
    );
    return { sessionId, info, tree, targetInfo };
  }

  async stampChildReobserve(tabId, tab, startedRevision, parentTree, generation, read) {
    const { sessionId, info, tree, targetInfo } = read;
    const current = tab.debuggerChildInfo.get(sessionId);
    if (current !== info || !staleChild(current, startedRevision)) return false;
    const target = current.target;
    const type = current.type;
    const judged =
      targetInfo &&
      targetInfo.targetId === target &&
      targetInfo.type === type &&
      targetClass(targetInfo);
    retainTargetFrame(tab, target, type, judged, () => this.frameChanged(tabId, tab));
    const verifiedWorker =
      WORKERS.has(type) &&
      targetInfo?.targetId === target &&
      targetInfo.type === type &&
      ordinaryWorker(targetInfo, targetClass(targetInfo)) &&
      (!tree || (tree.frame?.id === target && !frameContentProtected(tree.frame)));
    if (current.ordinaryWorker && targetInfo && !verifiedWorker) current.ordinaryWorker = false;
    if (!targetInfo && !textOf(tree?.frame?.parentId)) return false;
    if (type === 'iframe' && !this.childUnderCurrentMain(tab, parentTree, target, generation, tree))
      return false;
    const ok = await this.childReobservePass(tabId, targetInfo, tree, type, target);
    if (
      this.tabState(tabId) !== tab ||
      tab.debuggerRevision !== startedRevision ||
      tab.documents.frames.get(tab.mainFrameId)?.loaderId !== generation ||
      tab.debuggerChildInfo.get(sessionId) !== info
    )
      return null;
    if (!ok) return false;
    const url = this.childReobserveUrl(targetInfo, tree);
    if (type === 'iframe') tab.logs.frames++;
    tab.debuggerChildInfo.set(sessionId, {
      target,
      type,
      url,
      generation,
      revision: startedRevision,
      logFrame: Boolean(type === 'iframe' && judged && !judged.protected && !judged.sealed),
      logRevision: judged ? startedRevision : -1,
      ordinaryWorker: verifiedWorker && (info.ordinaryWorker || Symbol()),
      workerRoot: tab.workerRoot,
      contextOrigin: targetInfo?.contextOrigin,
      verified: true,
    });
    return true;
  }

  async reobserveStaleChildren(tabId, startedRevision) {
    const tab = this.tabState(tabId);
    if (!tab || tab.debuggerRevision !== startedRevision) return;
    this.purgeSwappedParents(tab);
    const stale = [...tab.debuggerChildInfo.entries()].filter(([, info]) =>
      staleChild(info, startedRevision)
    );
    if (!stale.length) return;
    const [parentTree, ...reads] = await Promise.all([
      this.inflight(tabId, this.api.debugger.sendCommand({ tabId }, 'Page.getFrameTree', {})).then(
        (result) => result?.frameTree,
        () => undefined
      ),
      ...stale.map(([sessionId, info]) => this.readChildReobserve(tabId, sessionId, info)),
    ]);
    if (this.tabState(tabId) !== tab || tab.debuggerRevision !== startedRevision) return;
    const generation = this.childReobserveGeneration(tab, parentTree);
    if (!generation) return;
    let stamped = false;
    for (const read of reads) {
      const result = await this.stampChildReobserve(
        tabId,
        tab,
        startedRevision,
        parentTree,
        generation,
        read
      );
      if (result == null) return;
      if (result) stamped = true;
    }
    if (stamped) this.debuggerGate.revoke(tabId);
  }

  onFrames(details) {
    this.invalidateFrames(details, true);
  }

  frameChanged(tabId, tab, originChanged = true) {
    tab.frameEvents++;
    if (!originChanged) return;
    tab.originRevision++;
    this.framesMoved(tabId, tab);
  }

  framesMoved(tabId, tab) {
    tab.framesRevision = nextRevision();
    this.moved(tabId, tab, false);
    if (tab.cast?.lease) this.loseCast(tabId, tab, tab.cast);
  }

  childFrameMoved(tab, method, params) {
    if (method === 'Target.attachedToTarget') return params?.targetInfo?.type === 'iframe';
    if (method !== 'Target.detachedFromTarget') return false;
    const info = tab.debuggerChildInfo.get(textOf(params?.sessionId));
    return !info || info.type === 'iframe';
  }

  issueLease(tabId, snapshot) {
    const tab = this.tabState(tabId);
    const key = nativeKey(snapshot.frames);
    if (
      key &&
      tab &&
      !this.closed &&
      tab.framesRevision === snapshot.framesRevision &&
      tab.documents.frames.get(tab.mainFrameId)?.loaderId === snapshot.rootLoaderId
    ) {
      if (tab.framesLease?.revision === tab.framesRevision && tab.framesLease.key !== key)
        this.framesMoved(tabId, tab);
      const sessions = new Map();
      for (const sessionId of tab.sessions) {
        const session = this.state.sessions.get(sessionId);
        if (session) sessions.set(session, session.losses);
      }
      tab.framesLease = {
        revision: tab.framesRevision,
        loader: snapshot.rootLoaderId,
        key,
        sessions,
      };
      snapshot = { ...snapshot, framesRevision: tab.framesRevision };
    }
    return this.frameReply(snapshot);
  }

  claimLease(message, params) {
    if (message.framesLease === undefined || !leasedMethod(message.method, params)) return;
    const { sessionId } = message;
    const session = this.sessionOf(sessionId);
    const tab = this.tabState(session.tabId);
    const claim = {
      tabId: session.tabId,
      tab,
      sessionId,
      session,
      revision: message.framesLease?.framesRevision,
      loader: message.framesLease?.rootLoaderId,
    };
    if (
      !tab ||
      !Number.isSafeInteger(claim.revision) ||
      typeof claim.loader !== 'string' ||
      !claim.loader ||
      !this.leaseHolds(claim)
    )
      throw new LeaseMoved(NOT_DISPATCHED);
    return claim;
  }

  leaseHolds({ tabId, tab, sessionId, session, revision, loader }) {
    const issued = tab.framesLease;
    return Boolean(
      !this.closed &&
        this.tabState(tabId) === tab &&
        this.state.sessions.get(sessionId) === session &&
        tab.sessions.has(sessionId) &&
        tab.pageObserved &&
        tab.framesRevision === revision &&
        issued?.revision === revision &&
        issued.loader === loader &&
        issued.sessions.get(session) === session.losses &&
        tab.documents.frames.get(tab.mainFrameId)?.loaderId === loader
    );
  }

  async treeHolds(claim) {
    if (!this.leaseHolds(claim)) return false;
    const { tabId, tab } = claim;
    const revision = tab.framesRevision;
    const key = await bounded(
      Promise.resolve().then(() => this.api.webNavigation?.getAllFrames?.({ tabId })),
      2000,
      'frames lease'
    ).then(nativeKey, () => undefined);
    if (!key) return false;
    if (
      this.tabState(tabId) === tab &&
      tab.framesRevision === revision &&
      tab.framesLease?.revision === revision &&
      tab.framesLease.key !== key
    )
      this.framesMoved(tabId, tab);
    return this.leaseHolds(claim);
  }

  async leasedCommand(tabId, tab, method, params, sessionId, claim) {
    if (claim) await this.holdLease(claim, NOT_DISPATCHED);
    const result =
      (await tab.wake.command(method, params, (m, p) =>
        this.forward(tabId, tab, m, p, sessionId, claim)
      )) ?? {};
    if (claim) {
      claim.result = result;
      await this.holdLease(claim, WITHHELD);
    }
    return result;
  }

  async holdLease(claim, stage) {
    if (await this.treeHolds(claim)) return;
    if (stage === WITHHELD) this.discard(claim);
    throw new LeaseMoved(stage);
  }

  forward(tabId, tab, method, params, sessionId, claim) {
    if (claim && !this.leaseHolds(claim)) throw new LeaseMoved(NOT_DISPATCHED);
    if (method === 'Page.stopScreencast')
      return this.send(tabId, method, params).then((result) => {
        tab.cast = undefined;
        return result;
      });
    if (method !== 'Page.startScreencast') return this.send(tabId, method, params);
    const previous = tab.cast;
    const cast = {
      session: this.state.sessions.get(sessionId),
      sessionId,
      lease: claim,
      frames: new Set(),
      lost: false,
      published: !claim,
    };
    if (claim) claim.cast = cast;
    tab.cast = cast;
    return this.send(tabId, method, params).then(
      (result) => {
        tab.lostCasts.delete(cast.session);
        return result;
      },
      (error) => {
        if (tab.cast === cast) tab.cast = previous;
        if (claim) claim.cast = undefined;
        throw error;
      }
    );
  }

  discard(claim) {
    if (claim.discarded) return;
    claim.discarded = true;
    const { tabId, tab, result, cast } = claim;
    if (cast) {
      cast.lost = true;
      for (const token of cast.frames) keep(tab.retiredFrames, token);
      this.haltCast(tabId, tab, cast);
    }
    if (typeof result?.stream === 'string') {
      this.state.streams.delete(result.stream);
      void this.send(tabId, 'IO.close', { handle: result.stream }).catch(() => undefined);
    }
    if (typeof result?.snapshotId === 'string') {
      keep(tab.withheldSnapshots, result.snapshotId);
      void this.send(tabId, 'LayerTree.releaseSnapshot', { snapshotId: result.snapshotId }).catch(
        () => undefined
      );
    }
  }

  loseCast(tabId, tab, cast) {
    if (!cast.lease || cast.lost) return;
    cast.lost = true;
    for (const token of cast.frames) keep(tab.retiredFrames, token);
    if (cast.published && this.state.sessions.get(cast.sessionId) === cast.session) {
      tab.lostCasts.set(cast.session, cast);
      if (!this.closed) {
        try {
          const event = {
            method: 'slicc.framesLeaseLost',
            params: { sessionId: cast.sessionId },
            sessionId: cast.sessionId,
          };
          this.port.postMessage(this.arrivals ? this.stamped(tab, event) : event);
        } catch {}
      }
    }
    this.haltCast(tabId, tab, cast);
  }

  haltCast(tabId, tab, cast) {
    cast.lost = true;
    if (tab.cast !== cast) return;
    tab.cast = undefined;
    tab.castHalting += 1;
    void tab.wake
      .halt((method, params) => this.send(tabId, method, params))
      .finally(() => {
        tab.castHalting -= 1;
      });
  }

  async castFrame(tabId, tab, params) {
    const cast = tab.cast ?? (tab.castHalting ? { lost: true } : null);
    this.castFrames.set(params, cast);
    if (cast?.lease && !cast.lost && !(await this.treeHolds(cast.lease)))
      this.loseCast(tabId, tab, cast);
  }

  castWithheld(tabId, tab, params) {
    const token = params?.sessionId;
    const cast = this.castFrames.get(params);
    if (tab.retiredFrames.has(token)) return true;
    if (tab.castHalting || cast?.lost || (cast?.lease && cast !== tab.cast)) {
      keep(tab.retiredFrames, token);
      return true;
    }
    if (cast?.lease && !this.leaseHolds(cast.lease)) {
      this.loseCast(tabId, tab, cast);
      keep(tab.retiredFrames, token);
      return true;
    }
    if (cast) keep(cast.frames, token);
    return false;
  }

  castReply(message, params) {
    const { method } = message;
    if (method !== 'Page.screencastFrameAck' && method !== 'Page.stopScreencast') return;
    const session = this.state.sessions.get(message.sessionId);
    const tab = this.tabState(session?.tabId);
    if (!tab) return;
    const lost = tab.lostCasts.get(session);
    const stale =
      method === 'Page.screencastFrameAck'
        ? tab.retiredFrames.has(params.sessionId) ||
          (lost && !tab.cast?.frames.has(params.sessionId))
        : lost;
    if (!stale) return;
    tab.lostCasts.delete(session);
    throw new LeaseMoved(NOT_DISPATCHED);
  }

  withheldHandle(message, params) {
    if (!message.method.startsWith('LayerTree.')) return;
    const session = this.state.sessions.get(message.sessionId);
    if (this.tabState(session?.tabId)?.withheldSnapshots.has(params.snapshotId))
      throw new LeaseMoved(NOT_DISPATCHED);
  }

  subscriptionLost(sessionId, lost) {
    const session = this.state.sessions.get(sessionId);
    if (lost && session) session.losses += 1;
  }

  invalidateFrames(details, originChanged) {
    for (const tabId of [details?.tabId, details?.replacedTabId]) {
      const tab = this.tabState(tabId);
      if (tab) {
        tab.epoch += 1;
        this.frameChanged(tabId, tab, originChanged);
      }
    }
  }

  onUpdated(tabId, changeInfo, tab) {
    const change = changeInfo ?? {};
    const current = { id: tabId, ...(tab ?? {}) };
    const t = this.tabState(tabId);
    if (t) t.epoch += 1;
    const same = change.url !== undefined && this.failedAt(tabId, change.url);
    if (change.url !== undefined && !same) this.state.failed.delete(tabId);
    if (t || this.state.ownedTabs.has(tabId)) {
      const probe = t ?? { pageUrl: '' };
      if (!same && this.leaves(probe, textOf(change.url))) {
        void this.release(tabId);
      } else {
        void this.recheck(tabId);
      }
    }
    if (!this.state.discover) return;
    if (change.url === undefined && change.title === undefined && change.pendingUrl === undefined) {
      return;
    }
    void this.announce(current, false).catch(() => undefined);
  }

  onRemoved(tabId) {
    this.state.failed.delete(tabId);
    this.sheetTabs.delete(tabId);
    this.sheetLoads.delete(tabId);
    this.release(tabId);
    if (this.state.seen.delete(tabId) && this.state.discover) {
      this.post({ method: 'Target.targetDestroyed', params: { targetId: String(tabId) } });
    }
  }

  async recheck(tabId) {
    if (!this.tabState(tabId) && !this.state.ownedTabs.has(tabId)) return;
    try {
      const current = await this.read(tabId);
      const url = textOf(current?.url);
      if (blocked(url)) {
        this.release(tabId);
        return;
      }
      const tab = this.tabState(tabId);
      if (tab) tab.pageUrl = url;
    } catch {
      this.release(tabId);
    }
  }

  onDetach(source) {
    const tabId = source?.tabId;
    if (!this.state.tabs.has(tabId) && !this.state.ownedTabs.has(tabId)) return;
    if (this.state.ownedTabs.has(tabId)) void debuggerRescue(this.api).unclaim(tabId, this);
    const sessions = this.sessionsOf(tabId);
    this.forget(tabId);
    for (const sessionId of sessions) {
      this.post({
        method: 'Target.detachedFromTarget',
        params: { sessionId, targetId: String(tabId) },
        sessionId,
      });
    }
  }

  async run(message) {
    const holder = {};
    try {
      const result = await this.dispatch(message, holder);
      const claim = holder.claim;
      if (claim && (claim.cast?.lost || !this.leaseHolds(claim))) {
        this.discard(claim);
        throw new LeaseMoved(WITHHELD);
      }
      if (claim?.cast) claim.cast.published = true;
      this.post({ id: message.id, result: this.sheetResult(message, result) }, message.method);
    } catch (error) {
      if (holder.claim?.cast && !holder.claim.cast.published) this.discard(holder.claim);
      this.post({
        id: message.id,
        error: this.sheetResult(message, String(error?.message ?? error)),
        ...(error instanceof LeaseMoved ? { framesLeaseStage: error.stage } : {}),
      });
    }
  }

  shutdown() {
    if (this.closed) return;
    this.closed = true;
    this.api.debugger.onEvent.removeListener(this.onEvent);
    this.api.debugger.onDetach.removeListener(this.onDetach);
    this.api.tabs.onUpdated?.removeListener(this.onUpdated);
    this.api.tabs.onCreated?.removeListener(this.onCreated);
    this.api.tabs.onRemoved?.removeListener(this.onRemoved);
    this.api.webNavigation?.onCreatedNavigationTarget?.removeListener(this.onSource);
    for (const name of FRAME_EVENTS) this.api.webNavigation?.[name]?.removeListener(this.onFrames);
    for (const name of FRAME_LOAD_EVENTS)
      this.api.webNavigation?.[name]?.removeListener(this.onLoadProgress);
    this.api.webNavigation?.onCommitted?.removeListener(this.onCommit);
    this.api.webRequest?.onResponseStarted?.removeListener(this.onSheetResponse);
    this.api.webRequest?.onBeforeRedirect?.removeListener(this.onSheetRedirect);
    const owned = [...this.state.ownedTabs];
    for (const tabId of [...this.state.inflight.keys()]) this.drop(tabId);
    this.state.ownedTabs.clear();
    this.state.sessions.clear();
    for (const tabId of this.state.tabs.keys()) void this.debuggerGate.drop(tabId);
    this.state.tabs.clear();
    for (const tabId of owned) this.unattach(tabId).catch(() => undefined);
  }

  handle(message) {
    if (message?.privateFrames && Number.isSafeInteger(message.privateFrames.id)) {
      const { id, tabId } = message.privateFrames;
      const answer = (reply) => {
        this.replies += 1;
        this.port.postMessage({ privateFrames: { id, ...reply } });
      };
      const task = this.frames(tabId, { errors: true })
        .then(
          (result) =>
            answer(
              this.arrivals && !this.inventoryCurrent(tabId, result)
                ? { error: FRAMES_UNSETTLED }
                : { result: this.issuedReply(tabId, this.issueLease(tabId, result)) }
            ),
          () => answer({ error: FRAMES_UNSETTLED })
        )
        .catch(() => undefined);
      this.pending = Promise.all([this.pending, task]).then(() => undefined);
      return true;
    }
    if (message?.[WIRE.arrivals] && Number.isSafeInteger(message[WIRE.arrivals].id)) {
      this.arrivals = true;
      try {
        this.port.postMessage({
          [WIRE.arrivals]: { id: message[WIRE.arrivals].id, result: { arrivals: 1 } },
        });
      } catch {}
      return true;
    }
    if (message?.[WIRE.fence] && Number.isSafeInteger(message[WIRE.fence].id)) {
      const request = message[WIRE.fence];
      let reply;
      try {
        const result = this.fence(request);
        this.issue(
          request.tabId,
          this.tabState(request.tabId),
          result.framesRevision,
          result.rootLoaderId
        );
        reply = { id: request.id, result };
      } catch (error) {
        reply = { id: request.id, error: String(error?.message ?? error) };
      }
      this.replies += 1;
      try {
        this.port.postMessage({ [WIRE.fence]: reply });
      } catch {}
      return true;
    }
    if (!isCdp(message)) return false;
    if (!this.closed) {
      const serial =
        message.method === 'Target.attachToTarget' ||
        message.method === 'Target.detachFromTarget' ||
        message.method === 'Target.closeTarget' ||
        message.method === 'Target.createTarget';
      const task = serial
        ? (this.chain = this.chain.then(() => this.run(message)).catch(() => undefined))
        : this.run(message).catch(() => undefined);
      this.pending = Promise.all([this.pending, task]).then(() => undefined);
    }
    return true;
  }

  close() {
    this.shutdown();
  }

  settled() {
    return this.pending;
  }
}

export function listen(port, extensionId, api) {
  if (port.name !== 'slicc-fetch') return null;
  if (!trusted(port.sender, extensionId)) {
    port.disconnect();
    return null;
  }
  return new Connection(port, api);
}
