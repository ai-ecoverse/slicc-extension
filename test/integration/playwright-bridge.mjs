import { once } from 'node:events';
import { WebSocketServer } from 'ws';

const CONTEXT = 'slicc-bridge-context';
const answered = new Set([
  'Network.enable',
  'Network.setCacheDisabled',
  'Network.emulateNetworkConditions',
  'Fetch.enable',
  'Fetch.disable',
  'Fetch.continueRequest',
  'Fetch.fulfillRequest',
  'Fetch.failRequest',
  'Fetch.continueWithAuth',
  'Page.enable',
  'Page.getFrameTree',
  'Runtime.enable',
]);

function withContext(message) {
  const info = message.params?.targetInfo;
  if (!info) return message;
  return {
    ...message,
    params: { ...message.params, targetInfo: { browserContextId: CONTEXT, ...info } },
  };
}

export async function playwrightBridge(seven, targetUrl) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const sockets = new Set();
  const softened = [];
  const deliver = (message) => {
    for (const socket of sockets) socket.send(JSON.stringify(withContext(message)));
  };
  await seven.expose('__sliccBridgeEvent', deliver);
  await seven.evaluate(() => {
    sliccExtension.cdp.on((message) => globalThis.__sliccBridgeEvent(JSON.stringify(message)));
    globalThis.__sliccBridgeSend = (method, params, sessionId) =>
      sliccExtension.cdp.send(method, params, sessionId).then(
        (result) => ({ result }),
        (error) => ({ error: String(error?.message ?? error) })
      );
    return true;
  });
  const call = (method, params, sessionId) =>
    seven.evaluate(
      (method, params, sessionId) =>
        globalThis.__sliccBridgeSend(method, params, sessionId ?? undefined),
      method,
      params,
      sessionId ?? null
    );
  async function root(method, params) {
    if (method === 'Browser.getVersion') return call(method, params);
    if (method === 'Target.getTargetInfo')
      return {
        result: {
          targetInfo: {
            targetId: 'browser',
            type: 'browser',
            title: '',
            url: '',
            attached: true,
            canAccessOpener: false,
          },
        },
      };
    if (method === 'Browser.setDownloadBehavior') return { result: {} };
    if (method === 'Target.setAutoAttach') {
      const listed = await call('Target.getTargets', {});
      const info = listed.result?.targetInfos?.find((entry) => entry.url === targetUrl);
      if (!info) return { error: `bridge: ${targetUrl} is not listed` };
      const attached = await call('Target.attachToTarget', {
        targetId: info.targetId,
        flatten: true,
      });
      return attached.error ? attached : { result: {} };
    }
    return { error: `bridge: ${method} is not bridged` };
  }
  async function page(method, params, sessionId) {
    const out = await call(method, params, sessionId);
    if (!out.error?.startsWith('slicc: refused') || answered.has(method)) return out;
    softened.push({ method, error: out.error });
    return { result: {} };
  }
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('message', async (data) => {
      const { id, method, params = {}, sessionId } = JSON.parse(String(data));
      const out = sessionId ? await page(method, params, sessionId) : await root(method, params);
      const reply = out.error
        ? { id, sessionId, error: { code: -32000, message: out.error } }
        : { id, sessionId, result: out.result ?? {} };
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(reply));
    });
  });
  return {
    url: `ws://127.0.0.1:${server.address().port}/devtools/browser/slicc-bridge`,
    softened,
    async close() {
      for (const socket of sockets) socket.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
