(() => {
  const seven = globalThis.__sliccSeven;
  delete globalThis.__sliccSeven;
  if (seven?.allowed !== true) return;
  const h = location.hostname;
  const expected = `https://${h}`;
  if (location.origin !== expected || globalThis.origin !== expected) return;

  const { port1, port2 } = new MessageChannel();
  const open = new Map();
  const pending = new Map();
  const listeners = new Set();
  const bodiless = new Set([101, 103, 204, 205, 304]);
  const modes = ['follow', 'error', 'manual'];
  const stages = ['not-dispatched', 'result-withheld'];
  let next = 0;

  function deliver(message) {
    if (typeof message.id === 'number' && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(failure(message));
      else resolve(message.result ?? {});
      return;
    }
    if (typeof message.id !== 'number' && message.error) {
      for (const { reject } of pending.values()) reject(new Error(message.error));
      pending.clear();
      return;
    }
    for (const listener of listeners) listener(message);
  }

  function failure(message) {
    const error = new Error(message.error);
    if (stages.includes(message.framesLeaseStage))
      error.framesLeaseStage = message.framesLeaseStage;
    return error;
  }

  port1.onmessage = ({ data }) => {
    if (data.privateFrames) {
      if (pending.has(data.privateFrames.id)) deliver(data.privateFrames);
      return;
    }
    if (data.cdp) {
      deliver(data.cdp);
      return;
    }
    open.get(data.id)?.(data);
  };
  postMessage({ type: 'slicc-extension:port' }, location.origin, [port2]);

  function receive(id, signal, resolve, reject) {
    let controller;
    let pulled = () => {};
    const stop = () => {
      if (open.delete(id)) port1.postMessage({ id, abort: true });
    };
    const body = new ReadableStream({
      start: (c) => {
        controller = c;
      },
      pull: () =>
        new Promise((resolve) => {
          pulled = resolve;
          if (open.has(id)) port1.postMessage({ id, read: true });
          else resolve();
        }),
      cancel: stop,
    });
    const abort = () => {
      stop();
      reject(signal.reason);
      controller.error(signal.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
    open.set(id, (message) => {
      if (message.status !== undefined) {
        const { status, statusText, headers, url, redirected } = message;
        try {
          const response = new Response(bodiless.has(status) ? null : body, {
            status,
            statusText,
            headers,
          });
          resolve(
            Object.defineProperties(response, {
              url: { value: url },
              redirected: { value: redirected },
            })
          );
        } catch (error) {
          stop();
          signal?.removeEventListener('abort', abort);
          reject(new TypeError(error.message));
        }
        return;
      }
      pulled();
      if (message.chunk) {
        controller.enqueue(new Uint8Array(message.chunk));
        return;
      }
      open.delete(id);
      signal?.removeEventListener('abort', abort);
      if (message.end) {
        controller.close();
        return;
      }
      const error = new TypeError(message.error);
      reject(error);
      controller.error(error);
    });
  }

  async function relayFetch(input, init = {}) {
    const { redirect = 'follow' } = init;
    if (!modes.includes(redirect)) {
      throw new TypeError('slicc-extension: unknown redirect mode');
    }
    init.signal?.throwIfAborted();
    const url = new URL(input, location.href).href;
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    let body;
    if (init.body != null) {
      const serialized = new Response(init.body);
      const type = serialized.headers.get('content-type');
      if (type && !headers.has('content-type')) headers.set('content-type', type);
      body = await serialized.arrayBuffer();
    }
    init.signal?.throwIfAborted();
    const id = ++next;
    return new Promise((resolve, reject) => {
      receive(id, init.signal, resolve, reject);
      port1.postMessage(
        { id, url, method, headers: [...headers], body, redirect },
        body ? [body] : []
      );
    });
  }

  function send(method, params, sessionId, lease) {
    const id = ++next;
    const command = { id, method };
    if (params !== undefined) command.params = params;
    if (sessionId !== undefined) command.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      if (lease !== undefined) {
        const framesRevision = lease?.framesRevision;
        const rootLoaderId = lease?.rootLoaderId;
        command.framesLease = {
          framesRevision: typeof framesRevision === 'number' ? framesRevision : null,
          rootLoaderId: typeof rootLoaderId === 'string' ? rootLoaderId : null,
        };
      }
      pending.set(id, { resolve, reject });
      port1.postMessage({ cdp: command });
    });
  }

  function frames(tabId) {
    const id = ++next;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      port1.postMessage({ privateFrames: { id, tabId } });
    });
  }

  function signIn({ clientId, scopes, imsEnvironment } = {}) {
    const id = ++next;
    return new Promise((resolve, reject) => {
      open.set(id, ({ token, error }) => {
        open.delete(id);
        if (token) resolve(token);
        else reject(new Error(error ?? 'slicc-extension: the sign-in failed'));
      });
      port1.postMessage({ id, signIn: { clientId, scopes, imsEnvironment } });
    });
  }

  function framebuster(url, { scope = 'tab' } = {}) {
    const id = ++next;
    const heard = new Set();
    const asked = new Map();
    let serial = 0;
    let ended;
    const closed = new Promise((resolve) => {
      ended = resolve;
    });
    const close = () => {
      if (open.has(id)) port1.postMessage({ id, framebuster: { close: true } });
      return closed;
    };
    const annotations = Object.freeze({
      on(listener) {
        heard.add(listener);
        return () => heard.delete(listener);
      },
      mode(active) {
        if (!open.has(id)) return Promise.resolve(false);
        const n = ++serial;
        return new Promise((resolve) => {
          asked.set(n, resolve);
          port1.postMessage({ id, framebuster: { annotate: { n, active: active === true } } });
        });
      },
    });
    const tell = (event) => {
      for (const listener of heard) {
        try {
          listener(event);
        } catch {}
      }
    };
    const told = (message) => {
      if (message.annotations) tell({ kind: 'batch', ...message.annotations });
      if (message.mode) tell({ kind: 'mode', active: message.mode.active === true });
      if (message.annotated) {
        asked.get(message.annotated.n)?.(message.annotated.ok === true);
        asked.delete(message.annotated.n);
      }
    };
    return new Promise((resolve, reject) => {
      let opened = false;
      open.set(id, ({ framebuster: message }) => {
        if (!message) return;
        if (typeof message.src === 'string' && !opened) {
          opened = true;
          resolve(Object.freeze({ src: message.src, closed, close, annotations }));
          return;
        }
        if (!message.closed) {
          told(message);
          return;
        }
        open.delete(id);
        for (const resolved of asked.values()) resolved(false);
        asked.clear();
        ended();
        if (!opened) reject(new Error(message.error ?? 'slicc-extension: the framebuster closed'));
      });
      port1.postMessage({ id, framebuster: { open: { url: String(url), scope } } });
    });
  }

  Object.defineProperty(globalThis, 'sliccExtension', {
    value: Object.freeze({
      version: seven.version,
      fetch: relayFetch,
      signIn,
      frames,
      framebuster: Object.freeze({ version: 2, open: framebuster }),
      cdp: Object.freeze({
        framesLease: 1,
        send,
        on(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      }),
    }),
  });
})();
