import { append, described, openIntegrity, sha256, treeOf, withWriter } from './sw/integrity.js';
import { kernelPort, loopback, Unreachable } from './sw/loopback.js';
import { joined, opfsReader } from './sw/opfs.js';
import { createResolver, NODE_STUBS } from './sw/resolve.js';
import { route, supportPath } from './sw/routes.js';
import { ASSETS, EXPORTER, retired } from './sw/six.js';
import { nodeStub } from './sw/stubs.js';
import { transform } from './sw/transform.js';

import { BROWSERS, freshPin, releaseLock } from './sw/lock.js';
import { ranged } from './sw/range.js';
import { AGENT, agentRefused, MCP_CALLBACK } from './sw/seven-agent.js';
import { onSite, validPolicy } from './sw/seven-rule.js';

const types = {
  css: 'text/css; charset=utf-8',
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  cjs: 'text/javascript; charset=utf-8',
  ts: 'text/javascript; charset=utf-8',
  mts: 'text/javascript; charset=utf-8',
  cts: 'text/javascript; charset=utf-8',
  json: 'application/json',
  wasm: 'application/wasm',
};

const isolation = {
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'require-corp',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "frame-ancestors 'self'",
  'x-frame-options': 'SAMEORIGIN',
};

const script = /\.[cm]?[jt]s$/;
const inert = {
  ...Object.fromEntries(
    ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts'].map((extension) => [
      extension,
      'text/plain; charset=utf-8',
    ])
  ),
  wasm: 'application/octet-stream',
};
const sandbox = {
  'content-security-policy':
    "sandbox allow-scripts allow-forms allow-popups allow-modals; frame-ancestors 'self'",
  'x-content-type-options': 'nosniff',
  'cross-origin-resource-policy': 'same-origin',
};
const code = new Set([
  'script',
  'worker',
  'sharedworker',
  'serviceworker',
  'audioworklet',
  'paintworklet',
  'xslt',
]);
const RUNTIMES = '/opt/slicc/runtimes/';
const live = ['/os/', '/node_modules/', '/opt/agent/', RUNTIMES];
const PANEL_PAGE = '/os/index.html';
const PANEL_FRAME = {
  'content-security-policy':
    "frame-ancestors 'self' chrome-extension://akjjllgokmbgpbdbmafpiefnhidlmbgf",
};
const framing = (at) => (at === PANEL_PAGE ? PANEL_FRAME : {});
const SCOPE = new URL(self.registration.scope).pathname;
const BIOS = `/${new URL('./', self.location).pathname.slice(SCOPE.length)}`;
const BIOS_URL = new URL('./', self.location).href;
const SHARED = BIOS !== '/';
const own = new Set(
  ['', 'index.html', 'bios.js', 'bios.css', 'installer.js', 'sw.js', 'manifest.json'].map(
    (name) => `${BIOS}${name}`
  )
);
const ownDirs = [
  ...['sw/', 'seed/', 'packages/', 'icons/'].map((dir) => `${BIOS}${dir}`),
  '/fonts/',
];
const passed = new Set(SHARED ? ['/auth/callback', EXPORTER] : []);
const passedDirs = [supportPath(BIOS_URL), ...(SHARED ? [ASSETS] : [])];
const redirects = new Map([
  ['/os/manifest.json', 'manifest.json'],
  ['/os/favicon.svg', 'icons/favicon.svg'],
]);

function kind(path) {
  if (own.has(path) || ownDirs.some((dir) => path.startsWith(dir))) return 'bios';
  if (path.startsWith(NODE_STUBS)) return 'stub';
  return live.some((dir) => path.startsWith(dir)) ? 'live' : 'sandboxed';
}
const markers = {
  base: ['/var/lib/slicc/pnpm-lock.yaml', '/node_modules/.modules.yaml'],
  agent: ['/var/lib/slicc/agent/pnpm-lock.yaml', '/opt/agent/node_modules/.modules.yaml'],
  runtimes: [`${RUNTIMES}pnpm-lock.yaml`, `${RUNTIMES}node_modules/.modules.yaml`],
};

const read = opfsReader();

