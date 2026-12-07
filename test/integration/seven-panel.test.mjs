import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';
import { extId, openExtensionPage } from './extension-page.mjs';

let chrome;
before(async () => {
  chrome = await launch();
});
after(() => chrome?.close());

const www = 'https://www.sliccy.ai';
const os = `${www}/os/`;
const leaderUrl = `${www}/7/`;
const sixLeader = `${www}/?slicc=leader&ext=${extId}`;

const wwwTabs = `chrome.tabs.query({}).then((tabs) => tabs
  .map((tab) => ({ id: tab.id, url: tab.url || '', pinned: tab.pinned, active: tab.active }))
  .filter((tab) => tab.url.startsWith('https://www.sliccy.ai/')))`;
const shown = `({
  state: document.getElementById('cherry-status').dataset.state,
  src: document.getElementById('cherry-follower').getAttribute('src'),
  text: document.getElementById('cherry-status-text').textContent,
  action: document.getElementById('cherry-status-action').hidden ? null : document.getElementById('cherry-status-action').textContent,
})`;
const stored = `chrome.storage.session.get('slicc_leader_tab_id').then((s) => s.slicc_leader_tab_id ?? null)`;
const live = `(() => { const s = ${shown}; return s.state === 'live' && s.src === ${JSON.stringify(os)}; })()`;

const sidepanel = `chrome-extension://${extId}/sidepanel.html`;

async function panelTargets() {
  const { targetInfos } = await chrome.cdp.send('Target.getTargets');
  return targetInfos.filter((info) => info.type === 'page' && info.url === sidepanel);
}

async function panel(t) {
  const start = await chrome.visit(t, 'https://other.test/');
  const opener = await start.tab();
  const helper = `chrome-extension://${extId}/manifest.json`;
  await opener.send('Page.navigate', { url: helper });
  await opener.until(
    (href) => location.href === href && document.readyState === 'complete',
    helper
  );
  const before = new Set((await panelTargets()).map((info) => info.targetId));
  const opened = await opener.send('Runtime.evaluate', {
    expression:
      'chrome.windows.getCurrent().then((w) => chrome.sidePanel.open({ windowId: w.id })).then(() => true)',
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  assert.equal(opened.result?.value, true, JSON.stringify(opened));
  let target;
  for (const deadline = Date.now() + 15000; !target; ) {
    target = (await panelTargets()).find((info) => !before.has(info.targetId));
    if (target) break;
    if (Date.now() > deadline) throw new Error('the side panel never opened');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const { sessionId } = await chrome.cdp.send('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: true,
  });
  const evaluate = async (expression) => {
    const answer = await chrome.cdp.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, userGesture: true },
      sessionId
    );
    if (answer.exceptionDetails) {
      throw new Error(
        answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text
      );
    }
    return answer.result.value;
  };
  const until = async (expression, ms = 10000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await evaluate(expression).catch(() => undefined);
      if (value || Date.now() > deadline) return value;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  assert.ok(await until("document.readyState === 'complete'"));
  await evaluate(`(() => {
    globalThis.seen = [];
    globalThis.loads = 0;
    const status = document.getElementById('cherry-status');
    new MutationObserver(() => seen.push(status.dataset.state)).observe(status, { attributes: true });
    document.getElementById('cherry-follower').addEventListener('load', () => { loads += 1; });
    return true;
  })()`);
  let closing;
  const close = () => {
    closing ??= (async () => {
      await evaluate(
        'chrome.windows.getCurrent().then((w) => chrome.sidePanel.close({ windowId: w.id })).then(() => true)'
      ).catch(() => undefined);
      for (const deadline = Date.now() + 10000; Date.now() < deadline; ) {
        const left = await panelTargets();
        if (!left.some((info) => info.targetId === target.targetId)) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await opener.close().catch(() => undefined);
    })();
    return closing;
  };
  t.after(close);
  return { evaluate, until, close };
}

function cookie(name, value, expires) {
  const cookie = { name, value, url: `${www}/`, path: '/', secure: true };
  return chrome.cdp.send('Storage.setCookies', {
    cookies: [expires === undefined ? cookie : { ...cookie, expires }],
  });
}

async function inTab(targetId, expression) {
  const { sessionId } = await chrome.cdp.send('Target.attachToTarget', { targetId, flatten: true });
  try {
    const answer = await chrome.cdp.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId
    );
    if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.text);
    return answer.result.value;
  } finally {
    await chrome.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
  }
}

