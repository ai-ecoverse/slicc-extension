import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';
import { extId } from './extension-page.mjs';
import { close, fixture, frame, open } from './framebuster-pages.mjs';

const slicc = 'https://seven.sliccy.ai/';
const ordinary = [
  'sliccy.ai',
  'get.sliccy.ai',
  'mcpcat.sliccy.ai',
  'echo.sliccy.ai',
  'lease-pilot.sliccy.ai',
];
const protectedHosts = [
  'vault.sliccy.ai',
  'vault-preview.sliccy.ai',
  'vault-x.sliccy.ai',
  'www.sliccy.ai',
  'seven.sliccy.ai',
  'main--seven.sliccy.ai',
];
const elsewhere = ['deep.get.sliccy.ai', 'x.y.sliccy.ai', 'get.sliccy.ai.', 'vault.sliccy.ai.'];
const hop = (from, to) => `https://${from}/redirect?to=${encodeURIComponent(to)}`;
const tokenOf = (src) => /slicc-framebuster=([0-9a-f-]{36})$/.exec(src)[1];

let chrome;
before(async () => {
  chrome = await launch({ hosts: ['mcpcat.sliccy.ai'] });
});
after(() => chrome?.close());

async function worker(expression) {
  const { targetInfos } = await chrome.cdp.send('Target.getTargets');
  const target = targetInfos.find(
    (info) =>
      info.type === 'service_worker' && info.url === `chrome-extension://${extId}/background.js`
  );
  const { sessionId } = await chrome.cdp.send('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: true,
  });
  const answer = await chrome.cdp.send(
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true },
    sessionId
  );
  await chrome.cdp.send('Target.detachFromTarget', { sessionId });
  assert.equal(answer.exceptionDetails, undefined, JSON.stringify(answer.exceptionDetails));
  return answer.result.value;
}

function reached(host, path, search) {
  return chrome.site.seen.some(
    (seen) => seen.host === host && seen.path === path && seen.search === search
  );
}

function moving(src, move, wait = 1500) {
  const iframe = document.createElement('iframe');
  const reports = [];
  addEventListener('message', ({ source, data }) => {
    if (source === iframe.contentWindow && data?.framebuster) reports.push(data);
  });
  iframe.src = src;
  document.body.append(iframe);
  const settle = async (count) => {
    for (const until = Date.now() + wait; reports.length < count && Date.now() < until; )
      await new Promise((resolve) => setTimeout(resolve, 50));
  };
  return (async () => {
    await settle(1);
    const first = reports[0] ?? { refused: true };
    if (move.leader) {
      const loaded = new Promise((resolve) =>
        iframe.addEventListener('load', resolve, { once: true })
      );
      iframe.src = move.leader;
      await loaded;
    } else iframe.contentWindow.postMessage({ go: move.frame }, '*');
    await new Promise((resolve) => setTimeout(resolve, 300));
    await settle(2);
    iframe.remove();
    return { first, then: reports[1] ?? { refused: true } };
  })();
}

test('open frames the sliccy.ai apex and its ordinary hosts, in that frame only', async (t) => {
  const tab = await chrome.visit(t, slicc);
  for (const host of ordinary) {
    for (const name of ['deny', 'none']) {
      assert.deepEqual(await frame(tab, fixture(name, host)), { refused: true }, `${host} plain`);
      const { src, index, error } = await open(tab, fixture(name, host));
      assert.equal(error, undefined, host);
      const seen = await frame(tab, src);
      assert.equal(seen.framebuster, name, `${host} ${name}`);
      assert.equal(seen.href, fixture(name, host));
      await close(tab, index);
      if (name === 'deny')
        assert.deepEqual(await frame(tab, src), { refused: true }, `${host} after close`);
    }
  }
});

test('open refuses every other sliccy.ai host', async (t) => {
  const tab = await chrome.visit(t, slicc);
  for (const host of [...protectedHosts, 'deep.get.sliccy.ai', 'get.sliccy.ai.', 'sliccy.ai.']) {
    const { error } = await open(tab, fixture('deny', host));
    assert.match(error, new RegExp(`never frames ${host.replaceAll('.', '\\.')}`), host);
  }
});