class Changed extends Error {
  constructor(path, what, hashes = {}) {
    super(`sw: ${path} ${what}`);
    this.path = path;
    this.hashes = hashes;
    this.recorded = what.endsWith('installed it');
  }
}

let ledger;
const trusted = new Set();
const HEAL_GAP = 60000;
const STATUS = '/__slicc/integrity';
const CLIENTS = '/__slicc/clients';
const healed = new Map();

function integrity() {
  ledger ??= openIntegrity();
  ledger.catch(() => {
    ledger = null;
  });
  return ledger;
}

async function checked(path, file) {
  const tree = treeOf(path);
  if (!tree) return file;
  const key = `${path}\n${file.size}\n${file.lastModified}`;
  if (trusted.has(key)) return file;
  const record = await withWriter(async () => {
    const store = await integrity();
    if (!(await store.generation(tree))) throw new Changed(path, "isn't verified yet");
    return store.lookup(path);
  });
  const bytes = await file.arrayBuffer();
  const actual = await sha256(bytes);
  if (record?.size !== bytes.byteLength || record.sha256 !== actual) {
    throw new Changed(path, 'was changed after seven installed it', {
      expected: record?.sha256 ?? null,
      actual,
    });
  }
  trusted.add(key);
  return new File([bytes], file.name, { lastModified: file.lastModified });
}

async function missing(path) {
  const record = treeOf(path) && (await withWriter(async () => (await integrity()).lookup(path)));
  if (record) {
    throw new Changed(path, 'was removed after seven installed it', {
      expected: record.sha256,
      actual: null,
    });
  }
}

async function updating() {
  const { held = [] } = (await navigator.locks?.query()) ?? {};
  return held.some(({ name }) => name === 'slicc-packages');
}

async function heal(scope, path) {
  if (Date.now() - (healed.get(path) ?? 0) < HEAL_GAP) return;
  healed.set(path, Date.now());
  const windows = await self.clients.matchAll({ type: 'window' });
  for (const client of windows) {
    const { pathname, hash } = new URL(client.url);
    if (pathname === `${scope}os/` || pathname === `${scope}os/index.html`) {
      client.navigate(`${BIOS_URL}${hash}`).catch(() => {});
    }
  }
}

