import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { engine } from '@ai-ecoverse/slicc-browsers/engine';
import { fixtureServer } from '@ai-ecoverse/slicc-browsers/fixture';
import { waitFor } from '@ai-ecoverse/slicc-browsers/guard-driver.mjs';
import { run } from '@ai-ecoverse/slicc-browsers/guard-runner';
import { launch } from '@ai-ecoverse/slicc-shared-web/harness';
import { install } from '../client.mjs';
import { copies } from '../copies.mjs';
import { extId, fixtureId } from '../extension-page.mjs';
import { certificate } from '../servers.mjs';
import { traceBurst } from './burst.mjs';
import { openCommandScopeReplay } from './command-scope.mjs';
import {
  capabilities,
  carrier,
  cdpError,
  entries,
  report,
  send,
  strict,
  targets,
  until,
  waitEvent,
} from './guard.mjs';
import { armInbound, inboundDelay, workerEval } from './inbound.mjs';
import { checksSubscriptions, nativeEnables } from './native-enables.mjs';
import { connectPuppeteer } from './stock-page.mjs';

const full = JSON.parse(
  await readFile(
    new URL('../../../node_modules/@ai-ecoverse/slicc-browsers/guard-vectors.json', import.meta.url)
  )
);
const probed = new Set(
  ['dedicated', 'shared', 'framed'].flatMap((kind) => [
    `C3.protected-worker-${kind}.listed`,
    `C3.protected-worker-${kind}.discovered`,
  ])
);
const set = { ...full, vectors: full.vectors.filter((vector) => probed.has(vector.id)) };
const parallel = 1;
const observers = [];
const kinds = (infos) => {
  const out = {};
  for (const info of infos ?? []) out[info.type] = (out[info.type] ?? 0) + 1;
  return out;
};
const discovered = (events) =>
  kinds(
    (events ?? [])
      .filter((e) => e.method === 'Target.targetCreated' || e.method === 'Target.targetInfoChanged')
      .map((e) => e.params?.targetInfo ?? {})
  );
const sha =
  process.env.GUARD_SHA ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const hosts = [
  'seven.sliccy.ai',
  'www.sliccy.ai',
  'vault.sliccy.ai',
  'vault-x.sliccy.ai',
  'sliccy.ai',
  'main--seven.sliccy.ai',
  'echo.sliccy.ai',
  'get.sliccy.ai',
  'ims-na1.adobelogin.com',
  'ims-na1-stg1.adobelogin.com',
  'ordinary.test',
  'cross.test',
  'exa%20mple.sliccy.ai',
  'xn--1ug.sliccy.ai',
  'xn--a.sliccy.ai',
];
const binding = '__sliccGuardEvent';
const cachesAuth = (vector) => JSON.stringify([vector.setup, vector.trigger]).includes('/auth/');

let dir;
let fixture;
let spki;
const pool = [];
const unisolated = [];
const live = [];
const sharing = [
  '--disable-site-isolation-trials',
  '--disable-features=IsolateOrigins,site-per-process',
];

async function setUp() {
  dir = await mkdtemp(join(tmpdir(), 'slicc-extension-guard-'));
  const tls = await certificate(dir);
  spki = createHash('sha256')
    .update(createPublicKey(tls.cert).export({ type: 'spki', format: 'der' }))
    .digest('base64');
  fixture = {
    ...(await fixtureServer({ tls })),
    connectPuppeteer,
    commandScopeTransport: 'seven',
    openCommandScopeReplay,
  };
}

async function tearDown() {
  await Promise.allSettled(
    [...pool, ...unisolated].map(async (browser) => (await browser)?.close())
  );
  pool.length = 0;
  unisolated.length = 0;
  live.length = 0;
  await fixture?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
}

async function evaluate(cdp, sessionId, expression) {
  const answer = await send(
    cdp,
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true },
    sessionId
  );
  if (answer.exceptionDetails)
    throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text);
  return answer.result.value;
}

