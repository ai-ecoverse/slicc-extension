import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';
import { marker } from './framebuster-cookie-pages.mjs';
import { close, isolate, isolation, open, os, panel } from './framebuster-pages.mjs';

const hosts = ['www.example.com', 'api.example.com', 'example.org'];
const doc = (query, host = 'www.example.com') => `https://${host}/fbc/doc?${query}`;
const plain = (n, host) => doc(`frameable&n=${n}`, host);
const signedIn = ['ex-default', 'ex-domain', 'ex-hidden', 'ex-lax', 'ex-none', 'ex-strict'];
const sameSiteNone = ['ex-none'];
const nativeThirdParty = {
  own: sameSiteNone,
  deep: sameSiteNone,
  post: sameSiteNone,
  omit: [],
  sibling: [],
  cross: ['org-none'],
  img: false,
  worker: sameSiteNone,
};

let chrome;
let planting;
before(async () => {
  chrome = await launch({ hosts });
});
after(() => chrome?.close());

function plant(t) {
  planting ??= (async () => {
    const { installed } = await isolate(chrome, t);
    if (installed.error) throw new Error(`the bios worker did not install: ${installed.error}`);
    for (const host of hosts) {
      await chrome.visit(t, `https://${host}/fbc/set`, { expectExtension: false });
    }
  })();
  return planting;
}

async function seven(t, href = os) {
  await plant(t);
  const tab = await chrome.visit(t, href);
  assert.equal((await isolation(tab)).servedFrom, 'opfs');
  return tab;
}

