import { frameRelay } from './cdp-frame-relay.mjs';

export async function initialNavigation(t, landing) {
  const relay = await frameRelay();
  t.after(relay.close);
  const { api } = relay.fixture;
  const cdp = relay.page.sliccExtension.cdp;
  const url = 'https://ordinary.test/doc?n=seven';
  const tabId = 12;
  let tab = { id: tabId, pendingUrl: url, status: 'loading' };
  let frame = { id: 'main', loaderId: 'initial', url: 'about:blank', securityOrigin: '://' };
  const reads = [];
  api.tabs.create = async () => tab;
  api.tabs.get = async () => tab;
  api.webNavigation.getAllFrames = async () => [
    { frameId: 0, parentFrameId: -1, documentId: frame.loaderId, url: frame.url },
  ];
  api.debugger.sendCommand = async (_source, method, params) => {
    if (method === 'Page.getFrameTree') {
      reads.push(frame.loaderId);
      return { frameTree: { frame: { ...frame } } };
    }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
    if (method === 'Runtime.evaluate' && params.expression === 'self.origin') {
      const next = landing ?? url;
      frame = {
        id: frame.id,
        loaderId: 'committed',
        url: next,
        securityOrigin: new URL(next).origin,
      };
      await api.debugger.onEvent.emit({ tabId }, 'Page.frameNavigated', { frame });
      tab = { id: tabId, url: next, status: 'complete' };
      await api.tabs.onUpdated.emit(tabId, { url: next }, tab);
      await api.debugger.onEvent.emit({ tabId }, 'Page.loadEventFired', {});
      return { result: { type: 'string', value: 'null' } };
    }
    if (method === 'Page.getNavigationHistory')
      return { currentIndex: 0, entries: [{ url: frame.url }] };
    if (method === 'DOM.getDocument') return { root: { nodeId: 1, documentURL: frame.url } };
    return {};
  };
  const { targetId } = await cdp.send('Target.createTarget', { url });
  return {
    cdp,
    reads,
    url,
    replies: relay.replies,
    attach: () => cdp.send('Target.attachToTarget', { targetId, flatten: true }),
  };
}
