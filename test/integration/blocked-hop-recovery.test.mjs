import assert from 'node:assert/strict';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { CDPClient } from '@ai-ecoverse/slicc-cdp';
import { PageSession } from '../../node_modules/@ai-ecoverse/slicc-cdp/src/page.js';
import { launch } from './chrome.mjs';
import { install } from './client.mjs';
import { extId } from './extension-page.mjs';
import { instrument } from './probe-561.mjs';

const entries = {
  seven: 'https://seven.sliccy.ai/',
};
const errorPage = 'chrome-error://chromewebdata/';
const marker = 'FAKE-HOP-ID';

async function prepare(paths) {
  const path = join(paths[0], 'background.js');
  const source = await readFile(path, 'utf8');
  await writeFile(
    path,
    `const hopSend = chrome.debugger.sendCommand.bind(chrome.debugger);
chrome.debugger.sendCommand = async (target, method, params) => {
  if (params?.__hopTree) {
    globalThis.__hopEntered = true;
    await new Promise((resolve) => { globalThis.__hopRelease = resolve; });
  }
  return hopSend(target, method, params);
};
(${instrument})();\n${source}`
  );
  const cdp = join(paths[0], 'cdp.js');
  await appendFile(cdp, '\nglobalThis.__probeConnection = Connection;\n');
}

const results = [];
const out = process.env.SLICC_TEST_JUNIT ? dirname(process.env.SLICC_TEST_JUNIT) : undefined;

async function probed(t, chrome, site, transport, variant, ownClient, label) {
  const sw = await worker(chrome);
  try {
    await sw.evaluate('globalThis.__probe.log.length = 0; true');
    try {
      await row(t, chrome, site, transport, variant, ownClient);
      if (ownClient)
        results.push({
          label,
          ok: true,
          sig: JSON.parse(await sw.evaluate('JSON.stringify(globalThis.__probe.signature())')),
        });
    } catch (error) {
      const message = String(error?.message ?? error);
      const log = JSON.parse(await sw.evaluate('JSON.stringify(globalThis.__probe.log)'));
      const sig = JSON.parse(await sw.evaluate('JSON.stringify(globalThis.__probe.signature())'));
      results.push({ label, ok: false, error: message.slice(0, 200), sig });
      console.log(`PROBE561 FAIL ${label} ${message.slice(0, 200)}`);
      console.log(`PROBE561 SIG ${JSON.stringify(sig)}`);
      console.log(`PROBE561 LOG ${JSON.stringify(log)}`);
      if (out)
        await writeFile(
          join(
            out,
            `probe-561-${process.env.SLICC_TEST_SHARD}-${label.replace(/[^\w-]/g, '_')}.json`
          ),
          JSON.stringify({ label, message, sig, log }, null, 1)
        );
      throw error;
    }
  } finally {
    await sw.close();
  }
}

async function worker(chrome) {
  const { targetInfos } = await chrome.cdp.send('Target.getTargets');
  const target = targetInfos.find(
    (info) =>
      info.type === 'service_worker' && info.url === `chrome-extension://${extId}/background.js`
  );
  assert.ok(target, 'worker target');
  const { sessionId } = await chrome.cdp.send('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: true,
  });
  return {
    async evaluate(expression) {
      const answer = await chrome.cdp.send(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true },
        sessionId
      );
      assert.equal(answer.exceptionDetails, undefined, 'worker evaluation');
      return answer.result?.value;
    },
    close: () => chrome.cdp.send('Target.detachFromTarget', { sessionId }),
  };
}

async function fixture() {
  const hits = [];
  const server = createServer((request, response) => {
    hits.push(request.headers.host);
    const protectedUrl = `https://vault.sliccy.ai:${server.address().port}/blocked-${marker}?q=${marker}#${marker}`;
    if (request.url === '/redirect')
      return response.writeHead(302, { location: protectedUrl }).end();
    const body =
      request.url === '/hop'
        ? `<meta http-equiv="refresh" content="0;url=${protectedUrl}">`
        : '<title>Recovered ordinary tab</title><h1>Recovered ordinary tab</h1>';
    response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    url: `http://localhost:${port}`,
    protectedUrl: `https://vault.sliccy.ai:${port}/blocked-${marker}?q=${marker}#${marker}`,
    hits,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

async function observer(chrome, targetId) {
  const { targetInfos } = await chrome.cdp.send('Target.getTargets');
  const target = targetInfos.find((info) => info.type === 'page' && info.url.endsWith('/seed'));
  assert.ok(target, `observer for ${targetId}`);
  return chrome.cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
}

async function settled(chrome, sessionId, url, failed = false) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const { frameTree } = await chrome.cdp.send('Page.getFrameTree', {}, sessionId);
    const frame = frameTree.frame;
    if (failed ? frame.url === errorPage && frame.unreachableUrl === url : frame.url === url)
      return frame;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail('navigation did not settle');
}

function redacted(tree, protectedUrl) {
  assert.equal(tree.frameTree?.frame?.url, errorPage);
  assert.equal(tree.frameTree.frame.unreachableUrl, new URL(protectedUrl).origin);
  const text = JSON.stringify(tree);
  assert.ok(!text.includes(marker), 'no fake id in metadata');
  assert.ok(!text.includes('/blocked-'), 'no protected path in metadata');
  assert.ok(!text.includes('?q='), 'no protected query in metadata');
  assert.ok(!text.includes(`#${marker}`), 'no protected fragment in metadata');
}

async function adapter(page) {
  class Socket extends EventTarget {
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(text) {
      const message = JSON.parse(text);
      page
        .evaluate(async (message) => {
          const answer = await h.attempt(message.method, message.params, message.sessionId);
          return {
            id: message.id,
            ...(answer.error ? { error: { message: answer.error } } : { result: answer.result }),
          };
        }, message)
        .then((answer) =>
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(answer) }))
        );
    }
    close() {
      this.dispatchEvent(new Event('close'));
    }
  }
  const client = new CDPClient(Socket);
  await client.open('ws://fixture.invalid');
  return client;
}