async function watching(src, { count = 1, wait = 5000 } = {}) {
  const iframe = document.createElement('iframe');
  const reports = [];
  const heard = ({ source, data }) => {
    if (source === iframe.contentWindow && data?.framebuster) reports.push(data);
  };
  addEventListener('message', heard);
  iframe.src = src;
  document.body.append(iframe);
  const until = Date.now() + wait;
  while (reports.length < count && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  removeEventListener('message', heard);
  iframe.remove();
  return reports;
}

async function shown(page, src, options) {
  const reports = await page.evaluate(watching, src, options ?? {});
  assert.ok(reports.length > 0, `${src} reported`);
  return options?.count ? reports : reports[0];
}

const hits = (host, n) =>
  chrome.site.cookieLog.filter(
    (entry) => entry.host === host && new URLSearchParams(entry.search).get('n') === n
  );

async function jar(t) {
  const tab = await chrome.visit(t, 'https://www.example.com/fbc/echo', {
    expectExtension: false,
  });
  return JSON.parse(await tab.evaluate(() => document.body.textContent)).cookies;
}

test('without a framebuster frame, a frame of the site gets only its SameSite=None cookies', async (t) => {
  const tab = await seven(t);
  const seen = await shown(tab, plain('baseline'));
  assert.deepEqual(seen.server, sameSiteNone);
  assert.equal(seen.signedIn, false);
  assert.deepEqual(seen.results, nativeThirdParty);
});

test("a framebuster frame is sent the user's Lax, Strict and default cookies and renders signed in", async (t) => {
  const tab = await seven(t);
  const { src, index } = await open(tab, doc('n=signed'));
  assert.equal(src.includes(marker), false, 'no cookie value in src');
  const seen = await shown(tab, src);
  assert.equal(seen.signedIn, true);
  assert.deepEqual(seen.server, signedIn, 'the document request');
  assert.deepEqual(seen.results.own, signedIn, 'same-origin fetch');
  assert.deepEqual(seen.results.post, signedIn, 'same-origin POST');
  assert.deepEqual(seen.results.deep, ['ex-deep', ...signedIn], 'a Path cookie on its path');
  assert.deepEqual(seen.results.worker, signedIn, 'a dedicated worker');
  assert.equal(seen.results.img, true, 'an image that needs a Lax cookie');
  assert.deepEqual(
    seen.results.sibling,
    [],
    'a same-site origin gets what a cross-site frame gets'
  );
  assert.deepEqual(
    seen.results.cross,
    ['org-none'],
    'a cross-site request gets SameSite=None only'
  );
  assert.deepEqual(seen.doc, sameSiteNone, 'document.cookie is unchanged');
  assert.equal(await close(tab, index), true);
});

test('another tab, a non-SLICC page and a frame after close() get no extra cookies', async (t) => {
  const tab = await seven(t);
  const { src, index } = await open(tab, doc('n=scoped'));
  assert.equal((await shown(tab, src)).signedIn, true);
  const other = await seven(t, `${os}?other`);
  assert.deepEqual((await shown(other, plain('othertab'))).results, nativeThirdParty);
  await other.close();
  const outside = await chrome.visit(t, 'https://ordinary.test/framebuster-isolated', {
    expectExtension: false,
  });
  assert.deepEqual((await shown(outside, plain('outside'))).results, nativeThirdParty);
  await outside.close();
  assert.equal(await close(tab, index), true);
  const closed = await shown(tab, plain('closed'));
  assert.deepEqual(closed.server, sameSiteNone);
  assert.deepEqual(closed.results, nativeThirdParty);
});

test("another frame of the same site in SLICC's tab gets the cookies on its requests while a framebuster frame of that site is open", async (t) => {
  const tab = await seven(t);
  const { src, index } = await open(tab, doc('n=held'));
  await tab.evaluate((src) => {
    const iframe = document.createElement('iframe');
    iframe.id = 'held';
    iframe.src = src;
    document.body.append(iframe);
  }, src);
  const seen = await shown(tab, plain('sibling'));
  assert.deepEqual(seen.server, sameSiteNone, 'its document request does not');
  assert.deepEqual(seen.results.own, signedIn);
  assert.deepEqual(seen.results.omit, signedIn, "fetch credentials: 'omit' is not honoured");
  await tab.evaluate(() => document.getElementById('held')?.remove());
  await close(tab, index);
});

test("a redirect never carries one host's cookies to another", async (t) => {
  const tab = await seven(t);
  const hop = (to, n) => `https://www.example.com/fbc/redirect?n=${n}&to=${encodeURIComponent(to)}`;
  const away = await open(tab, hop(doc('frameable&n=away', 'example.org'), 'hopaway'));
  const landed = await shown(tab, away.src);
  assert.equal(landed.host, 'example.org');
  assert.deepEqual(hits('www.example.com', 'hopaway')[0].cookies, signedIn);
  assert.deepEqual(hits('example.org', 'away')[0].cookies, ['org-none']);
  await close(tab, away.index);
  const sibling = await open(tab, hop(doc('frameable&n=api', 'api.example.com'), 'hopapi'));
  assert.equal((await shown(tab, sibling.src)).host, 'api.example.com');
  assert.deepEqual(hits('api.example.com', 'api')[0].cookies, []);
  await close(tab, sibling.index);
  const vault = await open(tab, hop('https://vault.sliccy.ai/fbc/doc?n=vault', 'hopvault'));
  await tab.evaluate(watching, vault.src, { wait: 2000 });
  assert.ok(hits('vault.sliccy.ai', 'vault').length > 0, 'the redirect reached the vault');
  for (const entry of hits('vault.sliccy.ai', 'vault')) {
    assert.equal(
      entry.cookies.some((name) => name.startsWith('ex-')),
      false
    );
  }
  await close(tab, vault.index);
});

test('the framed page navigating itself: same site with the cookies, another site with SameSite=None only', async (t) => {
  const tab = await seven(t);
  const same = await open(tab, doc(`n=selfstart&go=${encodeURIComponent(plain('self'))}`));
  const [, self] = await shown(tab, same.src, { count: 2 });
  assert.equal(self.path, '/fbc/doc?frameable&n=self');
  assert.deepEqual(self.server, signedIn);
  await close(tab, same.index);
  const cross = await open(
    tab,
    doc(`n=crossstart&go=${encodeURIComponent(plain('crossed', 'example.org'))}`)
  );
  const [, crossed] = await shown(tab, cross.src, { count: 2 });
  assert.equal(crossed.host, 'example.org');
  assert.deepEqual(crossed.server, ['org-none'], 'no Lax cookie for another site');
  await close(tab, cross.index);
});

test("Set-Cookie from a framebuster frame is stored as the site's own cookie", async (t) => {
  const tab = await seven(t);
  const setter = await open(tab, doc('set=fresh&n=setter'));
  await shown(tab, setter.src);
  await close(tab, setter.index);
  const stored = await jar(t);
  for (const name of ['ex-new', 'ex-newdefault', 'ex-newnone'])
    assert.ok(stored.includes(name), `${name} is sent to a top-level visit`);
  const next = await seven(t);
  const again = await open(next, doc('n=again'));
  const seen = await shown(next, again.src);
  for (const name of ['ex-new', 'ex-newdefault', 'ex-newnone'])
    assert.ok(seen.server.includes(name), `${name} is sent to the next framebuster frame`);
  const unset = await open(next, doc('set=unset&n=unset'));
  await shown(next, unset.src);
  await close(next, unset.index);
  assert.equal((await jar(t)).includes('ex-new'), false, "the site's Max-Age=0 removes it");
  await close(next, again.index);
});

test('Set-Cookie from a frame that is not the framebuster frame is not stored', async (t) => {
  const tab = await seven(t);
  const { src, index } = await open(tab, doc('n=owner'));
  await tab.evaluate((src) => {
    const iframe = document.createElement('iframe');
    iframe.id = 'owner';
    iframe.src = src;
    document.body.append(iframe);
  }, src);
  await shown(tab, plain('plainsetter').replace('frameable', 'frameable&set=plain'));
  await tab.evaluate(() => document.getElementById('owner')?.remove());
  await close(tab, index);
  assert.equal((await jar(t)).includes('ex-plainset'), false);
});

test('scope panel: the side panel frame is sent the cookies, the tab gets no request rule', async (t) => {
  await plant(t);
  const side = await panel(chrome, t, 'https://ordinary.test/');
  const leader = await seven(t);
  const marked = await open(leader, doc('set=panel&n=side'), { scope: 'panel' });
  const seen = await side.frame(marked.src, 5000);
  assert.equal(seen.signedIn, true);
  assert.deepEqual(
    seen.server.filter((name) => signedIn.includes(name)),
    signedIn
  );
  assert.deepEqual((await side.frame(plain('sideplain'), 5000)).server.includes('ex-lax'), false);
  assert.deepEqual((await shown(leader, plain('panelopen'))).results.own.includes('ex-lax'), false);
  await close(leader, marked.index);
  assert.ok((await jar(t)).includes('ex-panelset'), 'its Set-Cookie is stored');
});
