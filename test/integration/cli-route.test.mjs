import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { WebSocket } from 'ws';
import { chromeUpstream, extensionUpstream, routeServer, shape, timeline } from './cdp-route.mjs';
import { launch } from './chrome.mjs';

const CLI = {
  url: 'https://github.com/ai-ecoverse/slicc-cdp/releases/download/v2.16.3/playwright-cli-linux-amd64',
  sha256: '6e6c9a7f8a03f2801ab2fd548db29b4501d2e4faf421c55ba95abc0fedbb86fb',
};
const releases = {
  '7.21.0': {
    url: 'https://github.com/ai-ecoverse/slicc-extension/releases/download/v7.21.0/slicc-extension.zip',
    sha256: 'bb873c171a7f50f09e5e0fdedb67d0859dc5bd1cc212b09dfd0f73914b367fbc',
  },
  '7.19.1': {
    url: 'https://github.com/ai-ecoverse/slicc-extension/releases/download/v7.19.1/slicc-extension.zip',
    sha256: '6aa67f95f354eb03187ebdf8894fa6dc8d505c4926340e1b67171d63386839aa',
  },
};
const TITLE = 'Ordinary navigation fixture';
const WINDOW = 10000;
const AFTER = 3000;
const entry = 'https://seven.sliccy.ai/';
const runnable = process.platform === 'linux' && process.arch === 'x64';
const skip = runnable ? false : 'the released playwright-cli asset under test is linux x64';
const scratch = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fresh(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

async function download({ url, sha256 }, name) {
  const dir = await fresh('slicc-cli-route-download-');
  const response = await fetch(url);
  assert.ok(response.ok, `download ${name}: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    sha256,
    `${name} is the pinned one`
  );
  const path = join(dir, name);
  await writeFile(path, bytes, { mode: 0o600 });
  return path;
}

async function unpacked(version) {
  const zip = await download(releases[version], `slicc-extension-${version}.zip`);
  const dir = await fresh('slicc-cli-route-release-');
  execFileSync('unzip', ['-q', zip, '-d', dir]);
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, version, `the ${version} zip carries ${version}`);
  return dir;
}

async function replaceWith(dir, source) {
  for (const name of await readdir(dir)) await rm(join(dir, name), { recursive: true });
  await cp(source, dir, { recursive: true, filter: (path) => !path.includes('_metadata') });
}

const page = `<!doctype html><html><head><title>${TITLE}</title></head><body><p>ordinary</p><script>addEventListener('load', () => { fetch('/loaded', { cache: 'no-store' }).catch(() => undefined); });</script></body></html>`;

async function fixture(line, route) {
  const seen = { get: null, loaded: null, gets: 0 };
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://navigation.test').pathname;
    if (request.method === 'GET' && path === '/ordinary.html') {
      seen.gets += 1;
      if (seen.get === null) seen.get = line.mark('get', route ? route.outstanding() : null);
      response
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        .end(page);
      return;
    }
    if (path === '/loaded') {
      if (seen.loaded === null) seen.loaded = line.mark('loaded');
      response.writeHead(204, { 'cache-control': 'no-store' }).end();
      return;
    }
    response.writeHead(404, { 'cache-control': 'no-store' }).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://navigation.test:${server.address().port}/ordinary.html`,
    seen,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

async function until(fn, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(25);
  }
  return Boolean(fn());
}

async function titled(chrome) {
  const { targetInfos } = await chrome.cdp.send('Target.getTargets');
  return targetInfos.some((info) => info.type === 'page' && info.title === TITLE);
}

async function devtools(chrome) {
  const file = join(chrome.profile, 'DevToolsActivePort');
  for (let i = 0; i < 100; i++) {
    const text = await readFile(file, 'utf8').catch(() => '');
    const [port, path] = text.split('\n');
    if (port && path)
      return { http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}${path}` };
    await sleep(100);
  }
  throw new Error('Chrome wrote no DevToolsActivePort');
}

async function version(chrome) {
  const { product, protocolVersion, userAgent, jsVersion, revision } =
    await chrome.cdp.send('Browser.getVersion');
  return {
    Browser: product,
    'Protocol-Version': protocolVersion,
    'User-Agent': userAgent,
    'V8-Version': jsVersion,
    'WebKit-Version': revision,
  };
}

function launched(binary, endpoint, home, args, line, name) {
  const child = spawn(binary, ['--cdp', endpoint, ...args], {
    cwd: join(home, 'work'),
    env: {
      PATH: '/usr/bin:/bin',
      HOME: home,
      XDG_CONFIG_HOME: join(home, 'config'),
      XDG_STATE_HOME: join(home, 'state'),
      XDG_CACHE_HOME: join(home, 'cache'),
      TMPDIR: join(home, 'tmp'),
      LANG: 'C.UTF-8',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  child.stdout.resume();
  child.stderr.on('data', (data) => {
    err += data;
  });
  const state = { exited: false, code: null, signal: null };
  line.mark(`spawn ${name}`);
  const done = new Promise((resolve) => {
    child.on('close', (code, signal) => {
      Object.assign(state, { exited: true, code, signal });
      line.mark(`exit ${name}`);
      resolve();
    });
  });
  return {
    state,
    done,
    stderr: () => shape(err.split('\n').find((text) => text.trim()) ?? ''),
    async stop() {
      if (state.exited) return false;
      child.kill('SIGTERM');
      if (!(await until(() => state.exited, 3000))) child.kill('SIGKILL');
      await done;
      return true;
    },
  };
}

function order(marks, a, b) {
  const first = marks.find((mark) => mark.what === a);
  const second = marks.find((mark) => mark.what === b);
  if (!first && !second) return `no ${a}, no ${b}`;
  if (!first) return `no ${a}`;
  if (!second) return `no ${b}`;
  return first.at <= second.at ? `${a} before ${b}` : `${b} before ${a}`;
}

async function cliRun({ chrome, binary, route, endpoint, line }) {
  const home = await fresh('slicc-cli-route-home-');
  for (const dir of ['work', 'config', 'state', 'cache', 'tmp']) await mkdir(join(home, dir));
  const site = await fixture(line, route);
  try {
    line.reset();
    const opening = launched(binary, endpoint, home, ['open', 'about:blank'], line, 'open');
    await until(() => opening.state.exited, 20000);
    const openKilled = await opening.stop();
    const open = {
      code: opening.state.code,
      killed: openKilled,
      stderr: opening.state.code === 0 ? undefined : opening.stderr(),
    };
    const before = route ? route.connections.length : 0;
    line.reset();
    const going = launched(binary, endpoint, home, ['goto', site.url], line, 'goto');
    await until(() => going.state.exited && site.seen.loaded !== null, WINDOW);
    const window = {
      exited: going.state.exited,
      code: going.state.code,
      get: site.seen.get !== null,
      loaded: site.seen.loaded !== null,
      titled: await titled(chrome),
    };
    const killed = await going.stop();
    await until(() => site.seen.loaded !== null, AFTER);
    const connections = route ? route.connections.slice(before) : null;
    const closing = route ? 'close' : 'exit goto';
    return {
      open,
      openConnections: route ? route.connections.slice(0, before) : null,
      goto: {
        window,
        code: going.state.code,
        signal: going.state.signal,
        killed,
        stderr: going.state.code === 0 ? undefined : going.stderr(),
        getsAtFixture: site.seen.gets,
        loadedAfterWindow: site.seen.loaded !== null,
      },
      outstandingAtGet: site.seen.get?.outstanding ?? null,
      getVsClose: order(line.marks, 'get', closing),
      loadVsClose: order(line.marks, 'loaded', closing),
      navigate: connections?.map((connection) => connection.navigate) ?? null,
      paused: connections?.map(({ paused, answered, answerErrors, foreignPaused }) => ({
        paused,
        answered,
        answerErrors,
        foreignPaused,
      })),
      timeline: [...line.marks],
      connections,
      routeRequests: route ? [...route.requests] : null,
    };
  } finally {
    await site.close();
  }
}

async function cdpClient(url) {
  const socket = new WebSocket(url, { perMessageDeflate: false });
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  let next = 0;
  const pending = new Map();
  const listeners = new Set();
  socket.on('message', (data) => {
    const message = JSON.parse(String(data));
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
      return;
    }
    for (const listener of listeners) listener(message);
  });
  return {
    on: (listener) => listeners.add(listener),
    send(method, params = {}, sessionId) {
      const id = ++next;
      const message =
        sessionId === undefined ? { id, method, params } : { id, method, params, sessionId };
      return new Promise((resolve) => {
        pending.set(id, resolve);
        socket.send(JSON.stringify(message));
      });
    },
    close: () => socket.close(),
  };
}

async function twoSessions({ socket, line, route, ignoreRepost }) {
  const site = await fixture(line, route);
  const client = await cdpClient(socket);
  const labels = new Map();
  const answered = new Set();
  const sessions = new Map();
  const pauses = [];
  const continues = [];
  const ignored = [];
  const label = (requestId) => {
    if (!labels.has(requestId)) labels.set(requestId, `r${labels.size + 1}`);
    return labels.get(requestId);
  };
  const received = { A: [], B: [] };
  client.on((message) => {
    if (message.method !== 'Fetch.requestPaused') return;
    const who = sessions.get(message.sessionId) ?? 'other';
    const { requestId } = message.params;
    const tag = `${who}:${label(requestId)}`;
    received[who]?.push(requestId);
    pauses.push(tag);
    line.mark(`paused ${tag}`);
    if (ignoreRepost && answered.has(requestId)) {
      ignored.push(tag);
      line.mark(`ignored ${tag}`);
      return;
    }
    answered.add(requestId);
    void client.send('Fetch.continueRequest', { requestId }, message.sessionId).then((reply) => {
      const outcome = reply.error ? `error ${shape(reply.error.message)}` : 'ok';
      continues.push(`${tag} ${outcome}`);
      line.mark(`continued ${tag}`);
    });
  });
  const steps = {};
  try {
    line.reset();
    const created = await client.send('Target.createTarget', { url: 'about:blank' });
    steps.create = created.error ? shape(created.error.message) : 'ok';
    const targetId = created.result?.targetId;
    const a = await client.send('Target.attachToTarget', { targetId, flatten: true });
    const b = await client.send('Target.attachToTarget', { targetId, flatten: true });
    steps.attachA = a.error ? shape(a.error.message) : 'ok';
    steps.attachB = b.error ? shape(b.error.message) : 'ok';
    const A = a.result?.sessionId;
    const B = b.result?.sessionId;
    steps.sessions = A && B ? (A === B ? 'same' : 'distinct') : 'missing';
    if (A) sessions.set(A, 'A');
    if (B && B !== A) sessions.set(B, 'B');
    const patterns = [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }];
    const enableA = await client.send('Fetch.enable', { patterns }, A);
    const enableB = await client.send('Fetch.enable', { patterns }, B);
    steps.enableA = enableA.error ? shape(enableA.error.message) : 'ok';
    steps.enableB = enableB.error ? shape(enableB.error.message) : 'ok';
    line.reset();
    let navigate = 'pending';
    void client.send('Page.navigate', { url: site.url }, A).then((reply) => {
      navigate = reply.error ? `error ${shape(reply.error.message)}` : 'replied';
      line.mark(`navigate ${reply.error ? 'error' : 'replied'}`);
    });
    await until(() => site.seen.loaded !== null, WINDOW);
    const loadedBeforeDetach = site.seen.loaded !== null;
    const navigateBeforeDetach = navigate;
    let loadedAfterDetach = null;
    if (ignoreRepost && B) {
      line.mark('detach B');
      const detached = await client.send('Target.detachFromTarget', { sessionId: B });
      steps.detachB = detached.error ? shape(detached.error.message) : 'ok';
      await until(() => site.seen.loaded !== null, 5000);
      loadedAfterDetach = site.seen.loaded !== null;
    }
    const ids = { A: new Set(received.A), B: new Set(received.B) };
    const shared = [...ids.A].filter((id) => ids.B.has(id)).length;
    const relation =
      ids.A.size === 0 && ids.B.size === 0
        ? 'no pauses'
        : ids.A.size === 0 || ids.B.size === 0
          ? `only ${ids.A.size ? 'A' : 'B'} paused`
          : shared === ids.A.size && shared === ids.B.size
            ? 'equal'
            : shared === 0
              ? 'distinct'
              : 'overlapping';
    if (targetId) await client.send('Target.closeTarget', { targetId });
    return {
      steps,
      relation,
      pauses,
      continues,
      ignored,
      navigateBeforeDetach,
      navigate,
      get: site.seen.get !== null,
      gets: site.seen.gets,
      loadedBeforeDetach,
      loadedAfterDetach,
      outstandingAtGet: site.seen.get?.outstanding ?? null,
      timeline: [...line.marks],
      connections: route ? [...route.connections] : null,
    };
  } finally {
    client.close();
    await site.close();
  }
}

async function report(t, row, record) {
  t.diagnostic(`${row} ${JSON.stringify(record)}`);
  const dir = new URL('../../artifacts/cli-route/', import.meta.url);
  await mkdir(dir, { recursive: true });
  await writeFile(new URL(`${row}.json`, dir), `${JSON.stringify(record, null, 2)}\n`);
}

function assertNavigated(record) {
  assert.equal(record.open.code, 0, 'open about:blank exits 0');
  assert.equal(record.goto.window.get, true, 'the fixture sees its GET within 10 s');
  assert.equal(record.goto.window.loaded, true, 'the page loads within 10 s');
  assert.equal(record.goto.window.exited, true, 'goto exits within 10 s');
  assert.equal(record.goto.window.code, 0, 'goto exits 0');
}

let binary;
before(async () => {
  if (runnable) {
    binary = await download(CLI, 'playwright-cli');
    await chmod(binary, 0o700);
  }
});
after(async () => {
  await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function viaExtension(t, chrome, row, { detachOnClose = false } = {}) {
  const seven = await chrome.visit(t, entry);
  const line = timeline();
  const route = await routeServer({
    version: await version(chrome),
    upstream: await extensionUpstream(seven, { detachOnClose }),
    line,
  });
  try {
    const record = await cliRun({ chrome, binary, route, endpoint: route.endpoint, line });
    await report(t, row, {
      row,
      route: detachOnClose ? 'bridge, detach on close' : 'bridge',
      ...record,
    });
    assertNavigated(record);
  } finally {
    await route.close();
  }
}

const LOOKUP_BOUND = 1000;

function holding(upstream, lookups) {
  return (deliver, ended) => {
    let asked = 0;
    const waiting = new Map();
    const attaching = new Map();
    const sessions = new Map();
    const documents = new Map();
    const link = upstream((text) => {
      const message = JSON.parse(text);
      if (waiting.has(message.id)) return waiting.get(message.id)(message);
      if (attaching.has(message.id) && message.result?.sessionId)
        sessions.set(message.result.sessionId, attaching.get(message.id));
      const { method, params, sessionId } = message;
      if (method === 'Target.attachedToTarget')
        sessions.set(params.sessionId, params.targetInfo.targetId);
      if (
        method === 'Fetch.requestPaused' &&
        params.resourceType === 'Document' &&
        params.responseStatusCode === undefined &&
        params.responseErrorReason === undefined
      )
        documents.set(params.requestId, sessionId);
      deliver(text);
    }, ended);
    function lookup(targetId) {
      const id = 1e9 + ++asked;
      const began = performance.now();
      return new Promise((resolve) => {
        const done = (answered) => {
          clearTimeout(timer);
          waiting.delete(id);
          lookups.push({ answered, ms: Math.round(performance.now() - began) });
          resolve(answered);
        };
        const timer = setTimeout(() => done(false), LOOKUP_BOUND);
        waiting.set(id, (message) =>
          done(targetId !== undefined && message.result?.targetInfo?.targetId === targetId)
        );
        const request = { id, method: 'Target.getTargetInfo', params: { targetId } };
        link.send(JSON.stringify(request), request);
      });
    }
    return {
      send(text, message) {
        const { id, method, params, sessionId } = message;
        if (method === 'Target.attachToTarget') attaching.set(id, params.targetId);
        if (method === 'Fetch.continueRequest' && documents.get(params.requestId) === sessionId) {
          documents.delete(params.requestId);
          void lookup(sessions.get(sessionId)).then((ok) => ok && link.send(text, message));
          return;
        }
        link.send(text, message);
      },
      close: (recorder) => link.close(recorder),
    };
  };
}

async function viaHeldExtension(t, chrome, row) {
  const seven = await chrome.visit(t, entry);
  const line = timeline();
  const lookups = [];
  const route = await routeServer({
    version: await version(chrome),
    upstream: holding(await extensionUpstream(seven), lookups),
    line,
  });
  try {
    const record = await cliRun({ chrome, binary, route, endpoint: route.endpoint, line });
    await report(t, row, {
      row,
      route: 'bridge, continue held for target info',
      lookups,
      ...record,
    });
    assert.ok(lookups.length > 0, 'the first document was held for a target lookup');
    assert.ok(
      lookups.every((lookup) => lookup.answered),
      `target info within ${LOOKUP_BOUND} ms: ${JSON.stringify(lookups)}`
    );
    assertNavigated(record);
  } finally {
    await route.close();
  }
}

function assertAsChrome(record) {
  assert.equal(record.relation, 'distinct', 'each session gets its own requestId');
  assert.deepEqual(record.pauses, ['B:r1', 'A:r2'], 'the later-attached session pauses first');
  assert.equal(record.loadedBeforeDetach, true, 'the page loads while both sessions stay');
}

async function twoViaExtension(t, chrome, row, ignoreRepost, asChrome = false) {
  const seven = await chrome.visit(t, entry);
  const line = timeline();
  const route = await routeServer({
    version: await version(chrome),
    upstream: await extensionUpstream(seven),
    line,
  });
  try {
    const record = await twoSessions({ socket: route.socket, line, route, ignoreRepost });
    await report(t, row, { row, route: 'bridge', ...record });
    assert.equal(record.steps.sessions, 'distinct', 'two sessions attach to the tab');
    if (asChrome) assertAsChrome(record);
    if (!ignoreRepost)
      assert.equal(record.loadedBeforeDetach, true, 'the page loads after both continue');
  } finally {
    await route.close();
  }
}

async function twoDirect(t, chrome, row, ignoreRepost) {
  await chrome.visit(t, entry);
  const { ws } = await devtools(chrome);
  const record = await twoSessions({ socket: ws, line: timeline(), route: null, ignoreRepost });
  await report(t, row, { row, route: 'chrome', ...record });
  assert.equal(record.steps.sessions, 'distinct', 'two sessions attach to the tab');
  assertAsChrome(record);
  if (!ignoreRepost)
    assert.equal(record.loadedBeforeDetach, true, 'the page loads after both continue');
}

describe('extension built from HEAD', { skip }, () => {
  let chrome;
  before(async () => {
    chrome = await launch({ rules: ['MAP navigation.test 127.0.0.1'] });
  });
  after(() => chrome?.close());

  test("row 1 control: published playwright-cli goto against Chrome's own endpoint loads the page", async (t) => {
    await chrome.visit(t, entry);
    const { http } = await devtools(chrome);
    const line = timeline();
    const record = await cliRun({ chrome, binary, route: null, endpoint: http, line });
    await report(t, 'row1-control', { row: 'row1-control', route: 'chrome', ...record });
    assertNavigated(record);
  });

  test("row 1b control: published playwright-cli goto through a raw relay to Chrome's own endpoint loads the page", async (t) => {
    await chrome.visit(t, entry);
    const { ws } = await devtools(chrome);
    const line = timeline();
    const route = await routeServer({
      version: await version(chrome),
      upstream: chromeUpstream(ws),
      line,
    });
    try {
      const record = await cliRun({ chrome, binary, route, endpoint: route.endpoint, line });
      await report(t, 'row1b-relay', { row: 'row1b-relay', route: 'relay', ...record });
      assertNavigated(record);
    } finally {
      await route.close();
    }
  });

  test('row 4: published playwright-cli goto over the HEAD extension route loads the page', (t) =>
    viaExtension(t, chrome, 'row4-head'));

  test("row 4b: the same with the bridge detaching the connection's sessions on close", (t) =>
    viaExtension(t, chrome, 'row4b-head-detach', { detachOnClose: true }));

  test('row 5: published playwright-cli goto loads a blank tab whose first document is held until its target info answers', (t) =>
    viaHeldExtension(t, chrome, 'row5-head-held'));

  test("two Fetch sessions on one tab, Chrome's own endpoint, both continue", (t) =>
    twoDirect(t, chrome, 'two-control-plain', false));

  test("two Fetch sessions on one tab, Chrome's own endpoint, a re-posted answered requestId is ignored", (t) =>
    twoDirect(t, chrome, 'two-control-ignore', true));

  test('two Fetch sessions on one tab, HEAD extension route, both continue', (t) =>
    twoViaExtension(t, chrome, 'two-head-plain', false, true));

  test('two Fetch sessions on one tab, HEAD extension route, a re-posted answered requestId is ignored', (t) =>
    twoViaExtension(t, chrome, 'two-head-ignore', true, true));
});

describe('extension released as 7.21.0', { skip }, () => {
  let chrome;
  before(async () => {
    const dir = await unpacked('7.21.0');
    chrome = await launch({
      rules: ['MAP navigation.test 127.0.0.1'],
      prepare: ([extension]) => replaceWith(extension, dir),
    });
  });
  after(() => chrome?.close());

  test('row 2: published playwright-cli goto over the 7.21.0 extension route loads the page', (t) =>
    viaExtension(t, chrome, 'row2-7.21.0'));

  test("row 2b: the same with the bridge detaching the connection's sessions on close", (t) =>
    viaExtension(t, chrome, 'row2b-7.21.0-detach', { detachOnClose: true }));

  test('two Fetch sessions on one tab, 7.21.0 extension route, both continue', (t) =>
    twoViaExtension(t, chrome, 'two-7.21.0-plain', false));

  test('two Fetch sessions on one tab, 7.21.0 extension route, a re-posted answered requestId is ignored', (t) =>
    twoViaExtension(t, chrome, 'two-7.21.0-ignore', true));
});

describe('extension released as 7.19.1', { skip }, () => {
  let chrome;
  before(async () => {
    const dir = await unpacked('7.19.1');
    chrome = await launch({
      rules: ['MAP navigation.test 127.0.0.1'],
      prepare: ([extension]) => replaceWith(extension, dir),
    });
  });
  after(() => chrome?.close());

  test('row 3: published playwright-cli goto over the 7.19.1 extension route loads the page', (t) =>
    viaExtension(t, chrome, 'row3-7.19.1'));

  test("row 3b: the same with the bridge detaching the connection's sessions on close", (t) =>
    viaExtension(t, chrome, 'row3b-7.19.1-detach', { detachOnClose: true }));
});
