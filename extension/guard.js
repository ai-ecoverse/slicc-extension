import { documentClassifier } from './init-guard.js';
import { engine } from './protected.mjs';
import { protectedRules } from './protected-rules.js';

const core = engine();
const sealedAllowed = protectedRules.sealedAllowed.filter(
  (method) => !method.startsWith('Network.') || /\.(enable|disable)$/.test(method)
);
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
  return (
    `if ((() => {try {const classify = (${documentClassifier}); const url = location.href, origin = self.origin; ` +
    `if (classify(url).protected || (typeof origin === 'string' && !/^about:/i.test(origin) && classify(origin).protected)) return true; ` +
    `const domain = document.domain; if (!domain || domain === location.hostname) return false; ` +
    `const inherited = !url || (location.protocol === 'about:' && ${JSON.stringify(protectedRules.inheriting)}.includes('about:' + location.pathname.toLowerCase())); ` +
    `const protocol = inherited || location.protocol === 'blob:' ? new URL(origin).protocol : location.protocol; return classify(protocol + '//' + domain).protected; ` +
    `} catch {throw ${JSON.stringify(failure)}}})()) throw ${JSON.stringify(rules.refusal)};\n`
  );
}

function classifyFrame(frame, contextOrigin) {
  return decisions.frameClass({
    url: frame.url ?? '',
    type: frame.type,
    securityOrigin: frame.securityOrigin,
    unreachableURL: frame.unreachableUrl,
    originRead: frame.originRead,
    contextOrigin,
  });
}

export function frameProtected(frame, contextOrigin) {
  return classifyFrame(frame, contextOrigin).protected || heldFailure(frame);
}

export const frameAccessProtected = frameProtected;

const quietNetwork = { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
export const networkResets = {
  'Network.emulateNetworkConditions': quietNetwork,
  'Network.overrideNetworkState': quietNetwork,
  'Network.emulateNetworkConditionsByRule': { offline: false, matchedNetworkConditions: [] },
};

function clearing(value, reset) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.entries(value).every(([key, item]) => Object.hasOwn(reset, key) && item === reset[key])
  );
}

export function networkSetting(method, params) {
  if (!Object.hasOwn(networkResets, method)) return false;
  if (method !== 'Network.emulateNetworkConditionsByRule')
    return !clearing(params, networkResets[method]);
  const { matchedNetworkConditions: rules, ...rest } = params ?? {};
  return !(
    clearing(rest, { offline: false, emulateOfflineServiceWorker: false }) &&
    Array.isArray(rules) &&
    rules.every(
      (rule) =>
        typeof rule?.urlPattern === 'string' &&
        clearing(rule, { ...quietNetwork, urlPattern: rule.urlPattern })
    )
  );
}

export function childFramesProtected(tree) {
  const pending = Array.isArray(tree?.childFrames) ? [...tree.childFrames] : [];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node?.frame && frameProtected(node.frame)) return true;
    if (Array.isArray(node?.childFrames)) pending.push(...node.childFrames);
  }
  return false;
}

export function frameContentProtected(frame) {
  const { protected: hidden, sealed } = classifyFrame(frame);
  return hidden || sealed || heldFailure(frame);
}

export function sealedFailedUrl(frame) {
  return frame.unreachableUrl && classifyFrame(frame).sealed ? frame.unreachableUrl : '';
}

export function originOnly(url) {
  return decisions.urlClass(url).origin ?? 'about:blank';
}

export function sealedInfo(info, failedUrl) {
  const origin = originOnly(failedUrl || info.url || '');
  return { ...info, url: origin, title: origin };
}

export function sealedMetadata(method, result, failedUrl, failedRead) {
  if (!failedUrl && !failedRead) return result;
  if (protectedRules.documentLock.projectedTreeReads.includes(method)) throw new Error(failure);
  if (method === 'Page.getNavigationHistory') {
    const entry = result.entries?.[result.currentIndex];
    if (!entry) throw new Error(failure);
    const url = originOnly(failedUrl || entry.url);
    result.entries[result.currentIndex] = {
      id: entry.id,
      transitionType: entry.transitionType,
      url,
      userTypedURL: url,
      title: '',
    };
  }
  return result;
}

export function sealedContentEvent(method) {
  return (
    protectedRules.sealedEvents.includes(method) ||
    protectedRules.sealedEvents.includes(method.split('.')[0] + '.*')
  );
}