async function browser(extra = []) {
  const rules = hosts.map((host) => `MAP ${host} 127.0.0.1:${fixture.port}`).join(', ');
  const copy = await copies(['extension/', 'test/integration/fixture-extension/']);
  await armInbound(copy.paths).catch(async (error) => {
    await copy.remove();
    throw error;
  });
  const chrome = await launch({
    roots: [['/', 'test/integration/page/']],
    coverage: [],
    extensions: copy.paths,
    args: [
      `--ignore-certificate-errors-spki-list=${spki}`,
      `--host-resolver-rules=${rules}`,
      ...extra,
    ],
  }).catch(async (error) => {
    await copy.remove();
    throw error;
  });
  const cdp = chrome.cdp;
  const tapped = cdp.events;
  const real = new Map();
  let worker;

  async function workerSession() {
    if (worker) return worker;
    const { targetInfos } = await send(cdp, 'Target.getTargets');
    const info = targetInfos.find(
      (target) =>
        target.type === 'service_worker' && target.url.startsWith(`chrome-extension://${extId}/`)
    );
    if (!info) throw new Error('guard observer: no extension service worker');
    const { sessionId } = await send(cdp, 'Target.attachToTarget', {
      targetId: info.targetId,
      flatten: true,
    });
    worker = sessionId;
    return worker;
  }

  async function realTarget(tabId) {
    if (real.has(tabId)) return real.get(tabId);
    const expression = `chrome.debugger.getTargets().then((list) => list.find((target) => target.tabId === ${Number(tabId)})?.id)`;
    let id = await evaluate(cdp, await workerSession(), expression).catch(() => undefined);
    if (id === undefined) {
      worker = undefined;
      id = await evaluate(cdp, await workerSession(), expression).catch(() => undefined);
    }
    if (id) real.set(tabId, id);
    return id ?? tabId;
  }

  const given = new Map();
  const idKeys = new Set(['targetId', 'openerId']);

  function asGiven(value) {
    if (Array.isArray(value)) return value.map(asGiven);
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = idKeys.has(key) && given.has(item) ? given.get(item) : asGiven(item);
    }
    return out;
  }

  function tabIds(value, found = new Set()) {
    if (Array.isArray(value)) for (const item of value) tabIds(item, found);
    else if (value && typeof value === 'object')
      for (const [key, item] of Object.entries(value)) {
        if (idKeys.has(key) && typeof item === 'string' && /^\d+$/.test(item)) found.add(item);
        else tabIds(item, found);
      }
    return found;
  }

  async function knownTarget(tabId) {
    if (real.has(tabId)) return real.get(tabId);
    const expression = `chrome.debugger.getTargets().then((list) => list.find((target) => target.tabId === ${Number(tabId)})?.id)`;
    try {
      const answer = await send(
        cdp,
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true },
        await workerSession(),
        5000
      );
      const id = answer.exceptionDetails ? undefined : answer.result?.value;
      if (typeof id === 'string' && id) real.set(tabId, id);
      return id;
    } catch {
      worker = undefined;
      return undefined;
    }
  }

  function renamed(value) {
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (idKeys.has(key) && given.has(item)) value[key] = given.get(item);
      else renamed(item);
    }
  }

  const unmapped = (value) => [...tabIds(value)].filter((tabId) => !given.has(tabId));

  async function settleIds(value) {
    const missing = unmapped(value);
    if (!missing.length) return value;
    for (const tabId of missing) {
      const id = await knownTarget(tabId);
      if (typeof id === 'string' && id) given.set(tabId, id);
    }
    renamed(value);
    return value;
  }

  async function tabOf(targetId) {
    const expression = `chrome.debugger.getTargets().then((list) => list.find((target) => target.id === ${JSON.stringify(targetId)})?.tabId)`;
    let tabId;
    const known = async () => {
      tabId = await evaluate(cdp, await workerSession(), expression).catch(() => {
        worker = undefined;
        return undefined;
      });
      return typeof tabId === 'number';
    };
    if (!(await waitFor(known, 5000, 100))) return targetId;
    real.set(String(tabId), targetId);
    given.set(String(tabId), targetId);
    return String(tabId);
  }

  const heard = [];
  cdp.on((message) => heard.push(JSON.stringify(message)));
  const observer = {
    ws: `ws://guard-observer/${chrome.pid}`,
    messages: heard,
    async send(method, params = {}, sessionId) {
      const tab = typeof params.targetId === 'string' && /^\d+$/.test(params.targetId);
      const mapped = tab ? { ...params, targetId: await realTarget(params.targetId) } : params;
      if (method === 'Runtime.enable') await send(cdp, 'Runtime.disable', {}, sessionId);
      try {
        const result = await send(cdp, method, mapped, sessionId);
        heard.push(JSON.stringify({ result }));
        return result;
      } catch (error) {
        heard.push(JSON.stringify({ error: { message: String(error?.message ?? error) } }));
        throw error;
      }
    },
    on: (listener) => cdp.on(listener),
    off: (listener) => cdp.off(listener),
    get events() {
      return tapped;
    },
    waitEvent: (predicate, ms = 10000) => waitEvent(tapped, predicate, ms),
  };

  async function guarded(transport) {
    const entry = entries[transport];
    const url = `${entry.origin}${entry.path}`;
    const { targetId } = await send(cdp, 'Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send(cdp, 'Target.attachToTarget', { targetId, flatten: true });
    const events = [];
    const messages = [];
    const listeners = new Set();
    let arrived = Promise.resolve();
    let waiting = 0;
    const off = cdp.on(({ method, params, sessionId: from }) => {
      if (method !== 'Runtime.bindingCalled' || from !== sessionId || params.name !== binding)
        return;
      const payload = JSON.parse(params.payload);
      if (typeof payload.text === 'string') {
        messages.push(payload.text);
        return;
      }
      const event = asGiven(payload.event);
      const deliver = () => {
        events.push(event);
        for (const listener of listeners) listener(event);
      };
      if (!waiting && !unmapped(event).length) {
        deliver();
        return;
      }
      waiting++;
      const next = arrived
        .then(() => settleIds(event))
        .catch(() => undefined)
        .then(deliver)
        .finally(() => {
          waiting--;
        });
      arrived = next.catch(() => undefined);
    });
    let closing;
    const close = () => {
      closing ??= (async () => {
        off();
        await send(cdp, 'Target.closeTarget', { targetId }).catch(() => undefined);
      })();
      return closing;
    };
    try {
      await send(cdp, 'Runtime.enable', {}, sessionId);
      await send(cdp, 'Runtime.addBinding', { name: binding }, sessionId);
      await send(cdp, 'Page.enable', {}, sessionId);
      await send(cdp, 'Page.navigate', { url }, sessionId);
      const ready = transport === 'seven' ? " && 'sliccExtension' in globalThis" : '';
      const expression = `document.readyState === 'complete' && location.href === ${JSON.stringify(url)}${ready}`;
      await until(
        () => evaluate(cdp, sessionId, expression).catch(() => undefined),
        15000,
        expression
      );
      await evaluate(
        cdp,
        sessionId,
        `(${install})(${JSON.stringify(transport)}, ${JSON.stringify(extId)})`
      );
      await evaluate(
        cdp,
        sessionId,
        `(h.tap((text) => globalThis.${binding}(JSON.stringify({ text }))), h.cdp.on((event) => globalThis.${binding}(JSON.stringify({ event }))), true)`
      );
    } catch (error) {
      await close();
      throw error;
    }
    const client = {
      transport,
      events,
      messages,
      on(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async send(method, params, session) {
        const raw = params?.targetId;
        const local =
          typeof raw === 'string' && /^[0-9A-F]{32}$/.test(raw)
            ? { ...params, targetId: await tabOf(raw) }
            : (params ?? {});
        const call = (args) =>
          evaluate(
            cdp,
            sessionId,
            `h.cdp.send(...${JSON.stringify(args)}).then((result) => ({ ok: true, result: result ?? {} }), (error) => ({ ok: false, message: String(error?.message ?? error), code: error?.code }))`
          );
        if (method.startsWith('Input.') && session !== undefined)
          await call(['Page.bringToFront', {}, session]);
        const answer = await call([method, local, ...(session === undefined ? [] : [session])]);
        await arrived;
        if (answer.ok) return settleIds(asGiven(answer.result)).catch(() => asGiven(answer.result));
        const error = new Error(answer.message);
        error.cdp = cdpError(answer);
        throw error;
      },
      waitEvent: (predicate, ms = 10000) => waitEvent(events, predicate, ms),
      inboundDelay: inboundDelay({
        evaluate: async (expression) => {
          try {
            return await workerEval(cdp, await workerSession(), expression);
          } catch {
            worker = undefined;
            return workerEval(cdp, await workerSession(), expression);
          }
        },
      }),
      close,
    };
    return { client, close };
  }

  return {
    observer,
    guarded,
    nativeEnables: (log) =>
      nativeEnables(
        observer,
        async (fn, ...args) =>
          evaluate(cdp, await workerSession(), `(${fn})(...${JSON.stringify(args)})`),
        log
      ),
    async close() {
      await chrome.close();
      await copy.remove();
    },
  };
}

async function pooled(slot, fresh = false, shared = false) {
  const list = shared ? unisolated : pool;
  if (fresh && list[slot]) {
    const old = list[slot];
    list[slot] = undefined;
    await (await old).close();
  }
  list[slot] ??= browser(shared ? sharing : []);
  return list[slot];
}

async function clients(transport, metadata, record) {
  const { slot } = metadata;
  const shared = (metadata.vector.requires ?? []).includes('siteIsolationOff');
  const fresh = metadata.leg !== 'guarded' && cachesAuth(metadata.vector);
  const own = await pooled(slot, fresh, shared);
  observers[slot] = own.observer;
  if (metadata.leg === 'guarded') await live[slot]?.();
  const made = await own.guarded(transport);
  live[slot] = made.close;
  const trace =
    metadata.vector.id === 'C8.sealed-attach.burst'
      ? traceBurst(made.client, metadata.variant)
      : undefined;
  const control = checksSubscriptions(metadata.vector)
    ? await own
        .nativeEnables((fact) => record({ vector: metadata.vector.id, ...fact }))
        .catch(async (error) => {
          await made.close();
          throw error;
        })
    : undefined;
  return {
    client: made.client,
    unguarded: control?.raw ?? own.observer,
    close: async () => {
      trace?.();
      try {
        await control?.close();
      } finally {
        await made.close();
      }
    },
  };
}

export async function secondClient(transport, leg) {
  await setUp();
  try {
    const metadata = { slot: 0, vector: {} };
    await clients(transport, metadata);
    const renewed = await clients(transport, { ...metadata, leg });
    return await renewed.client.send('Target.getTargets');
  } finally {
    await tearDown();
  }
}

export async function stockScreens(transport) {
  await setUp();
  try {
    const made = await clients(transport, { slot: 0, vector: {}, leg: 'guarded' });
    try {
      const { client } = made;
      const { targetId } = await client.send('Target.createTarget', { url: 'about:blank' });
      const heard = [];
      const watched = {
        transport: client.transport,
        on: (listener) => client.on(listener),
        async send(method, params, session) {
          try {
            const result = await client.send(method, params, session);
            heard.push({ method, params, session, result });
            return result;
          } catch (error) {
            heard.push({ method, params, session, error: String(error?.message ?? error) });
            throw error;
          }
        },
      };
      const stock = await connectPuppeteer({ client: watched, targetId, leg: 'guarded' });
      try {
        let screens;
        let failure;
        try {
          screens = await stock.screens();
        } catch (error) {
          failure = String(error?.message ?? error);
        }
        const page = heard.find(
          (entry) => entry.method === 'Target.attachToTarget' && entry.session === undefined
        )?.result?.sessionId;
        const sent = heard
          .filter((entry) => entry.method === 'Emulation.getScreenInfos')
          .map(({ method, session, result, error }) => ({
            method,
            route:
              session === undefined ? 'no session' : session === page ? 'page session' : 'other',
            answer: error ?? `${result?.screenInfos?.length} screens`,
          }));
        const clean = await stock.clean();
        console.log('stock-screens', JSON.stringify({ transport, sent, failure, clean }));
        return { screens, failure, sent, clean };
      } finally {
        await stock.close();
      }
    } finally {
      await made.close();
    }
  } finally {
    await tearDown();
  }
}

async function sweep(transport, variant) {
  const started = Date.now();
  let done = 0;
  const tally = {};
  const native = new Map();
  const seen = [];
  const probe = (entry) => {
    if (!entry.calls) return carrier(tally, entry);
    const worker = entry.calls.spawn?.result?.workerTargetId;
    const infos = entry.calls.targets?.result?.targetInfos;
    const fact = {
      side: entry.side,
      spawn: entry.calls.spawn?.ok
        ? {
            exists: entry.calls.spawn.result?.exists,
            type: entry.calls.spawn.result?.type,
            haveWorkerId: Boolean(worker),
          }
        : entry.calls.spawn?.error?.message,
      listed: infos ? kinds(infos) : undefined,
      listedWorkerId: infos ? infos.some((info) => info.targetId === worker) : undefined,
      discoverAck: entry.calls.discover ? entry.calls.discover.ok : undefined,
      discovered: entry.calls.discover ? discovered(entry.events) : undefined,
      discoveredWorkerId: entry.calls.discover
        ? entry.events.some((e) => e.params?.targetInfo?.targetId === worker)
        : undefined,
    };
    if (entry.side === 'guarded' && observers[0])
      fact.raw = observers[0]
        .send('Target.getTargets')
        .then(({ targetInfos }) => ({
          kinds: kinds(targetInfos),
          workerId: targetInfos.some((info) => info.targetId === worker),
        }))
        .catch((error) => String(error?.message ?? error));
    seen.push(fact);
  };
  const record = (fact) => {
    const key = JSON.stringify(fact);
    if (!native.has(key)) {
      native.set(key, fact);
      console.log('raw-enable', JSON.stringify({ transport, variant, ...fact }));
    }
  };
  const options = {
    clientFactory: (metadata) => clients(transport, metadata, record),
    targets: targets(transport),
    capabilities: capabilities(transport),
    extensionFrameId: fixtureId,
    variant: [variant],
    fixture,
    rowTimeoutMs: 180000,
    parallel,
    debug: probe,
    async log(row) {
      done += 1;
      const facts = seen.splice(0);
      for (const fact of facts) if (fact.raw) fact.raw = await fact.raw;
      console.log(
        'probe-row',
        JSON.stringify({
          transport,
          variant,
          id: row.id,
          target: row.target,
          legs: `${row.control}/${row.guarded}/${row.live}`,
          observations: row.observations,
          incomplete: row.incomplete,
          errors: row.errors,
          facts,
        })
      );
      const verdict = `${row.control}/${row.guarded}/${row.live}`;
      const why =
        verdict === 'pass/pass/pass' ? '' : ` ${row.why ?? ''} ${(row.errors ?? []).join(' | ')}`;
      console.log(
        `guard ${transport} ${variant} ${done} ${row.id} ${row.target} ${row.variant} ${verdict}${why}`
      );
    },
  };
  const { results } = await run(set, options);
  return {
    results,
    tally,
    nativeEnables: [...native.values()],
    seconds: Math.round((Date.now() - started) / 1000),
  };
}

export async function runGuard(transport, variant) {
  await setUp();
  let swept;
  try {
    swept = await sweep(transport, variant);
  } finally {
    await tearDown();
  }
  const { results, tally, nativeEnables, seconds } = swept;
  const summary = report(set, results, sha, transport);
  summary.line += ` engine=${engine().info().digest}`;
  const problems = strict(summary);
  const out = new URL('../../../artifacts/guard/', import.meta.url);
  await mkdir(out, { recursive: true });
  await writeFile(
    new URL(`${transport}-${variant}.json`, out),
    `${JSON.stringify(
      {
        transport,
        variants: [variant],
        sha,
        seconds,
        carriers: tally,
        nativeEnables,
        problems,
        ...summary,
      },
      null,
      2
    )}\n`
  );
  console.log(summary.line);
  console.log(`skips ${JSON.stringify(summary.skips)}`);
  console.log(`carriers ${JSON.stringify(tally)}`);
  console.log(
    `passed ${summary.passed} (${summary.passedClean} without ran/notes), not-run ${summary.notRun.length} ids, failed ${summary.failed.length}, incomplete ${summary.incomplete.length}, forged ${summary.forged.length}, missing ${summary.missing.length}`
  );
  assert.deepEqual(problems, [], summary.line);
  assert.match(summary.line, /^GUARD-PASS slicc-extension@/);
}