async function targetOf(url) {
  const deadline = Date.now() + 15000;
  for (;;) {
    const { targetInfos } = await chrome.cdp.send('Target.getTargets');
    const found = targetInfos.find((t) => t.type === 'page' && t.url === url);
    if (
      found &&
      (await inTab(found.targetId, 'document.readyState').catch(() => '')) === 'complete'
    )
      return found.targetId;
    if (Date.now() > deadline) throw new Error(`no loaded tab on ${url}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function open(url) {
  await chrome.cdp.send('Target.createTarget', { url });
  return targetOf(url);
}

async function goTo(targetId, url) {
  await inTab(targetId, `location.assign(${JSON.stringify(url)}); true`);
  const deadline = Date.now() + 15000;
  for (;;) {
    const { targetInfos } = await chrome.cdp.send('Target.getTargets');
    const now = targetInfos.find((t) => t.targetId === targetId)?.url;
    if (now === url && (await inTab(targetId, 'document.readyState')) === 'complete') return;
    if (Date.now() > deadline) throw new Error(`the tab stayed on ${now}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function closeWww() {
  const { targetInfos } = await chrome.cdp.send('Target.getTargets');
  for (const { targetId, type, url } of targetInfos) {
    if (type === 'page' && url.startsWith(`${www}/`)) {
      await chrome.cdp.send('Target.closeTarget', { targetId }).catch(() => undefined);
    }
  }
}

test('a new browser: the panel opens one pinned leader on https://www.sliccy.ai/7/ and frames /os/', async (t) => {
  t.after(closeWww);
  await closeWww();
  const side = await panel(t);
  assert.ok(await side.until(live, 20000), JSON.stringify(await side.evaluate(shown)));
  const tabs = await side.evaluate(wwwTabs);
  assert.equal(tabs.length, 1, JSON.stringify(tabs));
  assert.equal(tabs[0].url, leaderUrl);
  assert.equal(tabs[0].pinned, true);
  assert.equal(tabs[0].active, false);
  assert.equal(await side.evaluate(stored), tabs[0].id);
  assert.equal(
    await side.evaluate(`chrome.tabs.get(${tabs[0].id}).then((tab) => tab.autoDiscardable)`),
    false
  );
  await side.close();

  for (let again = 0; again < 2; again++) {
    const reopened = await panel(t);
    assert.ok(await reopened.until(live, 20000), JSON.stringify(await reopened.evaluate(shown)));
    assert.deepEqual(
      (await reopened.evaluate(wwwTabs)).map((tab) => tab.id),
      [tabs[0].id],
      'opening the panel again opens no other tab'
    );
    await reopened.close();
  }
});

test('a browser with six’s leader and six’s session state gets a new seven leader on /7/; the six tab is neither adopted nor touched', async (t) => {
  t.after(closeWww);
  await closeWww();
  const six = await open(sixLeader);
  const ext = await openExtensionPage(
    await chrome.visit(t, 'https://other.test/'),
    'manifest.json'
  );
  const [{ id: sixId }] = await ext.evaluate(wwwTabs);
  await ext.evaluate(
    `chrome.tabs.update(${sixId}, { pinned: true }).then(() => chrome.storage.session.set({ slicc_leader_tab_id: ${sixId}, slicc_leader_kind: 'six' })).then(() => chrome.storage.local.remove('slicc_seven_upgraded')).then(() => true)`
  );
  await ext.close();
  const side = await panel(t);
  assert.ok(await side.until(live, 20000), JSON.stringify(await side.evaluate(shown)));
  const tabs = await side.evaluate(wwwTabs);
  assert.equal(tabs.length, 2, JSON.stringify(tabs));
  const created = tabs.find((tab) => tab.id !== sixId);
  assert.deepEqual({ url: created.url, pinned: created.pinned }, { url: leaderUrl, pinned: true });
  assert.equal(await side.evaluate(stored), created.id);
  const kept = tabs.find((tab) => tab.id === sixId);
  assert.deepEqual({ url: kept.url, pinned: kept.pinned }, { url: sixLeader, pinned: true });
  assert.equal(await inTab(six, 'location.href'), sixLeader, 'the six tab was not navigated');
});

test('sidepanel.html opened in a tab gets no leader and frames nothing', async (t) => {
  t.after(closeWww);
  await closeWww();
  const asTab = await openExtensionPage(
    await chrome.visit(t, 'https://other.test/'),
    'sidepanel.html'
  );
  await new Promise((resolve) => setTimeout(resolve, 3000));
  assert.deepEqual(await asTab.evaluate(shown), {
    state: 'starting',
    src: null,
    text: 'Starting SLICC…',
    action: null,
  });
  assert.deepEqual(await asTab.evaluate(wwwTabs), [], 'no leader tab is opened');
  assert.equal(await asTab.evaluate(stored), null);
  await asTab.close();
});

test('a seven tab already open on /os/ becomes the leader as it is, and no tab is opened', async (t) => {
  t.after(closeWww);
  await closeWww();
  await open(os);
  const side = await panel(t);
  assert.ok(await side.until(live, 20000), JSON.stringify(await side.evaluate(shown)));
  const tabs = await side.evaluate(wwwTabs);
  assert.equal(tabs.length, 1, JSON.stringify(tabs));
  assert.equal(tabs[0].url, os);
  assert.equal(tabs[0].pinned, false, 'a seven tab is adopted as it is');
  assert.equal(await side.evaluate(stored), tabs[0].id);
});

test('a pinned seven tab wins over an unpinned one, and a tab on /preview/ never counts', async (t) => {
  t.after(closeWww);
  await closeWww();
  await open(`${www}/preview/x.html`);
  await open(os);
  await open(leaderUrl);
  const ext = await openExtensionPage(
    await chrome.visit(t, 'https://other.test/'),
    'manifest.json'
  );
  const pinned = (await ext.evaluate(wwwTabs)).find((tab) => tab.url === leaderUrl).id;
  await ext.evaluate(`chrome.tabs.update(${pinned}, { pinned: true }).then(() => true)`);
  await ext.close();
  const side = await panel(t);
  assert.ok(await side.until(live, 20000), JSON.stringify(await side.evaluate(shown)));
  assert.equal(await side.evaluate(stored), pinned);
  assert.equal((await side.evaluate(wwwTabs)).length, 3);
});

test('a leader that leaves seven or closes is dropped, the panel says so, and Retry opens a new leader on /7/', async (t) => {
  t.after(closeWww);
  await closeWww();
  const side = await panel(t);
  assert.ok(await side.until(live, 20000), JSON.stringify(await side.evaluate(shown)));
  const first = await side.evaluate(stored);
  await goTo(await targetOf(leaderUrl), `${www}/preview/x.html`);
  assert.ok(
    await side.until(`${stored}.then((id) => id === null)`, 10000),
    'leaving seven drops the stored leader'
  );
  assert.ok(await side.until(`${shown}.state === 'disconnected'`, 10000));
  assert.deepEqual(await side.evaluate(shown), {
    state: 'disconnected',
    src: 'about:blank',
    text: 'Disconnected from SLICC.',
    action: 'Retry',
  });
  await side.evaluate(`document.getElementById('cherry-status-action').click()`);
  assert.ok(await side.until(live, 20000), JSON.stringify(await side.evaluate(shown)));
  const second = await side.evaluate(stored);
  assert.notEqual(second, first);
  assert.equal(await side.evaluate(`chrome.tabs.get(${second}).then((tab) => tab.url)`), leaderUrl);
  await side.evaluate(`chrome.tabs.remove(${second}).then(() => true)`);
  assert.ok(await side.until(`${shown}.state === 'disconnected'`, 10000));
  assert.equal(await side.evaluate(stored), null);
});

test('a panel left on Show SLICC tab frames /os/ again once the leader commits a new seven document', async (t) => {
  t.after(closeWww);
  t.after(() => cookie('seven-refuses', '', 1));
  await closeWww();
  await cookie('seven-refuses', '1');
  const side = await panel(t);
  assert.ok(
    await side.until(`${shown}.state === 'tab'`, 30000),
    JSON.stringify(await side.evaluate(shown))
  );
  const loads = await side.evaluate('loads');
  await cookie('seven-refuses', '', 1);
  await goTo(await targetOf(leaderUrl), os);
  assert.ok(await side.until(live, 20000), JSON.stringify(await side.evaluate(shown)));
  assert.ok((await side.evaluate('loads')) > loads, 'the frame loaded again');
});

test('Show SLICC tab in a live panel activates the existing leader in another window', async (t) => {
  t.after(closeWww);
  await closeWww();
  const side = await panel(t);
  assert.ok(await side.until(live, 20000));
  const leader = await side.evaluate(stored);
  const panelWindow = await side.evaluate('chrome.windows.getCurrent().then((w) => w.id)');
  const leaderWindow = await side.evaluate(
    `chrome.windows.create({ tabId: ${leader} }).then((w) => w.id)`
  );
  assert.notEqual(panelWindow, leaderWindow);
  const blank = await side.evaluate(
    `chrome.tabs.create({ windowId: ${leaderWindow}, url: 'about:blank', active: true }).then((tab) => tab.id)`
  );
  try {
    await side.evaluate(
      `chrome.windows.update(${panelWindow}, { focused: true }).then(() => true)`
    );
    assert.equal(
      await side.evaluate(`chrome.tabs.get(${leader}).then((tab) => tab.active)`),
      false
    );
    assert.equal((await side.evaluate(shown)).action, 'Show SLICC tab');
    assert.ok(
      await side.evaluate(`(() => {
    const button = document.getElementById('cherry-status-action');
    const rect = button.getBoundingClientRect();
    if (document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) !== button) return false;
    button.click();
    return true;
  })()`)
    );
    assert.ok(
      await side.until(
        `chrome.tabs.get(${leader}).then((tab) => tab.active && tab.windowId === ${leaderWindow})`
      )
    );
    assert.deepEqual(
      (await side.evaluate(wwwTabs)).map((tab) => tab.id),
      [leader]
    );
  } finally {
    await side.evaluate(`chrome.tabs.remove(${blank})`);
  }
});

test('Show SLICC tab hides while the leader is the active tab in the panel’s window, and comes back when it isn’t', async (t) => {
  t.after(closeWww);
  await closeWww();
  const side = await panel(t);
  assert.ok(await side.until(live, 20000));
  const leader = await side.evaluate(stored);
  const own = await side.evaluate(
    'chrome.windows.getCurrent().then((w) => chrome.tabs.query({ active: true, windowId: w.id })).then(([tab]) => tab.id)'
  );
  const toolbar = `document.getElementById('cherry-status').hasAttribute('data-toolbar')`;
  await side.evaluate(
    `chrome.windows.getCurrent().then((w) => chrome.tabs.move(${leader}, { windowId: w.id, index: -1 })).then(() => true)`
  );
  await side.evaluate(`chrome.tabs.update(${own}, { active: true }).then(() => true)`);
  assert.ok(await side.until(`${shown}.action === 'Show SLICC tab' && ${toolbar}`));

  await side.evaluate(`chrome.tabs.update(${leader}, { active: true }).then(() => true)`);
  assert.ok(await side.until(`${shown}.action === null && !${toolbar}`));
  assert.equal((await side.evaluate(shown)).state, 'live');

  await side.evaluate(`chrome.tabs.update(${own}, { active: true }).then(() => true)`);
  assert.ok(await side.until(`${shown}.action === 'Show SLICC tab' && ${toolbar}`));
});

for (const [says, why] of [
  ['wrong-type', 'a message of another type'],
  ['elsewhere', 'the frame’s window on another origin'],
]) {
  test(`the panel ignores ${why}, and its own window, and falls back to Show SLICC tab`, async (t) => {
    await cookie('seven-says', says);
    t.after(() => cookie('seven-says', '', 1));
    t.after(closeWww);
    await closeWww();
    const side = await panel(t);
    assert.ok(await side.until(`${shown}.src === ${JSON.stringify(os)}`, 15000));
    await side.evaluate(`postMessage({ type: 'slicc-seven-panel', role: 'follower' }, '*'); true`);
    assert.ok(
      await side.until(`${shown}.state === 'tab'`, 30000),
      JSON.stringify(await side.evaluate(shown))
    );
    assert.equal((await side.evaluate('seen')).includes('live'), false);
  });
}

test('a seven that refuses the frame leaves the panel on Show SLICC tab, which brings the tab to the front', async (t) => {
  await cookie('seven-refuses', '1');
  t.after(() => cookie('seven-refuses', '', 1));
  t.after(closeWww);
  await closeWww();
  const side = await panel(t);
  assert.ok(
    await side.until(`${shown}.state === 'tab'`, 30000),
    JSON.stringify(await side.evaluate(shown))
  );
  assert.deepEqual(await side.evaluate(shown), {
    state: 'tab',
    src: os,
    text: 'SLICC runs in its tab. Reload that tab to use SLICC here, or open it.',
    action: 'Show SLICC tab',
  });
  await side.evaluate(`document.getElementById('cherry-status-action').click()`);
  assert.ok(
    await side.until(`${wwwTabs}.then((tabs) => tabs.length === 1 && tabs[0].active)`, 10000),
    JSON.stringify(await side.evaluate(wwwTabs))
  );
});
