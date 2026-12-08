import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';
import { install } from './client.mjs';
import { extId } from './extension-page.mjs';

const recorder = `globalThis.__probe = [];
const probeNote = (entry) => globalThis.__probe.push({ t: Date.now(), ...entry });
chrome.tabs.onCreated.addListener((tab) => probeNote({ k: 'chrome.tabs.onCreated', id: tab.id, openerTabId: tab.openerTabId, url: tab.url, pendingUrl: tab.pendingUrl, title: tab.title, status: tab.status }));
chrome.tabs.onUpdated.addListener((id, changeInfo, tab) => probeNote({ k: 'chrome.tabs.onUpdated', id, changeInfo, url: tab?.url, pendingUrl: tab?.pendingUrl, title: tab?.title, status: tab?.status }));
chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => probeNote({ k: 'chrome.webNavigation.onCreatedNavigationTarget', id: details.tabId, sourceTabId: details.sourceTabId, url: details.url }));
chrome.webNavigation.onCommitted.addListener((details) => probeNote({ k: 'chrome.webNavigation.onCommitted', id: details.tabId, frameId: details.frameId, url: details.url, transitionType: details.transitionType }));
chrome.webNavigation.onHistoryStateUpdated.addListener((details) => probeNote({ k: 'chrome.webNavigation.onHistoryStateUpdated', id: details.tabId, frameId: details.frameId, url: details.url }));
chrome.webNavigation.onReferenceFragmentUpdated.addListener((details) => probeNote({ k: 'chrome.webNavigation.onReferenceFragmentUpdated', id: details.tabId, frameId: details.frameId, url: details.url }));
`;

const hooks = [
  [
    '  async announce(tab, created) {\n',
    "  async announce(tab, created) {\n    globalThis.__probe?.push({ t: Date.now(), k: 'announce() entered', id: tab?.id, created, discover: this.state.discover, url: tab?.url, title: tab?.title });\n",
  ],
  [
    "    this.post({\n      method: known && !created ? 'Target.targetInfoChanged' : 'Target.targetCreated',",
    "    globalThis.__probe?.push({ t: Date.now(), k: 'announce() posting', id: tab.id, known, created });\n    this.post({\n      method: known && !created ? 'Target.targetInfoChanged' : 'Target.targetCreated',",
  ],
  [
    '  onUpdated(tabId, changeInfo, tab) {\n',
    "  onUpdated(tabId, changeInfo, tab) {\n    globalThis.__probe?.push({ t: Date.now(), k: 'Connection.onUpdated', id: tabId, changeInfo, discover: this.state.discover, seen: this.state.seen.has(tabId) });\n",
  ],
  [
    '  post(message, method = message.method, worker) {\n',
    "  post(message, method = message.method, worker) {\n    if (String(message?.method).startsWith('Target.')) globalThis.__probe?.push({ t: Date.now(), k: 'post() entered', method: message.method, sessionId: message.sessionId, targetInfo: message.params?.targetInfo, closed: this.closed });\n",
  ],
  [
    '      this.port.postMessage(out);\n',
    "      if (String(out?.method).startsWith('Target.')) globalThis.__probe?.push({ t: Date.now(), k: 'port.postMessage to client', method: out.method, targetInfo: out.params?.targetInfo });\n      this.port.postMessage(out);\n",
  ],
];

async function prepare(paths) {
  const background = join(paths[0], 'background.js');
  await writeFile(background, `${recorder}${await readFile(background, 'utf8')}`);
  const cdp = join(paths[0], 'cdp.js');
  let source = await readFile(cdp, 'utf8');
  for (const [from, to] of hooks) {
    if (source.split(from).length !== 2) throw new Error(`hook anchor not unique: ${from}`);
    source = source.replace(from, to);
  }
  await writeFile(cdp, source);
}

let chrome;
before(async () => {
  chrome = await launch({ prepare });
});
after(() => chrome?.close());

async function worker() {
  const { targetInfos } = await chrome.cdp.send('Target.getTargets');
  const target = targetInfos.find(
    (info) =>
      info.type === 'service_worker' && info.url === `chrome-extension://${extId}/background.js`
  );
  const { sessionId } = await chrome.cdp.send('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: true,
  });
  return async (expression) =>
    (
      await chrome.cdp.send(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true },
        sessionId
      )
    ).result?.value;
}

const nonce = (n) => randomBytes(n).toString('base64url').slice(0, n);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const rowPopups = () =>
  [
    ['marker', '#', 32],
    ['another fragment', '#x-', 32],
    ['a nonce over 64 characters', '#', 65],
    ['another about: URL', '?x#', 32],
  ].map(([role, prefix, length], index) => ({
    role,
    url: `about:blank${prefix}slicc-sign-in-${nonce(length)}`,
    name: `slicc-sign-in-${index}-${nonce(8)}`,
  }));

