import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { launch } from './chrome.mjs';
import { extId } from './extension-page.mjs';

const slicc = 'https://seven.sliccy.ai/';
const elsewhere = 'https://ordinary.test/';
const os = 'https://www.sliccy.ai/os/';
const fixture = (name, host = 'other.test') => `https://${host}/framebuster/${name}`;

let chrome;
before(async () => {
  chrome = await launch();
});
after(() => chrome?.close());

function open(page, url, options) {
  return page.evaluate(
    async (url, options) => {
      try {
        const frame = await globalThis.sliccExtension.framebuster.open(url, options ?? undefined);
        globalThis.__framebusters ??= [];
        globalThis.__framebusters.push(frame);
        return { src: frame.src, index: globalThis.__framebusters.length - 1 };
      } catch (error) {
        return { error: error.message };
      }
    },
    url,
    options
  );
}

function close(page, index) {
  return page.evaluate(async (index) => {
    const frame = globalThis.__framebusters[index];
    let ended = false;
    void frame.closed.then(() => {
      ended = true;
    });
    await frame.close();
    return ended || (await frame.closed.then(() => true));
  }, index);
}

async function framing(src) {
  const iframe = document.createElement('iframe');
  let report = null;
  const heard = ({ source, data }) => {
    if (source === iframe.contentWindow && data?.framebuster) report = data;
  };
  addEventListener('message', heard);
  const loaded = new Promise((resolve) => iframe.addEventListener('load', resolve, { once: true }));
  iframe.src = src;
  document.body.append(iframe);
  await loaded;
  const until = Date.now() + 1500;
  while (!report && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
  removeEventListener('message', heard);
  iframe.remove();
  return report ?? { refused: true };
}

function frame(page, src) {
  return page.evaluate(framing, src);
}

async function targets(match) {
  const { targetInfos } = await chrome.cdp.send('Target.getTargets');
  return targetInfos.filter(match);
}

async function panel(t) {
  const start = await chrome.visit(t, elsewhere);
  const opener = await start.tab();
  const helper = `chrome-extension://${extId}/manifest.json`;
  await opener.send('Page.navigate', { url: helper });
  await opener.until(
    (href) => location.href === href && document.readyState === 'complete',
    helper
  );
  const frameOf = (info) => info.type === 'iframe' && info.url === os;
  const before = new Set((await targets(frameOf)).map((info) => info.targetId));
  await opener.send('Runtime.evaluate', {
    expression:
      'chrome.windows.getCurrent().then((w) => chrome.sidePanel.open({ windowId: w.id })).then(() => true)',
    awaitPromise: true,
    userGesture: true,
  });
  let target;
  for (const deadline = Date.now() + 15000; !target; ) {
    [target] = (await targets(frameOf)).filter((info) => !before.has(info.targetId));
    if (!target && Date.now() > deadline) throw new Error('the side panel never framed /os/');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const { sessionId } = await chrome.cdp.send('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: true,
  });
  t.after(() =>
    opener
      .send('Runtime.evaluate', {
        expression:
          'chrome.windows.getCurrent().then((w) => chrome.sidePanel.close({ windowId: w.id }))',
        awaitPromise: true,
      })
      .catch(() => undefined)
  );
  return {
    async frame(src) {
      const answer = await chrome.cdp.send(
        'Runtime.evaluate',
        {
          expression: `(${framing})(${JSON.stringify(src)})`,
          awaitPromise: true,
          returnByValue: true,
        },
        sessionId
      );
      return answer.result.value;
    },
  };
}

test('the API is on seven pages, versioned, frozen', async (t) => {
  const tab = await chrome.visit(t, slicc);
  const shape = await tab.evaluate(() => ({
    version: globalThis.sliccExtension.framebuster.version,
    frozen: Object.isFrozen(globalThis.sliccExtension.framebuster),
    open: typeof globalThis.sliccExtension.framebuster.open,
  }));
  assert.deepEqual(shape, { version: 1, frozen: true, open: 'function' });
});

test('plain iframes on a SLICC page still refuse both fixtures', async (t) => {
  const tab = await chrome.visit(t, slicc);
  assert.deepEqual(await frame(tab, fixture('deny')), { refused: true });
  assert.deepEqual(await frame(tab, fixture('none')), { refused: true });
});

test('a guessed marker does not lift anything', async (t) => {
  const tab = await chrome.visit(t, slicc);
  const guess = `${fixture('deny')}#:~:slicc-framebuster=${crypto.randomUUID()}`;
  assert.deepEqual(await frame(tab, guess), { refused: true });
});

test('a framebuster frame shows X-Frame-Options: DENY and hides its marker', async (t) => {
  const tab = await chrome.visit(t, slicc);
  const { src, index } = await open(tab, fixture('deny'));
  assert.match(
    src,
    /^https:\/\/other\.test\/framebuster\/deny#:~:slicc-framebuster=[0-9a-f-]{36}$/
  );
  const report = await frame(tab, src);
  assert.equal(report.framebuster, 'deny');
  assert.equal(report.href, fixture('deny'), 'Chrome strips the fragment directive');
  assert.equal(await close(tab, index), true);
});

test("a framebuster frame shows frame-ancestors 'none', without that CSP", async (t) => {
  const tab = await chrome.visit(t, slicc);
  const { src, index } = await open(tab, fixture('none'));
  const report = await frame(tab, src);
  assert.equal(report.framebuster, 'none');
  assert.equal(report.unsafe, true, 'a CSP with frame-ancestors is removed whole');
  await close(tab, index);
});

test('a CSP without frame-ancestors stays on a framebuster frame', async (t) => {
  const tab = await chrome.visit(t, slicc);
  const { src, index } = await open(tab, fixture('kept'));
  const report = await frame(tab, src);
  assert.equal(report.framebuster, 'kept');
  assert.equal(report.unsafe, false);
  await close(tab, index);
});

test('frame-ancestors in a second CSP header, in any case, is lifted too', async (t) => {
  const tab = await chrome.visit(t, slicc);
  assert.deepEqual(await frame(tab, fixture('split')), { refused: true });
  const { src, index } = await open(tab, fixture('split'));
  const report = await frame(tab, src);
  assert.equal(report.framebuster, 'split');
  assert.equal(report.unsafe, true);
  await close(tab, index);
});

test('the frame keeps its own fragment and existing directives', async (t) => {
  const tab = await chrome.visit(t, slicc);
  const { src, index } = await open(tab, `${fixture('deny')}#top:~:text=deny`);
  assert.match(src, /#top:~:text=deny&slicc-framebuster=[0-9a-f-]{36}$/);
  const report = await frame(tab, src);
  assert.equal(report.framebuster, 'deny');
  assert.equal(report.href, `${fixture('deny')}#top`);
  await close(tab, index);
});

test('a redirect keeps the lift, but never onto sliccy.ai', async (t) => {
  const tab = await chrome.visit(t, slicc);
  const hop = (to) => `https://ordinary.test/redirect?to=${encodeURIComponent(to)}`;
  const out = await open(tab, hop(fixture('deny')));
  assert.equal((await frame(tab, out.src)).framebuster, 'deny');
  const vault = await open(tab, hop(fixture('deny', 'vault.sliccy.ai')));
  assert.deepEqual(await frame(tab, vault.src), { refused: true });
  await close(tab, out.index);
  await close(tab, vault.index);
});

test('after close, the same src is refused again', async (t) => {
  const tab = await chrome.visit(t, slicc);
  const { src, index } = await open(tab, fixture('deny'));
  assert.equal(await close(tab, index), true);
  assert.deepEqual(await frame(tab, src), { refused: true });
});

test('the src only works in the tab that asked for it', async (t) => {
  const tab = await chrome.visit(t, slicc);
  const { src, index } = await open(tab, fixture('deny'));
  const other = await chrome.visit(t, `${slicc}?other`);
  assert.deepEqual(await frame(other, src), { refused: true });
  await other.close();
  await close(tab, index);
});

test('the src does not work on a non-SLICC page', async (t) => {
  const tab = await chrome.visit(t, slicc);
  const { src, index } = await open(tab, fixture('deny'));
  const other = await chrome.visit(t, elsewhere);
  assert.deepEqual(await frame(other, fixture('deny')), { refused: true });
  assert.deepEqual(await frame(other, fixture('none')), { refused: true });
  assert.deepEqual(await frame(other, src), { refused: true });
  await other.close();
  await close(tab, index);
});

test('the page leaving drops its rules', async (t) => {
  const tab = await chrome.visit(t, slicc);
  const { src } = await open(tab, fixture('deny'));
  await tab.goto(`${slicc}?again`);
  await tab.until(() => 'sliccExtension' in globalThis && location.search === '?again');
  assert.deepEqual(await frame(tab, src), { refused: true });
});

test('open refuses what it must not frame', async (t) => {
  const tab = await chrome.visit(t, slicc);
  const refusals = {
    'https://vault.sliccy.ai/framebuster/deny': /never frames sliccy\.ai/,
    'https://www.sliccy.ai./7/': /never frames sliccy\.ai/,
    'https://sliccy.ai/': /never frames sliccy\.ai/,
    'javascript:alert(1)': /http\(s\) only/,
    'data:text/html,x': /http\(s\) only/,
    '/relative': /absolute URL/,
  };
  for (const [url, why] of Object.entries(refusals)) {
    assert.match((await open(tab, url)).error, why, url);
  }
  assert.match((await open(tab, fixture('deny'), { scope: 'window' })).error, /no scope/);
});

test('scope panel lifts only in the side panel', async (t) => {
  const leader = await chrome.visit(t, 'https://www.sliccy.ai/7/');
  const side = await panel(t);
  const panelled = await open(leader, fixture('deny'), { scope: 'panel' });
  const tabbed = await open(leader, fixture('deny'));
  assert.deepEqual(await side.frame(fixture('deny')), { refused: true });
  assert.equal((await side.frame(panelled.src)).framebuster, 'deny');
  assert.deepEqual(await side.frame(tabbed.src), { refused: true });
  assert.deepEqual(await frame(leader, panelled.src), { refused: true });
  assert.equal((await frame(leader, tabbed.src)).framebuster, 'deny');
  await close(leader, panelled.index);
  assert.deepEqual(await side.frame(panelled.src), { refused: true });
});

test('a frame that a non-SLICC document starts is not lifted', async (t) => {
  const tab = await chrome.visit(t, slicc);
  const { src, index } = await open(tab, fixture('deny'));
  const nest = `https://ordinary.test/framebuster-nest?src=${encodeURIComponent(src)}`;
  assert.deepEqual(await frame(tab, nest), { refused: true });
  const control = `https://ordinary.test/framebuster-nest?src=${encodeURIComponent(fixture('open'))}`;
  assert.equal((await frame(tab, control)).framebuster, 'open');
  await close(tab, index);
});

test('the refusal check sees a frame that allows framing', async (t) => {
  const tab = await chrome.visit(t, slicc);
  assert.equal((await frame(tab, fixture('open'))).framebuster, 'open');
  const other = await chrome.visit(t, elsewhere);
  assert.equal((await frame(other, fixture('open'))).framebuster, 'open');
});
