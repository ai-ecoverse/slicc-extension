import { constants, createCipheriv, publicEncrypt, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { launch } from './chrome.mjs';
import { install } from './client.mjs';
import { extId } from './extension-page.mjs';

const KEY = `-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEAvNZYUyPRWIybmGvsPBjLLHVU0iUNKkTdS9T+nbAzXoL+0+QxHMPrAQyYgB0aKHulXRzokUfw7k+Xdc7dWsUbbO6ETsj5LeRTOuu7FCi16m2yQyE+Q15l38XNIgMzKg7T9xgQzKgYvnul3OPiST0SnHDkfLSDhzxiRLKmn+60qCu8e9TrB4Uy9C1jQqBT5XrOUBQZN21Mc3Rda59FuGxd29cV9/fUyjp9wPt4uCGibDaX7RiTGu1AKKWV0K4D0zIqhrjq6YoF6QJwhqEonzQnNGh6tYOQxTVEz7NA4XrvbQKbpElAk48YuQDJqDftB+5iBDjWYEGKiZmZuNC8NqieW9/RUMWw5NtK15ybx/DmK2b5UswRxvTd944EYD+UTemhcom6zG1uzIynxry4ZTnm6csKTNzDXvf58Dqr6TSKwLc6LqE2XhV0XhTIHDRjHcXqaNEMst4IMQaFPjRnK4D5pZLcV886cfL5zVfO4AM0UWod/K3ACo2g5/MBBKhVrEnpAgMBAAE=
-----END PUBLIC KEY-----`;

const recorder = `
globalThis.__wtRaw = [];
chrome.debugger.onEvent.addListener((source, method, params) => {
  const text = JSON.stringify(params ?? null);
  const keep = /Q7[0-9a-f]{12}/.test(text) || method.startsWith('Target.') || ((method === 'Page.frameNavigated' || method === 'Page.frameAttached') && text.includes('/wt/'));
  if (keep && globalThis.__wtRaw.length < 20000) globalThis.__wtRaw.push({ session: source.sessionId ?? '', method, text });
});
`;

const summary = `(() => {
  const out = globalThis.__wtRaw.splice(0);
  const kinds = new Map();
  const frames = new Map();
  for (const e of out) {
    const p = JSON.parse(e.text);
    if (e.method === 'Target.attachedToTarget') {
      kinds.set(p.sessionId, (p.targetInfo?.type ?? '') + ' ' + String(p.targetInfo?.url ?? '').slice(0, 90));
      if (p.targetInfo?.type === 'iframe') frames.set(p.targetInfo.targetId, 'target ' + String(p.targetInfo.url).slice(0, 90));
    }
    if (e.method === 'Page.frameNavigated') frames.set(p.frame?.id, (e.session ? 'child ' : 'root ') + String(p.frame?.url ?? '').slice(0, 90));
  }
  return JSON.stringify(out.map((e) => {
    const p = JSON.parse(e.text);
    const hits = [...new Set(e.text.match(/Q7[0-9a-f]{12}/g) ?? [])];
    const tokens = [...new Set([...e.text.matchAll(/(.)Q7[0-9a-f]{12}/g)].map((x) => x[1]))].sort().join('');
    return {
      where: e.session ? 'child ' + (kinds.get(e.session) ?? '?') : 'root',
      method: e.method,
      type: p?.type ?? p?.resourceType ?? p?.targetInfo?.type ?? p?.entry?.source ?? '',
      frame: p?.frameId ? frames.get(p.frameId) ?? 'unknown ' + p.frameId : '',
      worker: p?.entry?.workerId ?? '',
      url: String(p?.request?.url ?? p?.response?.url ?? p?.targetInfo?.url ?? p?.frame?.url ?? p?.entry?.url ?? '').slice(0, 120),
      parent: p?.targetInfo?.parentFrameId ? frames.get(p.targetInfo.parentFrameId) ?? 'unknown' : '',
      hits,
      tokens,
    };
  }));
})()`;

async function prepare(paths) {
  const file = join(paths[0], 'background.js');
  await writeFile(file, `${await readFile(file, 'utf8')}\n${recorder}`);
}

async function worker(chrome) {
  const { targetInfos } = await chrome.cdp.send('Target.getTargets');
  const target = targetInfos.find(
    (info) =>
      info.type === 'service_worker' && info.url === `chrome-extension://${extId}/background.js`
  );
  const { sessionId } = await chrome.cdp.send('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: true,
  });
  return async (expression) => {
    const answer = await chrome.cdp.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      sessionId
    );
    return answer.result?.value;
  };
}