const variants = [
  [
    'row change: title then same-URL replaceState',
    'p.document.title = T; p.history.replaceState(p.history.state, "", p.location.href);',
  ],
  ['title only', 'p.document.title = T;'],
  [
    'title twice, 300ms apart',
    'p.document.title = T; await new Promise((r) => setTimeout(r, 300)); p.document.title = T + " again";',
  ],
  ['popup-side title in popup setTimeout', 'p.setTimeout(() => { p.document.title = T; }, 0);'],
  [
    'popup-side title element appended',
    'const e = p.document.createElement("title"); e.textContent = T; p.document.head.appendChild(e);',
  ],
  ['same-URL pushState', 'p.history.pushState(null, "", p.location.href);'],
  [
    'replaceState to another marker URL',
    'p.history.replaceState(null, "", "about:blank#slicc-sign-in-" + N);',
  ],
  ['location.hash to another marker', 'p.location.hash = "slicc-sign-in-" + N;'],
  [
    'document.open/write with a title',
    'p.document.open(); p.document.write("<title>" + T + "</title><p>x</p>"); p.document.close();',
  ],
];

test('probe: chrome.tabs events for seven sign-in popups across the opener change', async (t) => {
  const page = await chrome.visit(t, `https://seven.sliccy.ai/?probe=${Date.now()}`);
  await page.evaluate(install, 'seven', extId);
  await page.evaluate(() => h.cdp.send('Target.setDiscoverTargets', { discover: true }));
  const sw = await worker();
  const mark = (label) =>
    sw(
      `globalThis.__probe.push({ t: Date.now(), k: 'PHASE', label: ${JSON.stringify(label)} }), true`
    );
  const run = async (expression) =>
    (
      await page.send('Runtime.evaluate', {
        expression,
        userGesture: true,
        awaitPromise: true,
        returnByValue: true,
      })
    ).result?.value;
  const popups = rowPopups();
  await mark('opening the four row popups');
  for (const popup of popups) {
    await run(
      `(globalThis.pp ??= {})[${JSON.stringify(popup.name)}] = window.open(${JSON.stringify(popup.url)}, ${JSON.stringify(popup.name)}, 'popup,width=520,height=720'), true`
    );
    await wait(300);
  }
  await wait(1500);
  await mark('row change on the four popups (title + same-URL replaceState)');
  for (const popup of popups) {
    popup.changed = await run(
      `(() => { const p = globalThis.pp[${JSON.stringify(popup.name)}]; const T = ${JSON.stringify(`listing check ${nonce(8)}`)}; ${variants[0][1]} return { href: p.location.href, title: p.document.title }; })()`
    );
  }
  await wait(2500);
  const extra = [];
  for (const [label, body] of variants) {
    const url = `about:blank#slicc-sign-in-${nonce(32)}`;
    const name = `slicc-sign-in-v-${nonce(8)}`;
    await mark(`variant open: ${label}: ${url}`);
    await run(
      `(globalThis.pp ??= {})[${JSON.stringify(name)}] = window.open(${JSON.stringify(url)}, ${JSON.stringify(name)}, 'popup,width=520,height=720'), true`
    );
    await wait(1500);
    await mark(`variant change: ${label}`);
    const result = await run(
      `(async () => { const p = globalThis.pp[${JSON.stringify(name)}]; const T = ${JSON.stringify(`variant ${nonce(6)}`)}; const N = ${JSON.stringify(nonce(32))}; ${body} await new Promise((r) => setTimeout(r, 50)); return { href: p.location.href, title: p.document.title }; })()`
    );
    await wait(2000);
    extra.push({ label, url, result });
  }
  await mark('done');
  const log = await sw('globalThis.__probe');
  const client = await page.evaluate(async () => ({
    targets: (await h.cdp.send('Target.getTargets')).targetInfos.map((i) => [
      i.targetId,
      i.url,
      i.title,
    ]),
    events: h.events
      .filter((e) => String(e.method).startsWith('Target.'))
      .map((e) => [
        e.method,
        e.params?.targetInfo?.targetId,
        e.params?.targetInfo?.url,
        e.params?.targetInfo?.title,
      ]),
  }));
  const raw = (await chrome.cdp.send('Target.getTargets')).targetInfos
    .filter((i) => i.type === 'page')
    .map((i) => [i.targetId, i.url, i.title, i.openerId]);
  const out = { popups, extra, log, client, raw };
  const dir = new URL('../../artifacts/probe-tab-events/', import.meta.url);
  await mkdir(dir, { recursive: true });
  await writeFile(new URL('events.json', dir), JSON.stringify(out, null, 1));
  for (const line of JSON.stringify(out, null, 1).split('\n')) console.log(`PROBE-EVENTS ${line}`);
});