async function census(request, asker) {
  const denied = () => failed(403, 'sw: the storage census needs a controlled seven window');
  if (
    request.method !== 'GET' ||
    request.mode === 'navigate' ||
    request.destination !== '' ||
    !asker
  )
    return denied();
  const controlled = await self.clients.matchAll({ type: 'window' });
  const os = new URL('os/', self.registration.scope);
  if (
    !controlled.some(({ id, type, url }) => {
      if (id !== asker || type !== 'window' || !URL.canParse(url)) return false;
      const page = new URL(url);
      return (
        page.origin === os.origin &&
        (page.pathname === os.pathname || page.pathname === os.pathname + 'index.html')
      );
    })
  )
    return denied();
  const all = await self.clients.matchAll({ includeUncontrolled: true, type: 'all' });
  const quiet = new Set([
    new URL('installer.js', BIOS_URL).href,
    new URL('os/switchboard-worker.js', self.registration.scope).href,
  ]);
  let windows = 0;
  let shared = 0;
  for (const { id, type, url } of all) {
    if (id === asker) continue;
    if (type === 'window') windows += 1;
    else if (type === 'sharedworker' && !quiet.has(url.split(/[?#]/)[0])) shared += 1;
  }
  return respond(JSON.stringify({ windows, shared }), types.json, 'sw');
}

async function stop(path) {
  const windows = await self.clients.matchAll({ type: 'window' });
  for (const client of windows) client.postMessage({ integrity: { stopped: path } });
}

async function refuse(error, request, scope) {
  if (!(error instanceof Changed)) throw error;
  if (await updating()) return failed(503, `sw: seven is updating ${error.path}, try again`);
  if (error.recorded) {
    const { fresh, stopped } = await withWriter(async () => {
      const result = await (await integrity()).tamper(error.path, error.hashes);
      if (result.fresh)
        await append(
          navigator.storage.getDirectory(),
          described(result.entry, result.stopped ? 'stopped' : 'changed')
        );
      return result;
    });
    if (stopped) {
      if (fresh) await stop(error.path);
      return failed(500, `sw: ${error.path} keeps changing, so seven stopped restoring it`);
    }
  }
  if (request.mode === 'navigate') return Response.redirect(BIOS_URL, 302);
  await heal(scope, error.path);
  return failed(500, error.message);
}

const opfs = {
  readText: async (path) => {
    let file;
    try {
      file = await read(path);
    } catch {
      await missing(path);
      return undefined;
    }
    return (await checked(path, file)).text();
  },
  isFile: (path) =>
    read(path).then(
      () => true,
      () => false
    ),
};

const stamps = { base: null, agent: null, runtimes: null };
const resolvers = { base: null, agent: null, runtimes: null };
const transformed = new Map();

const currentResolvers = joined(freshResolvers);

async function stamp(list) {
  const times = await Promise.all(
    list.map((marker) =>
      read(marker).then(
        (file) => file.lastModified,
        () => 0
      )
    )
  );
  return times.join(':');
}

async function freshResolvers() {
  const [base, agent, runtimes] = await Promise.all(
    [markers.base, markers.agent, markers.runtimes].map(stamp)
  );
  if (base !== stamps.base) {
    resolvers.base = createResolver(opfs);
    resolvers.agent = createResolver(opfs);
    resolvers.runtimes = createResolver(opfs);
    transformed.clear();
  } else {
    if (agent !== stamps.agent) {
      resolvers.agent = createResolver(opfs);
      for (const key of transformed.keys()) if (key.startsWith(AGENT)) transformed.delete(key);
    }
    if (runtimes !== stamps.runtimes) {
      resolvers.runtimes = createResolver(opfs);
      for (const key of transformed.keys()) if (key.startsWith(RUNTIMES)) transformed.delete(key);
    }
  }
  Object.assign(stamps, { base, agent, runtimes });
  return resolvers;
}

async function rewrite(path, file, base, run) {
  const tree = path.startsWith(AGENT) ? 'agent' : path.startsWith(RUNTIMES) ? 'runtimes' : 'base';
  const resolve = (await currentResolvers())[tree];
  const query = run ? `?run=${encodeURIComponent(run)}` : '';
  const key = `${path}${query}`;
  const cached = transformed.get(key);
  const source = tree === 'runtimes' ? await file.text() : null;
  const same = source === null ? cached?.stamp === file.lastModified : cached?.source === source;
  if (same) return { text: cached.text, timing: CACHED };
  const suffix = (target) => (target.startsWith(AGENT) ? query : '');
  const started = performance.now();
  const text = await transform(path, source ?? (await file.text()), {
    resolve,
    base,
    suffix,
    commonJs: tree !== 'runtimes',
  });
  transformed.set(key, { stamp: file.lastModified, source, text });
  return { text, timing: `transform;dur=${(performance.now() - started).toFixed(1)}` };
}

const CACHED = 'transform;desc="cached"';

const UNKEPT = { 'cache-control': 'no-store', 'permissions-policy': 'unload=(self)' };

const unkept = (type) => (type === types.html ? UNKEPT : {});

function respond(body, type, origin, status = 200, extra = {}) {
  const headers = { ...isolation, 'content-type': type, 'x-served-from': origin };
  return new Response(body, { status, headers: { ...headers, ...unkept(type), ...extra } });
}

function unkeptDocument(response, request) {
  if (request.destination !== 'document' || response.type === 'opaqueredirect') return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(UNKEPT)) headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const PATIENCE = 30000;
const OFFLINE = { 'x-sw-failed': 'network' };

class Unfetched extends Error {}

function failed(status, text, extra = {}) {
  return respond(`${text}\n`, 'text/plain; charset=utf-8', 'sw', status, extra);
}

function sandboxed(body, type, status = 200) {
  return new Response(body, {
    status,
    headers: { ...sandbox, ...unkept(type), 'content-type': type, 'x-served-from': 'opfs' },
  });
}

function deadline(text) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(text)), PATIENCE);
  });
  return { late, clear: () => clearTimeout(timer) };
}

const streaming = new Set();
const RETIRE = 5000;
const LOOK = 1000;
let retiring = null;
let held = { worker: null, since: 0 };

