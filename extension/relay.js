{
  if (typeof Uint8Array.prototype.toBase64 !== 'function') {
    Uint8Array.prototype.toBase64 = function () {
      let s = '';
      for (let i = 0; i < this.length; i++) s += String.fromCharCode(this[i]);
      return btoa(s);
    };
  }
  if (typeof Uint8Array.fromBase64 !== 'function') {
    Uint8Array.fromBase64 = function (b64) {
      const bin = atob(b64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      return arr;
    };
  }
  const allowed = globalThis.__sliccSeven?.allowed;
  delete globalThis.__sliccSeven;
  if (allowed !== true) throw 0;
  const h = location.hostname;
  const expected = `https://${h}`;
  if (location.origin !== expected || globalThis.origin !== expected) throw 0;
}
function framebuster(page, frames, id, request) {
  if (request.close) {
    frames.get(id)?.postMessage({ close: true });
    return;
  }
  if (request.annotate) {
    const { n, active } = request.annotate;
    frames.get(id)?.postMessage({ annotate: { n, active: active === true } });
    return;
  }
  if (!request.open || frames.has(id)) return;
  const worker = chrome.runtime.connect({ name: 'slicc-framebuster' });
  const ping = setInterval(() => {
    try {
      worker.postMessage({ ping: true });
    } catch {}
  }, 20000);
  const done = (error) => {
    if (!frames.delete(id)) return;
    clearInterval(ping);
    page.postMessage({ id, framebuster: { closed: true, error } });
  };
  frames.set(id, worker);
  worker.onMessage.addListener((message) => {
    if (typeof message.src === 'string') {
      page.postMessage({ id, framebuster: { src: message.src } });
      return;
    }
    if (message.annotations || message.mode || message.annotated) {
      const { annotations, mode, annotated } = message;
      page.postMessage({ id, framebuster: { annotations, mode, annotated } });
      return;
    }
    if (message.closed || message.error) done(message.error);
  });
  worker.onDisconnect.addListener(() => done());
  worker.postMessage({ open: { url: request.open.url, scope: request.open.scope } });
}

function serve(page) {
  const ASKED = {
    privateFrames: 'slicc: refused: frame list disconnected',
    privateArrivals: 'slicc: refused: arrivals disconnected',
    privateFence: 'slicc: refused: arrivals disconnected',
  };
  const PASSED = [...Object.keys(ASKED), 'privateArrival', 'privateMoved'];
  const open = new Map();
  const frames = new Map();
  let cdpPort;
  function cdpWorker() {
    if (cdpPort) return cdpPort;
    const worker = chrome.runtime.connect({ name: 'slicc-fetch' });
    cdpPort = worker;
    worker.onMessage.addListener((message) =>
      page.postMessage(PASSED.some((key) => message[key]) ? message : { cdp: message })
    );
    worker.onDisconnect.addListener(() => {
      if (cdpPort !== worker) return;
      cdpPort = undefined;
      page.postMessage({ cdp: { error: 'slicc-extension: relay disconnected' } });
    });
    return worker;
  }
  page.onmessage = ({ data }) => {
    const { id } = data;
    const asked = Object.keys(ASKED).find((key) => data[key]);
    if (asked) {
      try {
        cdpWorker().postMessage({ [asked]: data[asked] });
      } catch {
        page.postMessage({ [asked]: { id: data[asked].id, error: ASKED[asked] } });
      }
      return;
    }
    if (data.cdp) {
      try {
        cdpWorker().postMessage(data.cdp);
      } catch (error) {
        page.postMessage({ cdp: { id: data.cdp.id, error: String(error?.message ?? error) } });
      }
      return;
    }
    if (data.framebuster) {
      try {
        framebuster(page, frames, id, data.framebuster);
      } catch (error) {
        page.postMessage({
          id,
          framebuster: { closed: true, error: String(error?.message ?? error) },
        });
      }
      return;
    }
    if (data.signIn) {
      chrome.runtime.sendMessage({ type: 'slicc-sign-in', options: data.signIn }).then(
        (answer) => page.postMessage({ id, ...answer }),
        (error) => page.postMessage({ id, error: String(error?.message ?? error) })
      );
      return;
    }
    if (data.read) {
      open.get(id)?.postMessage({ read: true });
      return;
    }
    if (data.abort) {
      open.get(id)?.disconnect();
      open.delete(id);
      return;
    }
    const worker = chrome.runtime.connect({ name: 'slicc-fetch' });
    open.set(id, worker);
    worker.onMessage.addListener((message) => {
      if (message.chunk) {
        const { buffer } = Uint8Array.fromBase64(message.chunk);
        page.postMessage({ id, chunk: buffer }, [buffer]);
        return;
      }
      page.postMessage({ id, ...message });
      if (message.end || message.error) {
        open.delete(id);
        worker.disconnect();
      }
    });
    worker.onDisconnect.addListener(() => {
      if (open.delete(id)) page.postMessage({ id, error: 'slicc-extension: relay disconnected' });
    });
    const body = data.body ? new Uint8Array(data.body).toBase64() : undefined;
    worker.postMessage({
      url: data.url,
      method: data.method,
      headers: data.headers,
      body,
      redirect: data.redirect,
    });
  };
}

addEventListener('message', function take(event) {
  if (event.source !== window || event.data?.type !== 'slicc-extension:port') return;
  if (!event.ports[0]) return;
  removeEventListener('message', take);
  serve(event.ports[0]);
});
