import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

const answers = new Set([
  'Fetch.continueRequest',
  'Fetch.continueResponse',
  'Fetch.continueWithAuth',
  'Fetch.failRequest',
  'Fetch.fulfillRequest',
]);
const MAX_PAYLOAD = 256 * 1024 * 1024;

export function shape(text) {
  return String(text ?? '')
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S*/gi, '<url>')
    .replace(/[A-Za-z0-9_-]{20,}/g, '<id>')
    .replace(/\b[0-9A-Fa-f]{8,}\b/g, '<id>')
    .replace(/\d+/g, '#')
    .slice(0, 160);
}

function parsed(text) {
  try {
    return JSON.parse(text) ?? {};
  } catch {
    return {};
  }
}

function recording(timeline) {
  const flow = [];
  const pending = new Map();
  const own = new Set();
  const paused = new Set();
  const record = {
    flow,
    navigate: 'unsent',
    paused: 0,
    answered: 0,
    answerErrors: 0,
    foreignPaused: 0,
    closed: false,
  };
  const answering = new Set();
  return {
    record,
    own,
    outstanding: () => [...pending.values()],
    sent({ id, method, params, sessionId }) {
      if (typeof sessionId === 'string') own.add(sessionId);
      pending.set(id, method);
      flow.push(`send ${method}`);
      if (method === 'Page.navigate') {
        record.navigate = 'pending';
        timeline.mark('navigate sent');
      }
      if (answers.has(method) && paused.has(params?.requestId)) {
        record.answered += 1;
        answering.add(id);
      }
    },
    received(message) {
      if (message.id !== undefined && message.method === undefined) {
        const method = pending.get(message.id) ?? 'unknown';
        pending.delete(message.id);
        if (message.error) flow.push(`error ${method}: ${shape(message.error.message)}`);
        else flow.push(`reply ${method}`);
        if (answering.delete(message.id) && message.error) record.answerErrors += 1;
        if (method === 'Target.attachToTarget' && message.result?.sessionId)
          own.add(message.result.sessionId);
        if (method === 'Page.navigate') {
          record.navigate = message.error ? 'error' : 'replied';
          timeline.mark(`navigate ${record.navigate}`);
        }
        return;
      }
      const { method, params, sessionId } = message;
      const scope = sessionId === undefined ? 'root' : own.has(sessionId) ? 'own' : 'foreign';
      if (method === 'Target.attachedToTarget' && scope !== 'foreign' && params?.sessionId)
        own.add(params.sessionId);
      flow.push(`${scope === 'foreign' ? 'foreign' : 'event'} ${method}`);
      if (method !== 'Fetch.requestPaused') return;
      if (scope === 'foreign') {
        record.foreignPaused += 1;
        timeline.mark('foreign Fetch.requestPaused');
        return;
      }
      record.paused += 1;
      paused.add(params?.requestId);
      timeline.mark('Fetch.requestPaused');
    },
  };
}

export function timeline() {
  let started = performance.now();
  const marks = [];
  return {
    marks,
    reset() {
      started = performance.now();
      marks.length = 0;
    },
    at: () => Math.round(performance.now() - started),
    mark(what, extra) {
      const entry = { at: Math.round(performance.now() - started), what };
      if (extra !== undefined) entry.outstanding = extra;
      marks.push(entry);
      return entry;
    },
  };
}

export async function routeServer({ version, upstream, line }) {
  const id = randomUUID();
  const connections = [];
  const live = new Set();
  const requests = [];
  const sockets = new Set();
  let port;
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    if (path === '/json/version' || path === '/json/version/') {
      requests.push('version');
      const body = {
        ...version,
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/${id}`,
      };
      response
        .writeHead(200, { 'content-type': 'application/json; charset=UTF-8' })
        .end(JSON.stringify(body));
      return;
    }
    requests.push(`other ${shape(path)}`);
    response.writeHead(404).end();
  });
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PAYLOAD,
    perMessageDeflate: false,
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (request, socket, head) => {
    if (new URL(request.url, 'http://127.0.0.1').pathname !== `/devtools/browser/${id}`) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, accept);
  });
  function accept(ws) {
    const recorder = recording(line);
    connections.push(recorder.record);
    live.add(recorder);
    line.mark('connect');
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      live.delete(recorder);
      recorder.record.closed = true;
      line.mark('close');
      link.close(recorder);
    };
    const link = upstream(
      (text) => {
        recorder.received(parsed(text));
        if (ws.readyState === WebSocket.OPEN) ws.send(text);
      },
      () => ws.close()
    );
    ws.on('message', (data) => {
      const text = String(data);
      const message = parsed(text);
      recorder.sent(message);
      link.send(text, message);
    });
    ws.on('close', end);
    ws.on('error', end);
  }
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    socket: `ws://127.0.0.1:${port}/devtools/browser/${id}`,
    connections,
    requests,
    outstanding: () => [...live].flatMap((recorder) => recorder.outstanding()),
    async close() {
      for (const client of wss.clients) client.terminate();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export function chromeUpstream(url) {
  return (deliver, ended) => {
    const socket = new WebSocket(url, { maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
    const queue = [];
    socket.on('open', () => {
      for (const text of queue.splice(0)) socket.send(text);
    });
    socket.on('message', (data) => deliver(String(data)));
    socket.on('close', ended);
    socket.on('error', () => undefined);
    return {
      send(text) {
        if (socket.readyState === WebSocket.OPEN) socket.send(text);
        else queue.push(text);
      },
      close() {
        socket.close();
      },
    };
  };
}

function installRoute() {
  const cdp = globalThis.sliccExtension.cdp;
  const out = (value) => globalThis.__sliccRouteOut(JSON.stringify(value));
  cdp.on((message) => out({ text: JSON.stringify(message) }));
  globalThis.__sliccRouteIn = (tag, text) => {
    const { id, method, params, sessionId } = JSON.parse(text);
    const envelope = sessionId === undefined ? { id } : { id, sessionId };
    cdp.send(method, params, sessionId).then(
      (result) => out({ tag, text: JSON.stringify({ ...envelope, result: result ?? {} }) }),
      (error) =>
        out({
          tag,
          text: JSON.stringify({
            ...envelope,
            error: { code: -32000, message: String(error?.message ?? error) },
          }),
        })
    );
  };
  globalThis.__sliccRouteDetach = (sessionId) =>
    cdp.send('Target.detachFromTarget', { sessionId }).then(
      () => true,
      () => false
    );
  return true;
}

export async function extensionUpstream(seven, { detachOnClose = false } = {}) {
  const links = new Map();
  let tags = 0;
  await seven.expose('__sliccRouteOut', ({ tag, text }) => {
    if (tag === undefined) for (const deliver of links.values()) deliver(text);
    else links.get(tag)?.(text);
  });
  await seven.evaluate(installRoute);
  return (deliver) => {
    const tag = ++tags;
    links.set(tag, deliver);
    return {
      send(text) {
        const expression = `globalThis.__sliccRouteIn(${tag}, ${JSON.stringify(text)})`;
        void seven.send('Runtime.evaluate', { expression }).catch(() => undefined);
      },
      close(recorder) {
        links.delete(tag);
        if (!detachOnClose) return;
        for (const sessionId of recorder.own) {
          recorder.record.flow.push('bridge Target.detachFromTarget');
          const expression = `globalThis.__sliccRouteDetach(${JSON.stringify(sessionId)})`;
          void seven.send('Runtime.evaluate', { expression }).catch(() => undefined);
        }
      },
    };
  };
}
