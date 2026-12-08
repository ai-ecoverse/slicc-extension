import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';
import { install } from './client.mjs';
import { extId } from './extension-page.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const plainTypes = new Set(['page', 'tab', 'iframe']);
const plainUrl = (url) => /^(https?:\/\/|about:blank)/.test(String(url ?? ''));
const ordinary = (info) => plainTypes.has(info.type) && plainUrl(info.url);
const pick = (info = {}) => ({
  targetId: info.targetId,
  type: info.type,
  subtype: info.subtype,
  url: info.url,
  title: info.title,
  attached: info.attached,
});

let chrome;
const rootAttached = [];
before(async () => {
  chrome = await launch();
  chrome.cdp.on(({ method, params, sessionId }) => {
    if (method === 'Target.attachedToTarget' && !sessionId) {
      rootAttached.push({ ...pick(params.targetInfo), waiting: params.waitingForDebugger });
    }
  });
});
after(() => chrome?.close());

async function inventory() {
  const { targetInfos } = await chrome.cdp.send('Target.getTargets', { filter: [{}] });
  return targetInfos.map(pick);
}

async function worker() {
  for (let i = 0; i < 50; i++) {
    const found = (await inventory()).find(
      (info) =>
        info.type === 'service_worker' && info.url === `chrome-extension://${extId}/background.js`
    );
    if (found) {
      const { sessionId } = await chrome.cdp.send('Target.attachToTarget', {
        targetId: found.targetId,
        flatten: true,
      });
      const run = async (expression) => {
        const answer = await chrome.cdp.send(
          'Runtime.evaluate',
          { expression, returnByValue: true, awaitPromise: true },
          sessionId,
          15000
        );
        if (answer.exceptionDetails) return { error: JSON.stringify(answer.exceptionDetails) };
        return answer.result.value;
      };
      if ((await run('typeof chrome?.tabs?.query')) === 'function') return { run, sessionId };
      await chrome.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
    }
    await sleep(200);
  }
  throw new Error('no extension service worker');
}

const swInventory = `(async () => ({
  tabs: (await chrome.tabs.query({})).map((tab) => ({ id: tab.id, windowId: tab.windowId, url: tab.url, pendingUrl: tab.pendingUrl, title: tab.title, status: tab.status, active: tab.active })),
  debuggerTargets: (await chrome.debugger.getTargets()).map((target) => ({ id: target.id, type: target.type, url: target.url, title: target.title, tabId: target.tabId, extensionId: target.extensionId, attached: target.attached })),
  windows: (await chrome.windows.getAll({ populate: false, windowTypes: ['normal', 'popup', 'panel', 'app', 'devtools'] })).map((w) => ({ id: w.id, type: w.type, state: w.state, focused: w.focused })),
}))()`;

async function browserSession() {
  const { sessionId } = await chrome.cdp.send('Target.attachToBrowserTarget');
  const events = [];
  const off = chrome.cdp.on((message) => {
    if (message.sessionId === sessionId && message.method?.startsWith('Target.')) {
      events.push(message);
    }
  });
  await chrome.cdp.send('Target.setDiscoverTargets', { discover: true, filter: [{}] }, sessionId);
  await sleep(1500);
  const discovered = events
    .filter((event) => event.method === 'Target.targetCreated')
    .map((event) => pick(event.params.targetInfo));
  const mark = events.length;
  const autoAttach = await chrome.cdp
    .send(
      'Target.setAutoAttach',
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{}] },
      sessionId
    )
    .then(
      (result) => ({ result }),
      (error) => ({ error: String(error.message) })
    );
  await sleep(1500);
  const autoAttached = events
    .slice(mark)
    .filter((event) => event.method === 'Target.attachedToTarget')
    .map((event) => ({
      ...pick(event.params.targetInfo),
      waiting: event.params.waitingForDebugger,
    }));
  await chrome.cdp
    .send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false }, sessionId)
    .catch(() => undefined);
  await chrome.cdp
    .send('Target.setDiscoverTargets', { discover: false }, sessionId)
    .catch(() => undefined);
  off();
  await chrome.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
  return { discovered, autoAttach, autoAttached };
}

const unusual = (info) =>
  info.type === 'browser_ui' ||
  /top-chrome|^chrome-untrusted:/.test(String(info.url)) ||
  !['page', 'tab', 'iframe', 'service_worker', 'worker', 'shared_worker', 'browser'].includes(
    info.type
  );