const frame = (host, p, o = {}) => {
  const q = new URLSearchParams({ p });
  for (const [key, value] of Object.entries(o)) {
    if (key === 'f') for (const src of value) q.append('f', src);
    else if (value !== undefined) q.set(key, String(value));
  }
  return `https://${host}/wt/frame?${q}`;
};

const vault = 'vault.sliccy.ai';
const echo = 'echo.sliccy.ai';
const placements = [
  [
    'same-script',
    true,
    (p, dl) => frame(echo, `${p}t`, { f: [frame(vault, p, { k: 'd', g: 1, dl })] }),
  ],
  [
    'same-blob',
    true,
    (p, dl) => frame(echo, `${p}t`, { f: [frame(vault, p, { k: 'b', g: 1, dl })] }),
  ],
  [
    'same-srcdoc-script',
    true,
    (p, dl) => frame(echo, `${p}t`, { f: [frame(vault, p, { sd: 'd', g: 1, dl })] }),
  ],
  [
    'same-srcdoc-blob',
    true,
    (p, dl) => frame(echo, `${p}t`, { f: [frame(vault, p, { sd: 'b', g: 1, dl })] }),
  ],
  [
    'same-frame-only',
    true,
    (p, dl) => frame(echo, `${p}t`, { f: [frame(vault, p, { g: 1, dl })] }),
  ],
  [
    'oop-script',
    true,
    (p, dl) => frame('ordinary.test', `${p}t`, { f: [frame(vault, p, { k: 'd', g: 1, dl })] }),
  ],
  [
    'oop-blob',
    true,
    (p, dl) => frame('ordinary.test', `${p}t`, { f: [frame(vault, p, { k: 'b', g: 1, dl })] }),
  ],
  ['ctl-script', false, (p, dl) => frame('ordinary.test', p, { k: 'd', g: 1, dl })],
  ['ctl-blob', false, (p, dl) => frame('ordinary.test', p, { k: 'b', g: 1, dl })],
  ['ctl-srcdoc', false, (p, dl) => frame('ordinary.test', p, { sd: 'b', g: 1, dl })],
  [
    'ctl-echo-srcdoc',
    false,
    (p, dl) =>
      frame(echo, `${p}t`, { f: [frame('lease-pilot.sliccy.ai', p, { sd: 'd', g: 1, dl })] }),
  ],
];