export function sealedEventParams(method, params) {
  if (sealedContentEvent(method)) return undefined;
  if (!method.startsWith('Page.') && !method.startsWith('Network.')) return params;
  const pick = (source, keys) =>
    Object.fromEntries(
      keys.filter((key) => Object.hasOwn(source, key)).map((key) => [key, source[key]])
    );
  const urls = (source, keys) =>
    Object.fromEntries(
      keys
        .filter((key) => typeof source[key] === 'string')
        .map((key) => [key, originOnly(source[key])])
    );
  if (method === 'Network.requestWillBeSent' || method === 'Network.responseReceived') {
    const key = method === 'Network.requestWillBeSent' ? 'request' : 'response';
    const item = params[key];
    if (!item) return undefined;
    return {
      ...pick(params, [
        'requestId',
        'loaderId',
        'frameId',
        'type',
        'timestamp',
        'wallTime',
        'hasExtraInfo',
      ]),
      ...urls(params, ['documentURL']),
      [key]: { ...pick(item, ['method', 'status']), ...urls(item, ['url']), headers: {} },
    };
  }
  if (method.endsWith('ExtraInfo'))
    return { ...pick(params, ['requestId', 'statusCode']), headers: {} };
  if (method === 'Page.frameNavigated' && params.frame) {
    return {
      frame: {
        ...pick(params.frame, ['id', 'parentId', 'loaderId']),
        ...urls(params.frame, ['url', 'unreachableUrl', 'securityOrigin']),
      },
      ...pick(params, ['type']),
    };
  }
  if (method === 'Page.javascriptDialogClosed')
    return { ...pick(params, ['frameId', 'result']), userInput: '' };
  if (method === 'Page.javascriptDialogOpening')
    return {
      ...pick(params, ['type', 'frameId', 'hasBrowserHandler']),
      ...urls(params, ['url']),
      message: '',
      defaultPrompt: '',
    };
  return {
    ...pick(params, [
      'frameId',
      'parentFrameId',
      'loaderId',
      'requestId',
      'timestamp',
      'type',
      'reason',
      'canceled',
      'success',
    ]),
    ...urls(params, ['url']),
    ...(method === 'Page.lifecycleEvent' ? { name: params.name } : {}),
  };
}

export function sealedPayload(method, params, frameId, sealed, requests, setupLock) {
  const dialog =
    method === 'Page.javascriptDialogOpening' || method === 'Page.javascriptDialogClosed';
  const network = method.startsWith('Network.');
  if (!dialog && !network) return false;
  const id = params.requestId;
  const known = network && typeof id === 'string' && requests.get(id) === true;
  const ownFrame = sealed && params.frameId === frameId;
  if (network && ownFrame && typeof id === 'string') requests.set(id, true);
  return ownFrame || (known && (sealed || !setupLock));
}

export function matchingFailure(tab, failed) {
  return (
    typeof tab?.url === 'string' &&
    typeof failed === 'string' &&
    !!failed &&
    tab.url.split('#')[0] === failed.split('#')[0]
  );
}

const navigationWatches = new WeakMap();

export function errorDocuments(api) {
  if (navigationWatches.has(api)) return navigationWatches.get(api);
  const records = new Map();
  const forget = (id) => records.delete(id);
  const top = (fn) => (details) => {
    if (details.frameId === 0) fn(details);
  };
  api.webNavigation?.onBeforeNavigate?.addListener(
    top(({ tabId }) => {
      forget(tabId);
      records.set(tabId, {});
      if (records.size > 1024) forget(records.keys().next().value);
    })
  );
  api.webNavigation?.onCommitted?.addListener(top(({ tabId }) => forget(tabId)));
  api.webNavigation?.onErrorOccurred?.addListener(
    top((details) => {
      if (
        !records.has(details.tabId) ||
        details.processId !== -1 ||
        !details.documentId ||
        !details.url ||
        !decisions.url(details.url) ||
        heldFailure({ unreachableUrl: details.url })
      )
        return;
      records.set(details.tabId, { url: details.url, documentId: details.documentId });
    })
  );
  api.tabs?.onRemoved?.addListener(forget);
  const confirm = async (tabId, tab) => {
    const entry = records.get(tabId);
    if (
      !entry?.documentId ||
      !matchingFailure(tab, entry.url) ||
      heldFailure({ unreachableUrl: tab.url }) ||
      tab.pendingUrl ||
      tab.status !== 'complete'
    )
      return false;
    const frame = await api.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null);
    return (
      records.get(tabId) === entry &&
      frame?.documentId === entry.documentId &&
      frame.documentLifecycle === 'active' &&
      frame.parentFrameId === -1 &&
      frame.errorOccurred === true &&
      matchingFailure(tab, frame.url)
    );
  };
  navigationWatches.set(api, confirm);
  return confirm;
}

export function verifiedErrorRoot(tab, frame) {
  return (
    verifiedErrorDocument(tab, frame) &&
    !frameAccessProtected(frame) &&
    !heldFailure({ unreachableUrl: tab.url }) &&
    !heldFailure({ unreachableUrl: tab.pendingUrl })
  );
}

