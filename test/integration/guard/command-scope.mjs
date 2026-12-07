import { listen } from '../../../extension/cdp.js';
import { backend } from '../fixtures/cdp-675-extension-backend.mjs';

const pageTab = 12;

export async function openCommandScopeReplay({ routes, destinations, forward, publish }) {
  const attached = new Map();
  let current;
  let connection;
  const observe = (message) => {
    if (!current) return;
    const session =
      message.method === 'Target.attachedToTarget'
        ? message.params?.sessionId
        : message.id === current.local
          ? message.result?.sessionId
          : undefined;
    const tabId = connection?.state.sessions.get(session)?.tabId;
    const record = attached.get(tabId);
    if (!record || record.id !== current.packet.id) return;
    publish({
      kind: message.method ? 'event' : 'reply',
      id: current.packet.id,
      session,
      generation: record.generation,
    });
  };
  const f = await backend((port, extensionId, api) => {
    const post = port.postMessage;
    port.postMessage = (message) => {
      observe(message);
      post(message);
    };
    connection = listen(port, extensionId, api);
    return connection;
  });
  const ordinary = await f.api.tabs.get(11);
  f.api.tabs.get = async (tabId) => ({ ...ordinary, id: tabId });
  const attach = f.api.debugger.attach;
  f.api.debugger.attach = async (target, version) => {
    if (target?.tabId !== pageTab || !current) return attach(target, version);
    const out = forward(current.packet);
    attached.set(pageTab, { id: current.packet.id, ...out });
  };
  const children = new Map();
  const route = (id) =>
    id === routes.browser ? undefined : id === routes.page ? f.sessionId : (children.get(id) ?? id);
  let local = 1000;
  return {
    async dispatch(packet) {
      const { method, destination } = packet;
      const sessionId = route(packet.route);
      const params =
        destination === undefined
          ? {}
          : {
              targetId: destination === destinations.page ? String(pageTab) : destination,
              flatten: true,
            };
      current = { packet, local: ++local };
      try {
        connection.handle({ id: current.local, method, params, sessionId });
        await connection.settled();
        const reply = f.messages.find((message) => message.id === current.local);
        if (reply?.error) throw new Error(reply.error);
        const record = attached.get(pageTab);
        const session = reply?.result?.sessionId;
        if (typeof session !== 'string' || record?.id !== packet.id) return reply?.result ?? {};
        if (packet.route === routes.page) children.set(routes.child, session);
        return { receipt: record.receipt, session, generation: record.generation };
      } finally {
        current = undefined;
      }
    },
    binding(session) {
      const tabId = connection.state.sessions.get(session)?.tabId;
      const record = attached.get(tabId);
      if (!record) return undefined;
      return {
        clientSession: session,
        generation: record.generation,
        level: 'page',
        backendSession: record.session,
        backendGeneration: record.generation,
      };
    },
    async close() {
      await connection.settled();
      f.close();
    },
  };
}
