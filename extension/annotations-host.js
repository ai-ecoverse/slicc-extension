import { accept, editor, api as pageApi } from './annotations.js';
import { framed, zoned } from './framebuster.js';
import { frameContentProtected } from './guard.js';

const key = 'slicc-framebuster';
export const annotationsType = 'slicc-annotations';
export const kept = 200;

function directive(url) {
  if (typeof url !== 'string') return -1;
  const hash = url.indexOf('#');
  return hash < 0 ? -1 : url.indexOf(':~:', hash);
}

export function tokenOf(url) {
  const at = directive(url);
  if (at < 0) return undefined;
  const mark = url
    .slice(at + 3)
    .split('&')
    .find((part) => part.startsWith(`${key}=`));
  return mark?.slice(key.length + 1);
}

export function shown(url) {
  const at = directive(url);
  if (at < 0) return url;
  const rest = url
    .slice(at + 3)
    .split('&')
    .filter((part) => !part.startsWith(`${key}=`));
  const head = url.slice(0, at);
  if (rest.length > 0) return `${head}:~:${rest.join('&')}`;
  return head.endsWith('#') ? head.slice(0, -1) : head;
}

export function ordinaryDocument(url) {
  try {
    if (zoned(framed(url).hostname)) return false;
  } catch {
    return false;
  }
  return !frameContentProtected({ url });
}

export function toggle(channel, active) {
  document.dispatchEvent(
    new CustomEvent(`${channel}:toggle`, { detail: JSON.stringify({ active }) })
  );
}

function ids(payload) {
  return Array.isArray(payload.ids) ? payload.ids.filter((id) => typeof id === 'string') : [];
}

export function annotationsHost(api) {
  const registrations = new Set();

  async function inject(registration, documentId) {
    const channel = `slicc-annotations-${crypto.randomUUID()}`;
    registration.channel = channel;
    registration.injected = documentId;
    const target = { tabId: registration.tabId, documentIds: [documentId] };
    try {
      await api.scripting.executeScript({
        target,
        world: 'MAIN',
        injectImmediately: true,
        func: pageApi,
        args: [channel],
      });
      await api.scripting.executeScript({
        target,
        world: 'ISOLATED',
        injectImmediately: true,
        func: editor,
        args: [channel],
      });
    } catch {}
  }

  function bound(details) {
    if (details.frameId === 0 || typeof details.frameId !== 'number') return undefined;
    for (const registration of registrations) {
      if (registration.tabId !== details.tabId) continue;
      if (registration.frameId === details.frameId) return registration;
      if (registration.frameId === undefined && tokenOf(details.url) === registration.token) {
        registration.frameId = details.frameId;
        return registration;
      }
    }
    return undefined;
  }

  function committed(details) {
    const registration = bound(details);
    if (!registration) return;
    registration.injected = undefined;
    registration.channel = undefined;
    registration.url = shown(details.url);
    if (ordinaryDocument(details.url) && typeof details.documentId === 'string')
      void inject(registration, details.documentId);
  }

  function batch(registration, payload) {
    const origin = new URL(registration.url).origin;
    const annotations = [];
    for (const id of ids(payload)) {
      const annotation = registration.stored.get(id);
      if (!annotation) continue;
      registration.stored.delete(id);
      annotations.push({ ...annotation, status: 'sent', origin });
    }
    if (annotations.length === 0) return;
    registration.post({
      annotations: { documents: [{ url: registration.url, origin }], annotations },
    });
  }

  function receive(registration, payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.type === 'annotation') {
      const annotation = accept(payload.annotation);
      if (!annotation) return;
      registration.stored.delete(annotation.id);
      registration.stored.set(annotation.id, { ...annotation, url: shown(annotation.url) });
      if (registration.stored.size > kept)
        registration.stored.delete(registration.stored.keys().next().value);
      return;
    }
    if (payload.type === 'discard') {
      for (const id of ids(payload)) registration.stored.delete(id);
      return;
    }
    if (payload.type === 'submit') {
      batch(registration, payload);
      return;
    }
    if (payload.type === 'mode') registration.post({ mode: { active: payload.active === true } });
  }

  function message(message, sender) {
    if (message?.type !== annotationsType || sender?.id !== api.runtime.id) return false;
    for (const registration of registrations) {
      if (
        registration.injected !== undefined &&
        registration.tabId === sender.tab?.id &&
        registration.frameId === sender.frameId &&
        registration.injected === sender.documentId &&
        registration.channel === message.channel
      ) {
        receive(registration, message.payload);
        break;
      }
    }
    return false;
  }

  api.webNavigation.onBeforeNavigate.addListener((details) => {
    bound(details);
  });
  api.webNavigation.onCommitted.addListener(committed);
  api.runtime.onMessage.addListener(message);

  return {
    register(tabId, token, post) {
      const registration = {
        tabId,
        token,
        post,
        frameId: undefined,
        injected: undefined,
        channel: undefined,
        url: '',
        stored: new Map(),
      };
      registrations.add(registration);
      return {
        release: () => registrations.delete(registration),
        async mode(active) {
          const { injected, channel } = registration;
          if (!registrations.has(registration) || injected === undefined) return false;
          try {
            await api.scripting.executeScript({
              target: { tabId, documentIds: [injected] },
              world: 'ISOLATED',
              func: toggle,
              args: [channel, active === true],
            });
            return true;
          } catch {
            return false;
          }
        },
      };
    },
  };
}