async function row(t, chrome, site, transport, variant, ownClient = false) {
  const page = await chrome.visit(t, entries[transport]);
  await page.evaluate(install, transport, extId);
  const opened = await page.evaluate((url) => h.open(url), `${site.url}/seed`);
  const raw = await observer(chrome, opened.targetId);
  let client;
  try {
    const send = (method, params = {}) =>
      page.evaluate(({ method, params, sessionId }) => h.attempt(method, params, sessionId), {
        method,
        params,
        sessionId: opened.sessionId,
      });
    if (ownClient) {
      client = await adapter(page);
      const session = new PageSession(client);
      await session.attach(opened.targetId);
      await session.navigate(`${site.url}/hop`).catch(() => undefined);
      await settled(chrome, raw.sessionId, site.protectedUrl, true);
      await assert.rejects(session.evaluate('document.title'), /slicc: refused:/);
      const tree = await client.send('Page.getFrameTree', {}, session.sessionId);
      redacted(tree, site.protectedUrl);
      const subscribed = variant === 'subscribed';
      if (subscribed) {
        await client.send('Runtime.enable', {}, session.sessionId);
        const replay = await page.evaluate(
          (id) =>
            h.events.some(
              (e) => e.sessionId === id && e.method === 'Runtime.executionContextCreated'
            ),
          session.sessionId
        );
        assert.equal(replay, false, 'no world replay on the failed document');
      }
      await session.navigate(`${site.url}/destination`);
      await settled(chrome, raw.sessionId, `${site.url}/destination`);
      assert.equal(await session.evaluate('document.title'), 'Recovered ordinary tab');
      assert.ok(
        JSON.stringify(await session.accessibilitySnapshot()).includes('Recovered ordinary tab')
      );
      if (subscribed) {
        const recovered = await page.evaluate(
          ([id, origin]) =>
            h.until(() =>
              h.events.some(
                (e) =>
                  e.sessionId === id &&
                  e.method === 'Runtime.executionContextCreated' &&
                  e.params.context.origin === origin &&
                  e.params.context.auxData?.isDefault === true
              )
            ),
          [session.sessionId, site.url]
        );
        assert.equal(
          recovered,
          true,
          'the original Runtime subscription announces the recovered default world'
        );
      }
      return;
    }
    if (variant === 'direct') {
      const blocked = await send('Page.navigate', { url: site.protectedUrl });
      assert.match(blocked.error ?? '', /^slicc: refused:/);
      await settled(chrome, raw.sessionId, `${site.url}/seed`);
    } else {
      let pending;
      if (variant === 'pending') {
        const sw = await worker(chrome);
        try {
          await sw.evaluate('globalThis.__hopEntered = false; true');
          await page.evaluate((sessionId) => {
            globalThis.__hopPending = h.attempt(
              'Page.getFrameTree',
              { __hopTree: true },
              sessionId
            );
            return true;
          }, opened.sessionId);
          const deadline = Date.now() + 10000;
          while (!(await sw.evaluate('globalThis.__hopEntered'))) {
            assert.ok(Date.now() < deadline, 'pending tree entered');
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          await chrome.cdp.send('Page.navigate', { url: `${site.url}/hop` }, raw.sessionId);
          await settled(chrome, raw.sessionId, site.protectedUrl, true);
          await sw.evaluate('globalThis.__hopRelease(); true');
          pending = await page.evaluate(() => globalThis.__hopPending);
        } finally {
          await sw.evaluate('globalThis.__hopRelease?.(); true');
          await sw.close();
        }
      } else {
        await send('Page.navigate', { url: `${site.url}/${variant}` });
        await settled(chrome, raw.sessionId, site.protectedUrl, true);
      }
      const info = await page.evaluate(
        (targetId) => h.cdp.send('Target.getTargetInfo', { targetId }),
        opened.targetId
      );
      assert.equal(info.targetInfo.url, new URL(site.protectedUrl).origin);
      assert.equal(info.targetInfo.title, new URL(site.protectedUrl).origin);
      assert.ok(!JSON.stringify(info).includes(marker), 'target metadata is redacted');
      if (pending) {
        assert.match(
          pending.error ?? '',
          /^slicc: refused:/,
          'a read crossing into the seal is stale'
        );
        assert.equal(pending.result, undefined);
      }
      const tree = await send('Page.getFrameTree');
      assert.equal(tree.error, undefined, 'frame tree answers');
      redacted(tree.result, site.protectedUrl);
      const sealed = await page.evaluate(async (sessionId) => {
        const rows = [];
        for (const [method, params] of [
          ['Runtime.evaluate', { expression: 'document.title', returnByValue: true }],
          ['DOM.getDocument', { depth: -1, pierce: true }],
          ['Accessibility.getFullAXTree', {}],
          ['DOMSnapshot.captureSnapshot', { computedStyles: [] }],
          ['Page.captureSnapshot', { format: 'mhtml' }],
          ['Page.captureScreenshot', { format: 'png' }],
          ['Input.dispatchKeyEvent', { type: 'keyDown', key: 'a' }],
        ]) {
          const answer = await h.attempt(method, params, sessionId);
          rows.push({ method, error: answer.error, answered: Boolean(answer.result) });
        }
        return rows;
      }, opened.sessionId);
      for (const probe of sealed) {
        assert.match(probe.error ?? '', /^slicc: refused:/, probe.method);
        assert.equal(probe.answered, false, probe.method);
      }
    }
    const navigation = await send('Page.navigate', { url: `${site.url}/destination` });
    assert.equal(navigation.error, undefined, 'recovery navigation answers');
    await settled(chrome, raw.sessionId, `${site.url}/destination`);
    const evaluated = await send('Runtime.evaluate', {
      expression: 'document.title',
      returnByValue: true,
    });
    assert.equal(evaluated.error, undefined);
    assert.equal(evaluated.result?.result?.value, 'Recovered ordinary tab');
    assert.equal(
      await page.evaluate((id) => h.messages.every((message) => !message.includes(id)), marker),
      true,
      'no fake id reaches the client'
    );
  } finally {
    client?.close();
    await chrome.cdp.send('Target.detachFromTarget', { sessionId: raw.sessionId });
    await page.evaluate((targetId) => h.close(targetId), opened.targetId);
    assert.ok(!site.hits.some((host) => host.startsWith('vault.')), 'no protected request served');
  }
}

test('a blocked hop tab recovers', { timeout: 27 * 60000 }, async (t) => {
  process.env.SLICC_CDP_PORTS = '9300-9309';
  const stress = Array.from(
    { length: Number(globalThis.__probeStress ?? 0) },
    () => new Worker('for (;;) {}', { eval: true })
  );
  const site = await fixture();
  let chrome;
  const budget = Date.now() + Number(process.env.PROBE_MINUTES ?? 20) * 60000;
  try {
    chrome = await launch({ prepare });
    const wrapped = await worker(chrome);
    const ready = Date.now() + 15000;
    while (!(await wrapped.evaluate('Boolean(globalThis.__probe)'))) {
      assert.ok(Date.now() < ready, 'probe installed');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    console.log(`PROBE561 wrapped ${await wrapped.evaluate('globalThis.__probe.wrapped.join()')}`);
    await wrapped.close();
    for (let i = 0; Date.now() < budget; i++) {
      for (const transport of ['seven']) {
        for (const variant of ['hop', 'redirect', 'direct', 'pending'])
          await t.test(`${i} ${transport} ${variant}`, (t) =>
            probed(t, chrome, site, transport, variant, false, `${i}-${variant}`)
          );
        await t.test(`${i} ${transport} package client`, (t) =>
          probed(t, chrome, site, transport, 'hop', true, `${i}-client`)
        );
        for (const n of [0, 1, 2])
          await t.test(
            `${i} ${transport} package client subscribed on the failed document ${n}`,
            (t) => probed(t, chrome, site, transport, 'subscribed', true, `${i}-subscribed-${n}`)
          );
      }
    }
  } finally {
    await chrome?.close();
    await site.close();
    await Promise.all(stress.map((thread) => thread.terminate()));
    const failed = results.filter((result) => !result.ok);
    const rows = results.filter((result) => result.label.includes('subscribed'));
    const states = {};
    for (const result of results) {
      const key = `${result.label.replace(/^\d+-/, '')} ${result.ok ? 'ok' : 'FAIL'} ${JSON.stringify(result.sig?.order?.filter((token) => token.startsWith('dispatch:Runtime.evaluate:') && token.includes(':in:')))}`;
      states[key] = (states[key] ?? 0) + 1;
    }
    console.log(
      `PROBE561 SUMMARY stress=${stress.length} rows=${results.length} subscribed=${rows.length} failed=${failed.length} ${failed.map((result) => result.label).join(',')}`
    );
    console.log(`PROBE561 STATES ${JSON.stringify(states, null, 1)}`);
    if (out)
      await writeFile(
        join(out, `probe-561-${process.env.SLICC_TEST_SHARD}-summary.json`),
        JSON.stringify({ stress: stress.length, results }, null, 1)
      );
  }
});
