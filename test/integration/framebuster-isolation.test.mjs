import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';
import {
  bios,
  close,
  fixture,
  frame,
  isolate,
  isolation,
  open,
  os,
  panel,
  pinned,
} from './framebuster-pages.mjs';

const plainSeven = 'https://seven.sliccy.ai/';
const elsewhere = 'https://ordinary.test/';
const isolatedElsewhere = 'https://ordinary.test/framebuster-isolated';
const kitWait = 10000;
const signedIn = { cookies: ['fb-none'] };
const underCredentialless = {
  img: true,
  imgCorp: true,
  imgCookie: false,
  imgOwnCookie: true,
  script: true,
  font: true,
  frame: false,
  frameCredentialless: true,
  worker: false,
  fetchOwn: signedIn,
  fetchCross: signedIn,
};

let chrome;
let installing;
let cookied;
before(async () => {
  chrome = await launch();
});
after(() => chrome?.close());

function installed(t) {
  installing ??= isolate(chrome, t).then(({ installed }) => {
    if (installed.error) throw new Error(`the bios worker did not install: ${installed.error}`);
    return installed;
  });
  return installing;
}

async function cookies(t) {
  cookied ??= (async () => {
    for (const host of ['other.test', 'ordinary.test']) {
      await chrome.visit(t, `https://${host}/framebuster-kit/set-cookies`);
    }
  })();
  return cookied;
}

async function seven(t, href = os) {
  await installed(t);
  const tab = await chrome.visit(t, href);
  const seen = await isolation(tab);
  assert.equal(seen.servedFrom, 'opfs', `${href} is served by the bios worker`);
  return tab;
}

function report(t, label, value) {
  t.diagnostic(`${label}: ${JSON.stringify(value)}`);
}

test('the vendored bios worker is slicc-bios at its pinned commit', async () => {
  const { repository, commit, files, blobs } = await pinned();
  assert.equal(repository, 'ai-ecoverse/slicc-bios');
  assert.match(commit, /^[0-9a-f]{40}$/);
  assert.ok(Object.hasOwn(files, 'sw.js'));
  assert.deepEqual(blobs, files);
});

test("seven's isolation comes from the bios worker, not the server", async (t) => {
  for (const href of [plainSeven, bios, os]) {
    const tab = await chrome.visit(t, href);
    const seen = await isolation(tab);
    report(t, `before the bios worker, ${href}`, seen);
    assert.equal(seen.crossOriginIsolated, false, href);
    assert.equal(seen.coep, null, href);
    await tab.close();
  }
  const { installed: done } = await isolate(chrome, t);
  report(t, 'bios worker', done);
  assert.equal(done.error, undefined);
  installing = Promise.resolve(done);
  const tab = await chrome.visit(t, os);
  const seen = await isolation(tab);
  report(t, `under the bios worker, ${os}`, seen);
  assert.deepEqual(
    {
      crossOriginIsolated: seen.crossOriginIsolated,
      controlled: seen.controlled,
      servedFrom: seen.servedFrom,
      coop: seen.coop,
      coep: seen.coep,
      corp: seen.corp,
    },
    {
      crossOriginIsolated: true,
      controlled: true,
      servedFrom: 'opfs',
      coop: 'same-origin',
      coep: 'require-corp',
      corp: 'same-origin',
    }
  );
});

test("what a cross-origin document needs to load in a plain iframe under seven's isolation", async (t) => {
  await cookies(t);
  const tab = await seven(t);
  const shown = {};
  for (const query of [
    '',
    '?coep=unsafe-none',
    '?coep=credentialless&corp=none',
    '?coep=require-corp&corp=none',
    '?coep=credentialless',
    '?coep=require-corp',
  ]) {
    shown[query || 'none'] = await frame(tab, `${fixture('signed')}${query}`);
  }
  report(t, 'signed fixture by its own headers', shown);
  assert.deepEqual(shown.none, { refused: true });
  assert.deepEqual(shown['?coep=unsafe-none'], { refused: true });
  assert.deepEqual(shown['?coep=credentialless&corp=none'], { refused: true });
  assert.deepEqual(shown['?coep=require-corp&corp=none'], { refused: true });
  assert.equal(shown['?coep=credentialless'].framebuster, 'signed');
  assert.equal(shown['?coep=require-corp'].framebuster, 'signed');
});

test('cookies a cross-site frame gets: SameSite=None, not Lax', async (t) => {
  await cookies(t);
  const plain = await chrome.visit(t, plainSeven);
  const unisolated = await frame(plain, `${fixture('signed')}?coep=credentialless`);
  report(t, 'plain seven page', unisolated);
  const tab = await seven(t);
  const isolated = await frame(tab, `${fixture('signed')}?coep=credentialless`);
  report(t, 'isolated seven page', isolated);
  for (const seen of [unisolated, isolated]) {
    assert.equal(seen.signedIn, true);
    assert.ok(seen.server.includes('fb-none'));
    assert.ok(!seen.server.includes('fb-lax'), 'a Lax cookie is not sent to a cross-site frame');
    assert.ok(seen.doc.includes('fb-none'));
    assert.ok(!seen.doc.includes('fb-lax'), 'nor readable there');
  }
});

test("a framed document's own COEP decides what it can load inside", async (t) => {
  await cookies(t);
  const tab = await seven(t);
  const credentialless = await frame(tab, `${fixture('kit')}?coep=credentialless`, kitWait);
  report(t, 'kit with COEP credentialless', credentialless);
  const requireCorp = await frame(tab, `${fixture('kit')}?coep=require-corp`, kitWait);
  report(t, 'kit with COEP require-corp', requireCorp);
  assert.deepEqual(credentialless.results, underCredentialless);
  assert.deepEqual(requireCorp.results, {
    ...underCredentialless,
    img: false,
    script: false,
  });
});

