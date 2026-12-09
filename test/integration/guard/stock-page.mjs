import { Worker } from 'node:worker_threads';

export async function connectPuppeteer({ client, targetId, leg }) {
  const worker = new Worker(new URL('./stock-page-worker.mjs', import.meta.url));
  const waiting = new Map();
  const children = new Set();
  const issues = [];
  let session;
  let sequence = 0;
  let stopped;
  let connecting = false;
  const early = [];
  let overflow = false;
  let auto = 'not sent';
  function deliver(event) {
    if (!session || (event.sessionId !== session && !children.has(event.sessionId))) return;
    if (event.method === 'Target.attachedToTarget') children.add(event.params.sessionId);
    worker.postMessage({
      event: { ...event, sessionId: event.sessionId === session ? undefined : event.sessionId },
    });
    if (event.method === 'Target.detachedFromTarget') children.delete(event.params.sessionId);
  }
  const off = client.on((event) => {
    if (!connecting) deliver(event);
    else if (early.length < 1024) early.push(event);
    else overflow = true;
  });
  async function command({ method, params, sessionId }) {
    if (method === 'attach') {
      connecting = true;
      ({ sessionId: session } = await client.send('Target.attachToTarget', {
        targetId,
        flatten: true,
      }));
      connecting = false;
      return {};
    }
    if (method === 'detach') return {};
    if (!session || (sessionId !== undefined && !children.has(sessionId)))
      throw new Error('no attached stock session');
    try {
      const result = await client.send(method, params ?? {}, sessionId ?? session);
      if (method === 'Target.setAutoAttach') auto = 'answered';
      return result;
    } catch (error) {
      const why = String(error.message ?? error);
      if (method === 'Target.setAutoAttach') auto = why;
      issues.push({ method, why });
      throw error;
    }
  }
  worker.on('message', (packet) => {
    if (packet.method) {
      if (early.length && packet.method !== 'attach') {
        if (overflow) issues.push({ method: 'event-buffer', why: 'early event buffer full' });
        for (const event of early.splice(0)) deliver(event);
      }
      command(packet).then(
        (result) => worker.postMessage({ id: packet.id, result }),
        (error) => worker.postMessage({ id: packet.id, error: String(error.message ?? error) })
      );
    } else {
      const entry = waiting.get(packet.reply);
      waiting.delete(packet.reply);
      if (packet.error) entry?.reject(new Error(packet.error));
      else entry?.resolve(packet.result);
    }
  });
  function stop(error) {
    stopped = error;
    for (const entry of waiting.values()) entry.reject(error);
    waiting.clear();
  }
  worker.on('error', stop);
  worker.on('exit', () => stop(new Error('stock worker exited')));
  function call(op, value) {
    if (stopped) return Promise.reject(stopped);
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      worker.postMessage({ id, op, value });
    });
  }
  async function close() {
    try {
      await call('close');
    } finally {
      off();
      await worker.terminate();
      if (session)
        await client.send('Target.detachFromTarget', { sessionId: session }).catch(() => undefined);
      console.log(
        'stock-page-attach',
        JSON.stringify({ leg, transport: client.transport ?? 'raw', auto, issues })
      );
    }
  }
  try {
    await call('connect');
    return {
      page: {
        goto: (url) => call('goto', url),
        evaluate: (fn, ...args) => call('evaluate', { source: String(fn), args }),
      },
      screens: () => call('screens'),
      clean: async () => {
        const errors = await call('clean');
        if (errors.length) console.log('stock-unhandled', JSON.stringify({ leg, errors }));
        return !overflow && !errors.length;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
