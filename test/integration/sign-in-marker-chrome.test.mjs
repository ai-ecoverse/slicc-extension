import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';
import { install } from './client.mjs';
import { extId } from './extension-page.mjs';

let chrome;
before(async () => {
  chrome = await launch();
});
after(() => chrome?.close());

const marker = () => `about:blank#slicc-sign-in-${randomBytes(24).toString('base64url')}`;

async function seven(t) {
  const page = await chrome.visit(t, `https://seven.sliccy.ai/?signin=${Date.now()}`);
  await page.evaluate(install, 'seven', extId);
  await page.evaluate(() => h.cdp.send('Target.setDiscoverTargets', { discover: true }));
  return page;
}

async function gesture(page, expression) {
  const { result, exceptionDetails } = await page.send('Runtime.evaluate', {
    expression,
    userGesture: true,
    returnByValue: true,
  });
  assert.equal(exceptionDetails, undefined, JSON.stringify(exceptionDetails));
  return result.value;
}

function listing(page, before) {
  return page.evaluate(async (before) => {
    const known = new Set(before);
    const fresh = await h.until(async () => {
      const { targetInfos } = await h.cdp.send('Target.getTargets');
      const found = targetInfos.filter((info) => !known.has(info.targetId));
      return found.length ? found : undefined;
    });
    return fresh ?? [];
  }, before);
}

function known(page) {
  return page.evaluate(async () =>
    (await h.cdp.send('Target.getTargets')).targetInfos.map((info) => info.targetId)
  );
}

function seen(page, targetId, url) {
  return page.evaluate(
    async (targetId, url) => {
      const listed = await h.until(async () => {
        const { targetInfos } = await h.cdp.send('Target.getTargets');
        const info = targetInfos.find((entry) => entry.targetId === targetId);
        return info?.url === url ? info : undefined;
      });
      const { targetInfo } = await h.cdp.send('Target.getTargetInfo', { targetId });
      const events = h.events
        .filter(
          (event) =>
            (event.method === 'Target.targetCreated' ||
              event.method === 'Target.targetInfoChanged') &&
            event.params?.targetInfo?.targetId === targetId
        )
        .map((event) => event.params.targetInfo.url);
      return { listed: listed?.url, info: targetInfo.url, events };
    },
    targetId,
    url
  );
}

async function popped(t, page, url, features) {
  const before = await known(page);
  await gesture(
    page,
    `(globalThis.popups ??= []).push(window.open(${JSON.stringify(url)}, ${JSON.stringify(features[0])}, ${JSON.stringify(features[1])})), true`
  );
  const fresh = await listing(page, before);
  assert.equal(fresh.length, 1, JSON.stringify(fresh));
  const { targetId } = fresh[0];
  t.after(() => page.evaluate((id) => h.close(id), targetId).catch(() => undefined));
  return targetId;
}

const kinds = [
  ['a popup with an opener', ['slicc-sign-in', 'popup,width=520,height=720']],
  ['a noopener popup', ['_blank', 'noopener,popup,width=520,height=720']],
];

for (const [label, features] of kinds) {
  test(`seven's sign-in marker on ${label} is listed by the extension`, async (t) => {
    const page = await seven(t);
    const url = marker();
    const targetId = await popped(t, page, url, features);
    const found = await seen(page, targetId, url);
    assert.equal(found.listed, url, 'Target.getTargets');
    assert.equal(found.info, url, 'Target.getTargetInfo');
    assert.ok(found.events.includes(url), `discovery events: ${JSON.stringify(found.events)}`);
    assert.equal(found.events.at(-1), url, `last discovery event: ${JSON.stringify(found.events)}`);
  });

  test(`a near-miss marker on ${label} stays plain about:blank`, async (t) => {
    const page = await seven(t);
    const urls = [
      'about:blank#other',
      `${marker()}.x`,
      `about:blank#slicc-sign-in-${'a'.repeat(65)}`,
    ];
    for (const [index, url] of urls.entries()) {
      const name = features[0] === '_blank' ? '_blank' : `${features[0]}-${index}`;
      const targetId = await popped(t, page, url, [name, features[1]]);
      const found = await seen(page, targetId, 'about:blank');
      assert.equal(found.listed, 'about:blank', `${url} Target.getTargets`);
      assert.equal(found.info, 'about:blank', `${url} Target.getTargetInfo`);
      assert.equal(
        found.events.some((event) => event !== 'about:blank'),
        false,
        `${url} discovery events: ${JSON.stringify(found.events)}`
      );
    }
  });
}

test("seven's sign-in popup is listed by its new document once it navigates away", async (t) => {
  const page = await seven(t);
  const url = marker();
  const targetId = await popped(t, page, url, kinds[0][1]);
  assert.equal((await seen(page, targetId, url)).listed, url);
  const landing = `https://ordinary.test/landing?signin=${Date.now()}`;
  await page.evaluate((landing) => {
    globalThis.popups.at(-1).location.href = landing;
  }, landing);
  const found = await seen(page, targetId, landing);
  assert.equal(found.listed, landing, 'Target.getTargets');
  assert.equal(found.info, landing, 'Target.getTargetInfo');
  assert.equal(found.events.at(-1), landing, JSON.stringify(found.events));
});