export function verifiedErrorDocument(tab, frame) {
  return (
    !!frame &&
    !frame.parentId &&
    typeof frame.id === 'string' &&
    !!frame.id &&
    typeof frame.loaderId === 'string' &&
    !!frame.loaderId &&
    frame.url === 'chrome-error://chromewebdata/' &&
    frame.securityOrigin === '://' &&
    matchingFailure(tab, frame.unreachableUrl)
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

export function lockSetup(method) {
  return (
    protectedRules.sealedAllowed.includes(method) &&
    (method === 'Target.setAutoAttach' ||
      method === 'Page.setLifecycleEventsEnabled' ||
      method.startsWith('Emulation.') ||
      (sealedSetup(method) && !method.startsWith('Fetch.')))
  );
}

export async function confirmRecovery(check, current) {
  const deadline = performance.now() + 250;
  while (current()) {
    if ((await check()) || performance.now() >= deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const projectedNetwork = new Set([
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.requestWillBeSentExtraInfo',
  'Network.responseReceivedExtraInfo',
  'Network.loadingFinished',
  'Network.loadingFailed',
]);

export function withholdSetupEvent(method, params, failedUrl, frameId, loaderId, requests) {
  if (sealedContentEvent(method)) return true;
  if (!method.startsWith('Network.')) return false;
  if (!failedUrl || !projectedNetwork.has(method) || typeof params?.requestId !== 'string')
    return true;
  if (method !== 'Network.requestWillBeSent') return !requests.get(params.requestId);
  if (
    params.type !== 'Document' ||
    !frameId ||
    params.frameId !== frameId ||
    !loaderId ||
    !params.loaderId ||
    params.loaderId === loaderId ||
    params.redirectResponse
  )
    return true;
  const url = params.request?.url;
  if (
    typeof url !== 'string' ||
    !/^https?:\/\//.test(url) ||
    guard.url(url) ||
    heldFailure({ unreachableUrl: failedUrl })
  )
    return true;
  requests.set(params.requestId, true);
  return false;
}

export function orderedSetupEvent(check, work) {
  const next = (check.delivery ?? Promise.resolve()).then(work);
  check.delivery = next.then(
    () => {},
    () => {}
  );
  return next;
}

export async function releaseSetupEvent(pending, current) {
  try {
    return (await pending) && current();
  } catch {
    return false;
  }
}

export function needsSetupHistory(tab, pageUrl, locked) {
  return (
    locked ||
    !tab ||
    tab.status !== 'complete' ||
    !/^https?:\/\//.test(pageUrl) ||
    tab.url !== pageUrl ||
    !!tab.pendingUrl ||
    decisions.url(tab.url)
  );
}

export function holdSetupEvent(method) {
  return method.startsWith('Network.') || sealedContentEvent(method) || setupDialog(method);
}

export function setupDialog(method) {
  return method === 'Page.javascriptDialogOpening' || method === 'Page.javascriptDialogClosed';
}

export function setupLocked(tab, history) {
  const url = history?.entries?.[history.currentIndex]?.url;
  return (
    !tab ||
    typeof url !== 'string' ||
    !url ||
    [tab.url, tab.pendingUrl, url].some(
      (value) => typeof value === 'string' && decisions.url(value)
    )
  );
}

export function sealedSetup(method) {
  return (
    protectedRules.sealedAllowed.includes(method) &&
    (method.endsWith('.enable') ||
      method.endsWith('.disable') ||
      method === 'Runtime.runIfWaitingForDebugger')
  );
}

export function originContentMethod(method, params) {
  return method.startsWith('Fetch.') || errorContentMethod(method, undefined, params);
}

export function errorContentMethod(method, failedUrl, params) {
  if (
    method === 'Page.addScriptToEvaluateOnNewDocument' &&
    protectedRules.sealedPreloadSources.includes(params?.source) &&
    typeof params.worldName === 'string' &&
    params.worldName.length > 0 &&
    Object.keys(params).every((key) => key === 'source' || key === 'worldName')
  )
    return false;
  if (method === 'Fetch.enable' || method === 'Fetch.disable')
    return heldFailure({ unreachableUrl: failedUrl });
  return method !== 'Page.getFrameTree' && !sealedAllowed.includes(method);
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

function authUrlCarrier(text) {
  let current = text;
  for (let round = 0; ; round += 1) {
    const lower = current.toLowerCase();
    if (['redirect_uri=', 'client_id=', '/auth/callback'].some((part) => lower.includes(part)))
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
  return authUrlCarrier(text) || (URL.canParse(text) && authUrlCarrier(new URL(text).href));
}