function retire(after) {
  const { waiting } = self.registration;
  if (!waiting) return;
  if (held.worker !== waiting) held = { worker: waiting, since: Date.now() };
  const left = [...streaming].filter((open) => !open.ended && open.kept !== held.worker);
  if (retiring !== null || !left.length) return;
  const oldest = Math.min(...left.map(({ since }) => since));
  const due = after ?? Math.max(held.since, oldest) + RETIRE - Date.now();
  retiring = setTimeout(
    () => {
      retiring = null;
      const now = Date.now();
      const waited = self.registration.waiting === held.worker && now - held.since >= RETIRE;
      const old = waited ? [...streaming].filter((open) => now - open.since >= RETIRE) : [];
      const idle = old.filter((open) => !open.pulling && open.kept !== held.worker);
      for (const open of idle)
        if (open.seen?.worker === held.worker && open.seen.pulls === open.pulls)
          open.kept = held.worker;
        else open.seen = { worker: held.worker, pulls: open.pulls };
      const unread = [...streaming].some((open) => !open.pulling && now - open.pulled >= RETIRE);
      if (unread) return retire(RETIRE);
      for (const open of old) if (open.pulling) open.end();
      retire(idle.some((open) => open.kept !== held.worker) ? LOOK : undefined);
    },
    Math.max(due, 0)
  );
}

function watched(response, request, controller, client) {
  if (!response.body) return response;
  const { origin, pathname } = new URL(request.url);
  const since = Date.now();
  const open = {
    client,
    url: `${origin}${pathname}`,
    since,
    pulled: since,
    pulls: 0,
    ended: false,
  };
  const events = /^text\/event-stream\b/i.test(response.headers.get('content-type') ?? '');
  const ended = new Promise((_, reject) => {
    open.end = () => {
      open.ended = true;
      reject(new Error(`sw: seven updated, so ${pathname} stopped`));
    };
  });
  ended.catch(() => {});
  const reader = response.body.getReader();
  streaming.add(open);
  retire();
  const source = {
    async pull(stream) {
      const idle = deadline(`sw: no data for ${pathname} in ${PATIENCE / 1000} s`);
      open.pulling = true;
      try {
        const { done, value } = await Promise.race([ended, reader.read(), idle.late]);
        if (done) {
          streaming.delete(open);
          stream.close();
        } else stream.enqueue(value);
      } catch (error) {
        streaming.delete(open);
        controller.abort();
        reader.cancel(error).catch(() => {});
        if (events && open.ended) stream.close();
        else stream.error(error);
      } finally {
        open.pulling = false;
        open.pulled = Date.now();
        open.pulls += 1;
        idle.clear();
      }
    },
    cancel: (reason) => {
      streaming.delete(open);
      return reader.cancel(reason);
    },
  };
  const body = new ReadableStream(source, { highWaterMark: 0 });
  return new Response(body, response);
}

function streamsOf(client) {
  const now = Date.now();
  return [...streaming]
    .filter((open) => open.client === client)
    .map(({ url, since }) => ({ url, age: now - since }));
}

function answer(request, work, from = '') {
  const { pathname } = new URL(request.url);
  const controller = new AbortController();
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(failed(504, `sw: no answer${from} for ${pathname} in ${PATIENCE / 1000} s`));
    }, PATIENCE);
  });
  const served = work(request, controller).catch((error) =>
    error instanceof Unreachable
      ? failed(502, `sw: ${error.message}`)
      : failed(
          502,
          `sw: ${pathname} failed: ${error.message}`,
          error instanceof Unfetched ? OFFLINE : {}
        )
  );
  return Promise.race([served, late]).finally(() => clearTimeout(timer));
}

async function kernel(request, controller, port, clientId) {
  const response = await loopback(request, port, {
    clients: self.clients,
    clientId,
    scope: new URL(self.registration.scope).pathname,
    origin: self.location.origin,
  });
  if (controller.signal.aborted) {
    await response.body?.cancel();
    return response;
  }
  return watched(response, request, controller, clientId);
}

const aliases = new Map([
  ...(SHARED ? [] : [['/auth/callback', '/os/callback.html']]),
  [MCP_CALLBACK, '/opt/agent/node_modules/@ai-ecoverse/slicc-agent/dist/oauth/mcp-callback.html'],
  ['/oauth/adobe-callback', '/os/callback.html'],
]);