async function guarded(args) {
  try {
    return await (async ({ url, before, wait }) => {
      const start = h.messages.length;
      const replies = [];
      let sessionId;
      let live = true;
      const call = async (method, params, session) => {
        const answer = await h.attempt(method, params, session);
        replies.push({ method, answer: JSON.stringify(answer) });
        return answer;
      };
      h.cdp.on((event) => {
        if (!live || !sessionId || event.sessionId !== sessionId) return;
        const requestId = event.params?.requestId;
        if (event.method === 'Fetch.requestPaused') {
          void (async () => {
            if (event.params.responseStatusCode !== undefined)
              await call('Fetch.getResponseBody', { requestId }, sessionId);
            await call('Fetch.continueRequest', { requestId }, sessionId);
          })();
        }
        if (event.method === 'Fetch.authRequired')
          void call(
            'Fetch.continueWithAuth',
            { requestId, authChallengeResponse: { response: 'Default' } },
            sessionId
          );
      });
      const discover = async (session) => {
        await call('Target.setDiscoverTargets', { discover: false }, session);
        await call(
          'Target.setDiscoverTargets',
          { discover: true, filter: [{ type: 'page' }] },
          session
        );
        await call('Target.setDiscoverTargets', { discover: false }, session);
        await call(
          'Target.setAutoAttach',
          {
            autoAttach: true,
            waitForDebuggerOnStart: false,
            flatten: true,
            filter: [{ type: 'page' }],
          },
          session
        );
        await call(
          'Target.setAutoAttach',
          { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
          session
        );
      };
      await discover();
      const created = await call('Target.createTarget', { url: before ? url : 'about:blank' });
      const targetId = created.result?.targetId;
      if (!targetId) return { error: `create ${JSON.stringify(created)}` };
      if (before) await h.sleep(3000);
      const attached = await call('Target.attachToTarget', { targetId, flatten: true });
      sessionId = attached.result?.sessionId;
      if (!sessionId) {
        await h.close(targetId);
        return { error: `attach ${JSON.stringify(attached)}` };
      }
      await discover(sessionId);
      for (const method of [
        'Page.enable',
        'Network.enable',
        'Runtime.enable',
        'Log.enable',
        'Console.enable',
      ])
        await call(method, {}, sessionId);
      await call(
        'Fetch.enable',
        {
          patterns: [
            { urlPattern: '*', requestStage: 'Request' },
            { urlPattern: '*', requestStage: 'Response' },
          ],
        },
        sessionId
      );
      await discover();
      await discover(sessionId);
      if (!before) await call('Page.navigate', { url }, sessionId);
      await h.sleep(wait);
      const where = await call(
        'Runtime.evaluate',
        {
          expression: 'location.href + " " + document.readyState + " " + frames.length',
          returnByValue: true,
        },
        sessionId
      );
      const listed = await call('Target.getTargets', {});
      const others = [];
      for (const info of listed.result?.targetInfos ?? []) {
        if (info.type === 'page') continue;
        const tried = await call('Target.attachToTarget', {
          targetId: info.targetId,
          flatten: true,
        });
        others.push(`${info.type} ${String(info.url).slice(0, 60)} ${tried.error ?? 'attached'}`);
      }
      const ids = new Set();
      for (const text of h.messages.slice(start)) {
        try {
          const event = JSON.parse(text);
          if (event.sessionId === sessionId && typeof event.params?.requestId === 'string')
            ids.add(event.params.requestId);
          if (event.sessionId === sessionId && typeof event.params?.networkId === 'string')
            ids.add(event.params.networkId);
        } catch {}
      }
      for (const requestId of [...ids].slice(0, 200)) {
        await call('Network.getResponseBody', { requestId }, sessionId);
        await call('Network.getRequestPostData', { requestId }, sessionId);
      }
      live = false;
      await call('Fetch.disable', {}, sessionId);
      await h.close(targetId);
      await h.sleep(300);
      const found = [];
      const methods = {};
      const scan = (kind, text) => {
        const hits = [...new Set(text.match(/Q7[0-9a-f]{12}/g) ?? [])];
        if (!hits.length) return;
        const tokens = [...new Set([...text.matchAll(/(.)Q7[0-9a-f]{12}/g)].map((x) => x[1]))]
          .sort()
          .join('');
        const at = text.indexOf(hits[0]);
        found.push({ kind, hits, tokens, snippet: text.slice(Math.max(0, at - 240), at + 80) });
      };
      for (const text of h.messages.slice(start)) {
        let kind = '?';
        try {
          const event = JSON.parse(text);
          kind = event.method ?? 'result';
          if (event.method) methods[event.method] = (methods[event.method] ?? 0) + 1;
        } catch {}
        scan(kind, text);
      }
      for (const reply of replies) scan(`reply ${reply.method}`, reply.answer);
      const setup = replies
        .filter((reply) => !/getResponseBody|getRequestPostData|continue/.test(reply.method))
        .map((reply) => `${reply.method} ${reply.answer.slice(0, 120)}`);
      return {
        total: h.messages.length - start,
        ids: ids.size,
        where: where.result?.result?.value ?? where.error,
        others,
        methods,
        setup,
        found: found.slice(0, 60),
        foundCount: found.length,
      };
    })(args);
  } catch (error) {
    return { error: String(error?.stack ?? error) };
  }
}

async function observe(chrome, url, p, wait) {
  const cdp = chrome.cdp;
  const mine = new Map();
  const bodies = [];
  const seen = {};
  const note = (type, method, text) => {
    const hits = [...new Set(text.match(/Q7[0-9a-f]{12}/g) ?? [])];
    if (!hits.length) return;
    const tokens = [...new Set([...text.matchAll(/(.)Q7[0-9a-f]{12}/g)].map((x) => x[1]))]
      .sort()
      .join('');
    const key = `${type}|${method}|${tokens}|${hits.join(',')}`;
    seen[key] = (seen[key] ?? 0) + 1;
  };
  const prep = async (session, child) => {
    for (const method of ['Network.enable', 'Runtime.enable', 'Log.enable'])
      await cdp.send(method, {}, session).catch(() => undefined);
    await cdp
      .send(
        'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
        session
      )
      .catch(() => undefined);
    if (child)
      await cdp.send('Runtime.runIfWaitingForDebugger', {}, session).catch(() => undefined);
  };
  const off = cdp.on((event) => {
    if (!event.sessionId || !mine.has(event.sessionId)) return;
    if (event.method === 'Target.attachedToTarget') {
      mine.set(event.params.sessionId, event.params.targetInfo.type);
      void prep(event.params.sessionId, true);
      return;
    }
    note(mine.get(event.sessionId), event.method, JSON.stringify(event.params ?? null));
    if (event.method === 'Network.loadingFinished')
      bodies.push([event.sessionId, event.params.requestId]);
  });
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  mine.set(sessionId, 'page');
  await prep(sessionId, false);
  await cdp.send('Page.navigate', { url }, sessionId);
  await new Promise((resolve) => setTimeout(resolve, wait / 2));
  const { targetInfos } = await cdp.send('Target.getTargets');
  for (const info of targetInfos) {
    if (!['shared_worker', 'service_worker'].includes(info.type)) continue;
    if (!info.url.includes(`/wt/w.js?p=${p}`)) continue;
    const attached = await cdp
      .send('Target.attachToTarget', { targetId: info.targetId, flatten: true })
      .catch(() => undefined);
    if (!attached) continue;
    mine.set(attached.sessionId, info.type);
    await prep(attached.sessionId, false);
  }
  await new Promise((resolve) => setTimeout(resolve, wait / 2));
  for (const [session, requestId] of bodies.slice(0, 120)) {
    const body = await cdp
      .send('Network.getResponseBody', { requestId }, session)
      .catch((error) => ({ error: String(error) }));
    note(mine.get(session), 'Network.getResponseBody', JSON.stringify(body));
  }
  off();
  for (const session of mine.keys())
    if (session !== sessionId)
      await cdp.send('Target.detachFromTarget', { sessionId: session }).catch(() => undefined);
  await cdp.send('Target.closeTarget', { targetId }).catch(() => undefined);
  return seen;
}

function group(rows) {
  const out = {};
  for (const row of rows) {
    const key = [
      row.where,
      row.method,
      row.type,
      row.frame,
      row.worker ? 'worker' : '',
      row.tokens,
      row.hits.join(','),
      /^Target\.|^Log\./.test(row.method) ? `url=${row.url.slice(0, 80)} parent=${row.parent}` : '',
    ].join(' | ');
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

function seal(report) {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(gzipSync(JSON.stringify(report))), cipher.final()]);
  const wrapped = publicEncrypt(
    { key: KEY, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    key
  );
  return [wrapped, iv, cipher.getAuthTag(), body].map((part) => part.toString('base64')).join('.');
}

test('probe', { timeout: 1500000 }, async (t) => {
  const chrome = await launch({ prepare });
  const report = { runs: [], version: '' };
  try {
    const page = await chrome.visit(t, 'https://seven.sliccy.ai/');
    await page.evaluate(install, 'seven', extId);
    const sw = await worker(chrome);
    report.version = (await chrome.cdp.send('Browser.getVersion')).product;
    let serial = 0;
    for (const [name, guardedPlacement, build] of placements) {
      for (const order of ['before', 'late', 'after']) {
        const p = `${name}${order[0]}${++serial}`;
        const url = build(p, order === 'late' ? 7000 : 0);
        const run = { name, order, protected: guardedPlacement, p };
        try {
          await sw('globalThis.__wtRaw.splice(0).length');
          const hitsBefore = chrome.site.workers.hits.length;
          run.client = await page.within(180000, guarded, {
            url,
            before: order !== 'after',
            wait: order === 'late' ? 11000 : 6000,
          });
          run.mark = chrome.site.workers.marks.get(p) ?? '';
          run.raw = group(JSON.parse(await sw(summary)));
          const server = chrome.site.workers.hits
            .slice(hitsBefore)
            .filter((hit) => run.mark && hit.u.includes(run.mark));
          run.server = {
            hits: server.length,
            auth: server.filter((hit) => hit.auth === `Bearer A${run.mark}`).length,
            origins: [...new Set(server.map((hit) => hit.origin))],
          };
          run.leak = Boolean(
            run.mark && run.client.found?.some((entry) => entry.hits.includes(run.mark))
          );
        } catch (error) {
          run.error = String(error?.stack ?? error).slice(0, 600);
        }
        report.runs.push(run);
      }
      const p = `${name}o${++serial}`;
      const obs = { name, order: 'observer', protected: guardedPlacement, p };
      try {
        obs.seen = await observe(chrome, build(p), p, 6000);
        obs.mark = chrome.site.workers.marks.get(p) ?? '';
      } catch (error) {
        obs.error = String(error?.stack ?? error).slice(0, 600);
      }
      report.runs.push(obs);
    }
  } catch (error) {
    report.error = String(error?.stack ?? error).slice(0, 1200);
  } finally {
    await chrome.close().catch(() => undefined);
  }
  const sealed = seal(report);
  for (let at = 0; at < sealed.length; at += 3000)
    t.diagnostic(`WT ${String(at / 3000).padStart(4, '0')} ${sealed.slice(at, at + 3000)}`);
});