test('a redirect from an ordinary sliccy.ai host onto a protected one stays refused', async (t) => {
  const tab = await chrome.visit(t, slicc);
  const along = await open(tab, hop('get.sliccy.ai', fixture('deny', 'echo.sliccy.ai')));
  assert.equal((await frame(tab, along.src)).framebuster, 'deny');
  await close(tab, along.index);
  const out = await open(tab, hop('sliccy.ai', fixture('deny')));
  assert.equal((await frame(tab, out.src)).framebuster, 'deny');
  await close(tab, out.index);
  const landings = [
    ...protectedHosts.filter((host) => host !== 'vault-x.sliccy.ai').map((to) => [to, 'deny']),
    ['vault.sliccy.ai', 'none'],
  ];
  for (const from of ['sliccy.ai', 'get.sliccy.ai']) {
    for (const [to, name] of landings) {
      const search = `n=${from}`;
      const away = await open(tab, hop(from, `${fixture(name, to)}?${search}`));
      assert.deepEqual(await frame(tab, away.src), { refused: true }, `${from} to ${to} ${name}`);
      assert.ok(reached(to, `/framebuster/${name}`, search), `the redirect reached ${to}`);
      await close(tab, away.index);
    }
  }
});

test('the frame moved from an ordinary sliccy.ai host onto a protected one stays refused', async (t) => {
  const tab = await chrome.visit(t, slicc);
  for (const to of ['vault.sliccy.ai', 'www.sliccy.ai']) {
    const { src, index } = await open(tab, fixture('go', 'get.sliccy.ai'));
    const mark = `#:~:slicc-framebuster=${tokenOf(src)}`;
    const byLeader = await tab.evaluate(moving, src, { leader: fixture('deny', to) + mark });
    assert.equal(byLeader.first.framebuster, 'go');
    assert.deepEqual(byLeader.then, { refused: true }, `leader to ${to}`);
    const byFrame = await tab.evaluate(moving, src, { frame: fixture('none', to) + mark });
    assert.equal(byFrame.first.framebuster, 'go');
    assert.deepEqual(byFrame.then, { refused: true }, `frame to ${to}`);
    await close(tab, index);
  }
  const { src, index } = await open(tab, fixture('go', 'get.sliccy.ai'));
  const mark = `#:~:slicc-framebuster=${tokenOf(src)}`;
  const along = await tab.evaluate(moving, src, {
    leader: fixture('deny', 'echo.sliccy.ai') + mark,
  });
  assert.equal(along.then.framebuster, 'deny', 'the leader moving it to an ordinary host');
  await close(tab, index);
});

test('no header or cookie rule covers a protected sliccy.ai document', async (t) => {
  const tab = await chrome.visit(t, slicc);
  const { src, index } = await open(tab, fixture('deny', 'get.sliccy.ai'));
  const token = tokenOf(src);
  const urls = Object.fromEntries(
    [...ordinary, ...protectedHosts, ...elsewhere, 'get.sliccy.ai.evil.test'].map((host) => [
      host,
      `https://${host}/framebuster/deny#:~:slicc-framebuster=${token}`,
    ])
  );
  const outcome = await worker(`(async () => {
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    const own = rules.filter((rule) => JSON.stringify(rule.condition).includes(${JSON.stringify(token)}));
    const tabId = own[0].condition.tabIds[0];
    const ids = own.map((rule) => rule.id);
    const cookies = rules.filter((rule) =>
      rule.action.requestHeaders?.some((header) => header.header === 'cookie') &&
      (JSON.stringify(rule.condition).includes(${JSON.stringify(token)}) || String(rule.condition.regexFilter).includes('sliccy'))
    );
    const matched = {};
    for (const [host, url] of Object.entries(${JSON.stringify(urls)})) {
      const { matchedRules } = await chrome.declarativeNetRequest.testMatchOutcome({
        url,
        type: 'sub_frame',
        tabId,
        initiator: ${JSON.stringify(new URL(slicc).origin)},
        responseHeaders: { 'x-frame-options': ['DENY'], 'content-security-policy': ['frame-ancestors'] },
      });
      matched[host] = [...new Set(matchedRules.filter((rule) => rule.rulesetId === '_session' && ids.includes(rule.ruleId)).map((rule) => rule.ruleId))].sort((a, b) => a - b);
    }
    const generic = own.filter((rule) => rule.condition.urlFilter).map((rule) => rule.id).sort((a, b) => a - b);
    const listing = Object.fromEntries(
      ${JSON.stringify(ordinary)}.map((host) => [host, own.filter((rule) => rule.condition.requestDomains?.includes(host)).map((rule) => rule.id).sort((a, b) => a - b)])
    );
    return { count: own.length, cookies: cookies.length, matched, generic, listing };
  })()`);
  assert.equal(outcome.cookies, 0, 'no cookie rule for an ordinary sliccy.ai frame');
  assert.equal(outcome.count, 6);
  for (const host of ordinary) {
    assert.equal(outcome.listing[host].length, 2, host);
    assert.deepEqual(outcome.matched[host], outcome.listing[host], host);
  }
  assert.equal(outcome.generic.length, 2);
  assert.deepEqual(outcome.matched['get.sliccy.ai.evil.test'], outcome.generic);
  for (const host of [...protectedHosts, ...elsewhere])
    assert.deepEqual(outcome.matched[host], [], host);
  await close(tab, index);
});