const CATALOG = `/${BROWSERS}/catalog.json`;
const lock = onSite(self.location) ? releaseLock(self.location.href) : null;
const FIRST_POLICY_RETRY = 30_000;
const LATER_POLICY_RETRY = 120_000;
let catalogMemo;
let policyRetry;

async function policyState() {
  const last = await lock.validatedPin();
  if (!last) return null;
  const store = await integrity();
  const [source, record] = await store.provenance(BROWSERS, CATALOG);
  if (!source?.integrity || record?.source !== BROWSERS) return null;
  return { last, installed: source.integrity, record, store };
}

async function verifyCatalog(record) {
  const file = await read(CATALOG).catch(() => null);
  const buffer = await file?.arrayBuffer().catch(() => null);
  if (!buffer) {
    catalogMemo = undefined;
    return null;
  }
  const bytes = new Uint8Array(buffer);
  const previous = catalogMemo;
  if (
    previous?.name === file.name &&
    previous.modified === file.lastModified &&
    previous.digest === record.sha256 &&
    previous.bytes.length === bytes.length &&
    record.size === bytes.length &&
    bytes.every((byte, index) => byte === previous.bytes[index])
  )
    return previous;
  catalogMemo = undefined;
  const actual = await sha256(buffer);
  if (record.size !== bytes.length || record.sha256 !== actual) return { changed: actual };
  const { seven } = JSON.parse(new TextDecoder().decode(bytes));
  catalogMemo = { name: file.name, modified: file.lastModified, digest: actual, bytes, seven };
  return catalogMemo;
}

async function refreshPolicy() {
  const state = await policyState();
  if (!state) return null;
  const { last, installed, record, store } = state;
  const verified = await verifyCatalog(record);
  if (!verified) return null;
  if (verified.changed) {
    await store.tamper(CATALOG, { expected: record.sha256, actual: verified.changed });
    return null;
  }
  if (installed === last.pin) return verified.seven;
  if (!validPolicy(verified.seven)) return null;
  const retry = policyRetry?.installed === installed ? policyRetry : null;
  if (retry && Date.now() < retry.until) return null;
  const pin = await freshPin(self.location.href).catch(() => null);
  if (pin !== installed) {
    policyRetry = {
      installed,
      until: Date.now() + (retry ? LATER_POLICY_RETRY : FIRST_POLICY_RETRY),
    };
    return null;
  }
  await last.remember(installed);
  policyRetry = undefined;
  return verified.seven;
}

const recheckPolicy = joined(() =>
  withWriter(() =>
    navigator.locks.request(
      'slicc-packages',
      { mode: 'shared', signal: AbortSignal.timeout(PATIENCE) },
      refreshPolicy
    )
  )
);

async function readPolicy() {
  const state = await withWriter(policyState);
  if (!state) return null;
  if (policyRetry?.installed !== state.installed) policyRetry = undefined;
  if (state.installed === state.last.pin) {
    const verified = await verifyCatalog(state.record);
    if (verified && !verified.changed) return verified.seven;
  }
  return recheckPolicy();
}

const passes = (asked) => passed.has(asked) || passedDirs.some((dir) => asked.startsWith(dir));

const toOs = async (asked, request) =>
  SHARED && asked === '/' && request.mode === 'navigate' && retired(self.cookieStore);

async function absent({ served, path, at, request, scope, network }) {
  if (path.startsWith(RUNTIMES)) return failed(404, `sw: ${path} isn't installed`);
  const gone =
    served === 'live'
      ? await missing(at).then(
          () => null,
          (error) => error
        )
      : null;
  return gone ? refuse(gone, request, scope) : network();
}

function plainFile(request, path, at, file, type) {
  if (!path.startsWith(RUNTIMES)) return respond(file, type, 'opfs', 200, framing(at));
  const { status, body, headers } = ranged(request, file);
  return respond(body, type, 'opfs', status, headers);
}

