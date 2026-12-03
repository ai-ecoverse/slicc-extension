export const panelPort = 'slicc-panel';
export const leaderKey = 'slicc_leader_tab_id';
export const helloType = 'slicc-seven-panel';
export const helloWait = 20000;

export const statusText = {
  starting: 'Starting SLICC…',
  tab: 'SLICC runs in its tab. Reload that tab to use SLICC here, or open it.',
  live: '',
  disconnected: 'Disconnected from SLICC.',
};

const showTab = 'Show SLICC tab';
const actions = { tab: showTab, disconnected: 'Retry' };

export function backoff(attempt) {
  return Math.min(5000, 250 * 2 ** Math.max(0, attempt));
}

const nudging = new WeakSet();

export function nudge(iframe, frame = globalThis.requestAnimationFrame) {
  if (nudging.has(iframe)) return;
  nudging.add(iframe);
  const before = iframe.style.display;
  iframe.style.display = 'none';
  let done = false;
  const restore = () => {
    if (done) return;
    done = true;
    iframe.style.display = before;
    nudging.delete(iframe);
  };
  if (typeof frame === 'function') frame(() => frame(restore));
  setTimeout(restore, 100);
}

export function said({ origin, source, data }, url, iframe) {
  if (!url || source !== iframe.contentWindow || origin !== new URL(url).origin) return null;
  return data?.type === helloType ? data : null;
}

export function controllerOf({ connect, iframe, setStatus, wait = helloWait, later = setTimeout }) {
  let url = null;
  let live = false;
  let port = null;
  let disposed = false;
  let attempt = 0;
  let timer = null;

  const clear = () => {
    clearTimeout(timer);
    timer = null;
  };
  const waitForHello = (at) => {
    clear();
    timer = setTimeout(() => {
      if (!disposed && url === at && !live) setStatus('tab');
    }, wait);
  };
  const frame = (at) => {
    url = at;
    live = false;
    iframe.setAttribute('src', at);
    setStatus('starting');
    waitForHello(at);
  };
  const gone = () => {
    clear();
    url = null;
    live = false;
    iframe.setAttribute('src', 'about:blank');
    setStatus('disconnected');
  };

  const onMessage = (message) => {
    if (message?.kind === 'gone') {
      gone();
      return;
    }
    if (message?.kind !== 'seven' || typeof message.url !== 'string') return;
    attempt = 0;
    if (url === message.url && live) return;
    frame(message.url);
  };

  const wire = () => {
    try {
      port = connect();
    } catch {
      port = null;
      return;
    }
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(() => {
      port = null;
      if (disposed) return;
      later(() => {
        if (!disposed && port === null) wire();
      }, backoff(attempt));
      attempt += 1;
    });
    port.postMessage({ kind: 'hello' });
  };

  const post = (message) => {
    try {
      port?.postMessage(message);
    } catch {}
  };

  iframe.addEventListener('load', () => {
    if (iframe.getAttribute('src') !== 'about:blank') nudge(iframe);
  });

  wire();

  return {
    url: () => url,
    message(event) {
      if (disposed || !said(event, url, iframe)) return;
      if (event.data.role === 'follower') {
        clear();
        live = true;
        setStatus('live', 'toolbar');
        return;
      }
      live = false;
      setStatus('starting');
      waitForHello(url);
    },
    focusLeader: () => post({ kind: 'focus-leader' }),
    retry() {
      if (disposed) return;
      const old = port;
      port = null;
      try {
        old?.disconnect();
      } catch {}
      attempt = 0;
      wire();
    },
    dispose() {
      disposed = true;
      clear();
      try {
        port?.disconnect();
      } catch {}
    },
  };
}

export async function leaderInFront(api) {
  try {
    const [panel, stored] = await Promise.all([
      api.windows.getCurrent(),
      api.storage.session.get(leaderKey),
    ]);
    const id = stored[leaderKey];
    if (typeof id !== 'number') return false;
    const tab = await api.tabs.get(id);
    return tab.active === true && tab.windowId === panel.id;
  } catch {
    return false;
  }
}

export function mount(doc, api) {
  const iframe = doc.getElementById('cherry-follower');
  const status = doc.getElementById('cherry-status');
  const text = doc.getElementById('cherry-status-text');
  const action = doc.getElementById('cherry-status-action');
  let state = 'starting';
  let layout;
  let inFront = false;
  const render = () => {
    const toolbar = layout === 'toolbar' && !inFront;
    status.toggleAttribute('data-toolbar', toolbar);
    text.textContent = statusText[state];
    const label = toolbar ? showTab : actions[state];
    const shown = label && !(inFront && label === showTab) ? label : '';
    action.hidden = !shown;
    action.textContent = shown;
    status.dataset.state = state;
  };
  const setStatus = (next, nextLayout) => {
    state = next;
    layout = nextLayout;
    render();
  };
  let checks = 0;
  const checkFront = () => {
    const check = ++checks;
    void leaderInFront(api).then((front) => {
      if (check !== checks || front === inFront) return;
      inFront = front;
      render();
    });
  };
  api.tabs.onActivated.addListener(checkFront);
  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && leaderKey in changes) checkFront();
  });
  checkFront();
  const controller = controllerOf({
    connect: () => api.runtime.connect({ name: panelPort }),
    iframe,
    setStatus,
  });
  doc.defaultView.addEventListener('message', (event) => controller.message(event));
  action.addEventListener('click', () => {
    if (state === 'disconnected') controller.retry();
    else controller.focusLeader();
  });
  return controller;
}

if (globalThis.chrome?.runtime?.id && globalThis.document?.getElementById('cherry-follower')) {
  mount(document, chrome);
}
