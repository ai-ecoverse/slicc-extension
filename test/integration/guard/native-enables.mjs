import catalog from '@ai-ecoverse/slicc-browsers' with { type: 'json' };
import { cdpError } from './guard.mjs';

const rules = catalog.protectedOrigins;
const optional = new Set(
  rules.sealedEvents
    .map((event) => event.split('.')[0] + '.enable')
    .filter((method) => !rules.sealedAllowed.includes(method))
);

export function checksSubscriptions(vector) {
  return (
    vector.trigger?.some((step) => step.errorPage || step.historyLock || step.sealedAttach) === true
  );
}

async function openBlank() {
  const tab = await chrome.tabs.create({ active: false, url: 'about:blank' });
  const target = { tabId: tab.id };
  try {
    await chrome.debugger.attach(target, '1.3');
    await chrome.debugger.sendCommand(target, 'DOM.enable', {});
    return tab.id;
  } catch (error) {
    await chrome.tabs.remove(tab.id);
    throw error;
  }
}

async function enableOnBlank(tabId, method) {
  const tab = await chrome.tabs.get(tabId);
  if (tab.url !== 'about:blank' || (tab.pendingUrl && tab.pendingUrl !== 'about:blank'))
    throw new Error('native enable control lost its blank document');
  try {
    await chrome.debugger.sendCommand({ tabId }, method, {});
    return { ok: true };
  } catch (error) {
    return { ok: false, message: String(error.message ?? error), code: error.code };
  }
}

async function closeBlank(tabId) {
  await chrome.tabs.remove(tabId);
}

export async function nativeEnables(observer, invoke, log) {
  const id = await invoke(openBlank);
  const logged = new Set();
  const raw = Object.create(observer);
  raw.send = async (method, params = {}, session) => {
    if (typeof session === 'string' && optional.has(method) && Object.keys(params).length === 0) {
      const out = await invoke(enableOnBlank, id, method);
      const error = out.ok ? undefined : cdpError(out);
      const status = out.ok ? 'admitted' : (error.code ?? 'error');
      const key = method + ':' + status;
      if (!logged.has(key)) {
        logged.add(key);
        log({ method, status, source: 'chrome.debugger', document: 'fixture-blank' });
      }
      if (error) throw Object.assign(new Error(error.message), { cdp: error });
    }
    return observer.send(method, params, session);
  };
  return { raw, close: () => invoke(closeBlank, id) };
}
