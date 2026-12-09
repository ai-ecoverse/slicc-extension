import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { launch } from './chrome.mjs';
import { install } from './client.mjs';
import { extId } from './extension-page.mjs';

const errorPage = 'chrome-error://chromewebdata/';

function race() {
  Error.stackTraceLimit = 64;
  const send = chrome.debugger.sendCommand.bind(chrome.debugger);
  const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const gate = {
    armed: false,
    forced: false,
    held: 0,
    arm() {
      Object.assign(gate, {
        armed: true,
        forced: false,
        held: 0,
        command: false,
        commandSeen: Promise.withResolvers(),
        nextRecovery: Promise.withResolvers(),
        commandAnswered: Promise.withResolvers(),
      });
      return true;
    },
  };
  globalThis.__lockRace = gate;
  chrome.debugger.sendCommand = async (target, method, params) => {
    if (!gate.armed || method !== 'Page.getNavigationHistory' || target?.sessionId)
      return send(target, method, params);
    const stack = new Error().stack ?? '';
    if (stack.includes('checkSetupLock') && !gate.command) {
      gate.command = true;
      gate.commandSeen.resolve();
      await Promise.race([gate.nextRecovery.promise, later(2000)]);
      const answer = await send(target, method, params);
      setTimeout(gate.commandAnswered.resolve, 20);
      return answer;
    }
    if (stack.includes('confirmRecovery')) {
      if (!gate.command) {
        gate.held++;
        await Promise.race([gate.commandSeen.promise, later(2000)]);
        return send(target, method, params);
      }
      gate.armed = false;
      gate.forced = true;
      gate.nextRecovery.resolve();
      await Promise.race([gate.commandAnswered.promise, later(2000)]);
    }
    return send(target, method, params);
  };
}

async function prepare(paths) {
  const path = join(paths[0], 'background.js');
  const source = await readFile(path, 'utf8');
  await writeFile(path, `(${race})();\n${source}`);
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
    const protectedUrl = `https://vault.sliccy.ai:${server.address().port}/blocked`;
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
    protectedUrl: `https://vault.sliccy.ai:${port}/blocked`,
    hits,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

async function settled(chrome, sessionId, check, every = 50) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const { frameTree } = await chrome.cdp.send('Page.getFrameTree', {}, sessionId);
    if (check(frameTree.frame)) return frameTree.frame;
    await new Promise((resolve) => setTimeout(resolve, every));
  }
  assert.fail('navigation did not settle');
}

async function row(t, chrome, site) {
  const page = await chrome.visit(t, 'https://seven.sliccy.ai/');
  await page.evaluate(install, 'seven', extId);
  const opened = await page.evaluate((url) => h.open(url), `${site.url}/seed`);
  const { targetInfos } = await chrome.cdp.send('Target.getTargets');
  const target = targetInfos.find((info) => info.type === 'page' && info.url.endsWith('/seed'));
  assert.ok(target, 'observer target');
  const raw = await chrome.cdp.send('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: true,
  });
  const sw = await worker(chrome);
  const send = (method, params = {}) =>
    page.evaluate(({ method, params, sessionId }) => h.attempt(method, params, sessionId), {
      method,
      params,
      sessionId: opened.sessionId,
    });
  try {
    assert.equal((await send('Page.enable')).error, undefined, 'page events on the seed');
    await send('Page.navigate', { url: `${site.url}/hop` });
    await settled(
      chrome,
      raw.sessionId,
      (frame) => frame.url === errorPage && frame.unreachableUrl === site.protectedUrl
    );
    assert.equal((await send('Page.enable')).error, undefined, 'page events on the failed tab');
    const sealed = await send('Runtime.evaluate', { expression: '1', returnByValue: true });
    assert.match(sealed.error ?? '', /^slicc: refused:/, 'the failed document stays sealed');
    await sw.evaluate('globalThis.__lockRace.arm()');
    const navigation = await send('Page.navigate', { url: `${site.url}/destination` });
    assert.equal(navigation.error, undefined, 'recovery navigation answers');
    await settled(chrome, raw.sessionId, (frame) => frame.url === `${site.url}/destination`, 5);
    const first = await send('Runtime.evaluate', {
      expression: 'location.href',
      returnByValue: true,
    });
    const gate = await sw.evaluate(
      '({ forced: globalThis.__lockRace.forced, held: globalThis.__lockRace.held })'
    );
    assert.equal(gate.forced, true, 'a recovery re-read started inside the command re-read');
    assert.doesNotMatch(first.error ?? '', /refused/, 'the ordinary page is not refused');
    assert.equal(
      await page.evaluate((id) => h.evaluate(id, 'document.title'), opened.sessionId),
      'Recovered ordinary tab'
    );
  } finally {
    await sw.evaluate('globalThis.__lockRace.armed = false; true').catch(() => undefined);
    await sw.close();
    await chrome.cdp.send('Target.detachFromTarget', { sessionId: raw.sessionId });
    await page.evaluate((targetId) => h.close(targetId), opened.targetId);
    assert.ok(!site.hits.some((host) => host.startsWith('vault.')), 'no protected request served');
  }
}

test('a command on the recovered page follows a newer lock re-read', {
  timeout: 180000,
}, async (t) => {
  process.env.SLICC_CDP_PORTS = '9300-9309';
  const site = await fixture();
  let chrome;
  try {
    chrome = await launch({ prepare });
    for (let i = 0; i < 5; i++) await t.test(`round ${i}`, (t) => row(t, chrome, site));
  } finally {
    await chrome?.close();
    await site.close();
  }
});