test('chrome target inventory after chrome://settings', async (t) => {
  const version = await chrome.cdp.send('Browser.getVersion');
  const expected = process.env.PROBE_CHROME;
  const before = await inventory();
  const { run, sessionId: swSession } = await worker();
  const swBefore = await run(swInventory);

  const first = await chrome.cdp.send('Target.createTarget', { url: 'chrome://settings/' });
  const second = await run(
    `chrome.tabs.create({ url: 'chrome://settings/', active: true }).then((tab) => ({ id: tab.id, url: tab.url, pendingUrl: tab.pendingUrl }), (error) => ({ error: String(error.message) }))`
  );
  await chrome.cdp
    .send('Target.activateTarget', { targetId: first.targetId })
    .catch(() => undefined);
  const deadline = Date.now() + 15000;
  let uiSeenAfterMs;
  const started = Date.now();
  while (Date.now() < deadline) {
    if ((await inventory()).some(unusual)) {
      uiSeenAfterMs = Date.now() - started;
      break;
    }
    await sleep(250);
  }
  await sleep(2000);

  const browserTargets = await inventory();
  const session = await browserSession();
  const sw = await run(swInventory);
  await chrome.cdp.send('Target.detachFromTarget', { sessionId: swSession }).catch(() => undefined);

  const ids = new Map();
  const add = (id, from) => {
    if (id === undefined || id === null || id === '') return;
    const key = String(id);
    ids.set(key, [...(ids.get(key) ?? []), from]);
  };
  for (const info of [...browserTargets, ...session.discovered, ...session.autoAttached]) {
    if (!ordinary(info)) add(info.targetId, `browser:${info.type}:${info.url}`);
  }
  for (const target of sw.debuggerTargets ?? []) {
    if (!(target.type === 'page' && plainUrl(target.url))) {
      add(target.id, `debugger:${target.type}:${target.url}`);
      add(target.tabId, `debugger-tab:${target.type}:${target.url}`);
    }
  }
  for (const tab of sw.tabs ?? []) {
    if (!plainUrl(tab.url) || !plainUrl(tab.pendingUrl ?? tab.url)) {
      add(tab.id, `tab:${tab.url}`);
    }
  }
  add(first.targetId, 'settings:createTarget');
  add(second.id, 'settings:tabs.create');
  const candidates = [...ids].map(([id, from]) => ({ id, from: [...new Set(from)] }));

  const page = await chrome.visit(t, 'https://seven.sliccy.ai/');
  await page.evaluate(install, 'seven', extId);
  const client = await page.evaluate(
    async ({ candidates }) => {
      const pick = (info = {}) => ({
        targetId: info.targetId,
        type: info.type,
        subtype: info.subtype,
        url: info.url,
        title: info.title,
        attached: info.attached,
      });
      const list = (answer) =>
        answer.error ? { error: answer.error } : (answer.result?.targetInfos ?? []).map(pick);
      const listed = list(await h.attempt('Target.getTargets', {}));
      const listedFilter = list(await h.attempt('Target.getTargets', { filter: [{}] }));
      let mark = h.events.length;
      const discover = await h.attempt('Target.setDiscoverTargets', {
        discover: true,
        filter: [{}],
      });
      await h.sleep(1500);
      const discovered = h.events
        .slice(mark)
        .filter((event) => event.method.startsWith('Target.'))
        .map((event) => ({ method: event.method, ...pick(event.params?.targetInfo) }));
      await h.attempt('Target.setDiscoverTargets', { discover: false });
      mark = h.events.length;
      const autoAttach = await h.attempt('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
        filter: [{}],
      });
      await h.sleep(1500);
      const autoAttached = h.events
        .slice(mark)
        .filter((event) => event.method.startsWith('Target.'))
        .map((event) => ({
          method: event.method,
          sessionId: event.params?.sessionId,
          ...pick(event.params?.targetInfo),
        }));
      await h.attempt('Target.setAutoAttach', {
        autoAttach: false,
        waitForDebuggerOnStart: false,
        flatten: true,
      });
      const probes = [];
      for (const { id, from } of candidates) {
        const info = await h.attempt('Target.getTargetInfo', { targetId: id });
        const attach = await h.attempt('Target.attachToTarget', { targetId: id, flatten: true });
        const detach = attach.result?.sessionId
          ? await h.attempt('Target.detachFromTarget', { sessionId: attach.result.sessionId })
          : undefined;
        probes.push({
          id,
          from,
          info: info.error ? { error: info.error } : { result: pick(info.result?.targetInfo) },
          attach,
          detach,
        });
      }
      return {
        listed,
        listedFilter,
        discover,
        discovered,
        autoAttach,
        autoAttached,
        probes,
      };
    },
    { candidates }
  );

  const visible = (rows) => (Array.isArray(rows) ? rows.filter((info) => !ordinary(info)) : rows);
  const record = {
    chrome: version.product,
    expected,
    executable: process.env.CHROME_PATH,
    uiSeenAfterMs,
    settings: { createTarget: first.targetId, tabsCreate: second },
    browser: {
      before,
      after: browserTargets,
      discovered: session.discovered,
      autoAttach: session.autoAttach,
      autoAttached: session.autoAttached,
      rootAutoAttached: rootAttached,
    },
    serviceWorker: { before: swBefore, after: sw },
    client,
    summary: {
      browserTypes: [...new Set(browserTargets.map((info) => info.type))],
      browserUnusual: browserTargets.filter(unusual),
      clientListedNonOrdinary: visible(client.listed),
      clientListedFilterNonOrdinary: visible(client.listedFilter),
      clientDiscoveredNonOrdinary: visible(client.discovered),
      clientAutoAttached: client.autoAttached,
      clientAnswered: client.probes
        .filter((probe) => probe.info.result || probe.attach.result)
        .map((probe) => ({
          id: probe.id,
          from: probe.from,
          info: probe.info,
          attach: probe.attach,
        })),
    },
  };
  console.log(`CHROME-TARGETS-PROBE ${JSON.stringify(record)}`);
  if (expected) assert.equal(version.product, `Chrome/${expected}`, 'the probe ran on its Chrome');
});