async function serve(request, controller, asker, resulting) {
  const client = asker || resulting;
  const scope = new URL(self.registration.scope).pathname;
  const url = new URL(request.url);
  const asked = `/${url.pathname.slice(scope.length)}`;
  const path = aliases.get(asked) ?? asked;
  if (path === CLIENTS) return census(request, asker);
  const base = scope.replace(/\/$/, '');
  const network = async () => {
    const response = await fetch(request, { signal: controller.signal }).catch((error) => {
      throw new Unfetched(error.message);
    });
    return watched(response, request, controller, client);
  };
  const refusal = await agentRefused(asked, self.location, readPolicy);
  if (refusal) return failed(refusal.status, refusal.text);
  if (passes(asked)) return network();
  if (await toOs(asked, request)) {
    return Response.redirect(new URL('os/', self.registration.scope).href, 302);
  }
  if (redirects.has(asked)) return Response.redirect(`${BIOS_URL}${redirects.get(asked)}`, 302);
  const served = kind(path);
  if (served === 'bios') return unkeptDocument(await network(), request);
  if (path === STATUS) {
    return respond(
      JSON.stringify(await withWriter(async () => (await integrity()).status())),
      types.json,
      'sw'
    );
  }
  if (served === 'stub') {
    const name = path.slice(NODE_STUBS.length).replace(/\.js$/, '');
    const wanted = url.searchParams.get('names')?.split(',') ?? [];
    return respond(nodeStub(name, wanted), types.js, 'stub');
  }
  const notCode = () =>
    sandboxed(`sw: ${path} is not served as code\n`, 'text/plain; charset=utf-8', 403);
  const asCode = served === 'sandboxed' && code.has(request.destination);
  if (asCode && !SHARED) return notCode();
  const at = path.endsWith('/') ? `${path}index.html` : path;
  let file;
  try {
    file = await read(path);
  } catch {
    return absent({ served, path, at, request, scope, network });
  }
  const extension = file.name.split('.').pop();
  if (asCode) return notCode();
  if (served === 'sandboxed') {
    return sandboxed(file, inert[extension] ?? types[extension] ?? 'application/octet-stream');
  }
  const type = types[extension] ?? 'application/octet-stream';
  try {
    file = await checked(at, file);
    if (!script.test(file.name)) return plainFile(request, path, at, file, type);
    const run = path.startsWith(AGENT) ? url.searchParams.get('run') : null;
    const { text, timing } = await rewrite(path, file, base, run);
    return respond(text, type, 'opfs', 200, { 'server-timing': timing });
  } catch (error) {
    return refuse(error, request, scope);
  }
}

function servable(request) {
  const { scope } = self.registration;
  if (!request.url.startsWith(scope)) return false;
  if (request.method === 'GET') return true;
  const asked = `/${new URL(request.url).pathname.slice(new URL(scope).pathname.length)}`;
  return request.method === 'HEAD' && asked.startsWith(RUNTIMES);
}

self.addEventListener('install', (event) => route(event, self.registration.scope, BIOS_URL));
self.addEventListener('install', (event) => {
  event.waitUntil(Promise.resolve(lock?.install()).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(Promise.resolve(lock?.activate()).then(() => self.clients.claim()));
});
self.registration.addEventListener('updatefound', () =>
  self.registration.installing?.addEventListener('statechange', () => retire())
);
self.addEventListener('fetch', (event) => {
  const { request, clientId } = event;
  const port = kernelPort(request.url);
  if (port) {
    event.respondWith(
      answer(
        request,
        (asked, controller) => kernel(asked, controller, port, clientId),
        ` from kernel port ${port}`
      )
    );
  } else if (servable(request)) {
    event.respondWith(
      answer(request, (asked, controller) =>
        serve(asked, controller, clientId, event.resultingClientId)
      )
    );
  }
});
async function prune() {
  for (const open of [...streaming]) {
    if (open.client && !(await self.clients.get(open.client))) streaming.delete(open);
  }
}

self.addEventListener('message', (event) => {
  const { data, source } = event;
  if (data?.activate === 'now' && Object.keys(data).length === 1 && source?.type === 'window') {
    self.skipWaiting();
    return;
  }
  if (data?.streams !== 'mine' || !source) return;
  retire();
  event.waitUntil(prune().then(() => source.postMessage({ streams: streamsOf(source.id) })));
});