test("a registered frame that needs a cookie renders signed in under seven's isolation", async (t) => {
  await cookies(t);
  const tab = await seven(t);
  const { src, index } = await open(tab, fixture('signed'));
  const seen = await frame(tab, src);
  report(t, 'registered signed frame', seen);
  assert.equal(seen.framebuster, 'signed');
  assert.equal(seen.signedIn, true);
  assert.equal(seen.href, fixture('signed'));
  await close(tab, index);
});

test("the framing rows still lift under seven's isolation", async (t) => {
  const tab = await seven(t);
  for (const name of ['deny', 'none', 'kept', 'split', 'open']) {
    assert.deepEqual(await frame(tab, fixture(name)), { refused: true }, `plain ${name}`);
    const { src, index } = await open(tab, fixture(name));
    const seen = await frame(tab, src);
    assert.equal(seen.framebuster, name, name);
    assert.equal(seen.unsafe, name !== 'kept', `${name} CSP`);
    await close(tab, index);
  }
  const hop = (to) => `https://ordinary.test/redirect?to=${encodeURIComponent(to)}`;
  const out = await open(tab, hop(fixture('deny')));
  assert.equal((await frame(tab, out.src)).framebuster, 'deny');
  const vault = await open(tab, hop(fixture('deny', 'vault.sliccy.ai')));
  assert.deepEqual(await frame(tab, vault.src), { refused: true });
  await close(tab, out.index);
  await close(tab, vault.index);
});

test('inside a registered frame: what loads and what does not', async (t) => {
  await cookies(t);
  const tab = await seven(t);
  const { src, index } = await open(tab, fixture('kit'));
  const isolated = await frame(tab, src, kitWait);
  report(t, 'registered kit on the isolated seven page', isolated);
  await close(tab, index);
  const plain = await chrome.visit(t, plainSeven);
  const other = await open(plain, fixture('kit'));
  const unisolated = await frame(plain, other.src, kitWait);
  report(t, 'registered kit on a plain seven page', unisolated);
  await close(plain, other.index);
  const registered = { ...underCredentialless, fetchOwn: { cookies: ['fb-lax', 'fb-none'] } };
  assert.equal(isolated.framebuster, 'kit');
  assert.deepEqual(isolated.results, registered);
  assert.equal(unisolated.framebuster, 'kit');
  assert.deepEqual(unisolated.results, registered);
});

test('frames that are not registered keep their headers', async (t) => {
  const tab = await seven(t);
  const { src, index } = await open(tab, fixture('open'));
  assert.equal((await frame(tab, src)).framebuster, 'open', 'the registered frame loads');
  assert.deepEqual(await frame(tab, fixture('open')), { refused: true }, 'a plain iframe');
  assert.deepEqual(await frame(tab, src.split('#')[0]), { refused: true }, 'without the marker');
  const guess = `${fixture('open')}#:~:slicc-framebuster=${crypto.randomUUID()}`;
  assert.deepEqual(await frame(tab, guess), { refused: true }, 'a guessed marker');
  const another = await seven(t, `${os}?other`);
  assert.deepEqual(await frame(another, src), { refused: true }, 'another tab');
  await another.close();
  const outside = await chrome.visit(t, isolatedElsewhere);
  assert.equal(
    (await frame(outside, `${fixture('signed')}?coep=credentialless`)).framebuster,
    'signed',
    'the non-SLICC page frames what allows it'
  );
  assert.deepEqual(await frame(outside, src), { refused: true }, 'a non-SLICC page');
  await outside.close();
  assert.equal(await close(tab, index), true);
  assert.deepEqual(await frame(tab, src), { refused: true }, 'after close');
});

test('a second frame with the same src in the same tab is lifted like today', async (t) => {
  const tab = await seven(t);
  const { src, index } = await open(tab, fixture('open'));
  const shown = await tab.evaluate(async (src) => {
    const frames = [document.createElement('iframe'), document.createElement('iframe')];
    const heard = new Set();
    addEventListener('message', ({ source, data }) => {
      const at = frames.findIndex((iframe) => iframe.contentWindow === source);
      if (at >= 0 && data?.framebuster) heard.add(at);
    });
    for (const iframe of frames) {
      iframe.src = src;
      document.body.append(iframe);
    }
    for (const until = Date.now() + 5000; heard.size < 2 && Date.now() < until; ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    for (const iframe of frames) iframe.remove();
    return [...heard].sort();
  }, src);
  assert.deepEqual(shown, [0, 1]);
  await close(tab, index);
});

test("scope panel lifts only in the side panel, under seven's isolation", async (t) => {
  await cookies(t);
  await installed(t);
  const side = await panel(chrome, t, elsewhere);
  const seen = await side.isolation();
  report(t, 'side panel /os/', seen);
  assert.equal(seen.servedFrom, 'opfs');
  assert.equal(seen.coep, 'require-corp');
  const leader = await seven(t);
  const panelled = await open(leader, fixture('signed'), { scope: 'panel' });
  const tabbed = await open(leader, fixture('signed'));
  assert.deepEqual(await side.frame(fixture('open')), { refused: true });
  assert.deepEqual(await side.frame(fixture('signed')), { refused: true });
  const shown = await side.frame(panelled.src);
  assert.equal(shown.framebuster, 'signed');
  assert.equal(shown.signedIn, true);
  assert.deepEqual(await side.frame(tabbed.src), { refused: true });
  assert.deepEqual(await frame(leader, panelled.src), { refused: true });
  assert.equal((await frame(leader, tabbed.src)).signedIn, true);
  await close(leader, panelled.index);
  assert.deepEqual(await side.frame(panelled.src), { refused: true });
  await close(leader, tabbed.index);
});
