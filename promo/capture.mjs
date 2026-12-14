import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadImage } from '@napi-rs/canvas';
import { chromium } from 'playwright-core';

const modules = join(import.meta.dirname, 'node_modules');
const local = 'https://studio.invalid';
const folders = {
  ui: '@ai-ecoverse/slicc-spectrum/dist',
  kernel: '@ai-ecoverse/slicc-kernel/dist',
  'wasm-bash': '@ai-ecoverse/wasm-bash',
  'wasm-coreutils': '@ai-ecoverse/wasm-coreutils',
  mono: '@fontsource/jetbrains-mono/files',
  sans: '@fontsource/outfit/files',
};
const html = `<!doctype html><meta charset="utf-8">
<link rel="stylesheet" href="/ui/swc.css">
<style>
@font-face {font-family:Outfit;src:url('/sans/outfit-latin-500-normal.woff2');font-weight:100 500}
@font-face {font-family:Outfit;src:url('/sans/outfit-latin-700-normal.woff2');font-weight:600 900}
@font-face {font-family:JetBrains;src:url('/mono/jetbrains-mono-latin-400-normal.woff2')}
body {margin:0;background:#161616;color-scheme:dark;font-family:Outfit}
slicc-app {display:block;width:100vw;height:100vh}
</style>
<script type="module" src="/session.mjs"></script>`;

async function assets(route) {
  const { origin, pathname } = new URL(route.request().url());
  if (origin !== local) return route.abort();
  if (pathname === '/') {
    return route.fulfill({
      contentType: 'text/html',
      body: html,
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
    });
  }
  if (pathname === '/session.mjs') {
    return route.fulfill({
      path: join(import.meta.dirname, 'session.mjs'),
      contentType: 'text/javascript',
    });
  }
  const [, folder, ...parts] = pathname.split('/');
  if (!Object.hasOwn(folders, folder) || parts.includes('fonts')) return route.abort();
  return route.fulfill({
    path: join(modules, folders[folder], ...parts),
    headers: {
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
    },
  });
}

async function shoot(record) {
  const browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: ['--force-device-scale-factor=2.5'],
    env: { PATH: process.env.PATH, LANG: 'en_US.UTF-8' },
  });
  try {
    const page = await browser.newPage({
      colorScheme: 'dark',
      viewport: { width: 774, height: 705 },
      deviceScaleFactor: 2.5,
      timezoneId: 'UTC',
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error));
    await page.context().route('**/*', assets);
    await page.clock.setFixedTime(new Date('2026-07-01T09:00:00Z'));
    await page.goto(local);
    await page.waitForFunction(() => !!window.session);
    const result = await record(page);
    if (errors.length) throw new AggregateError(errors, 'SLICC capture failed');
    return result;
  } finally {
    await browser.close();
  }
}

async function shot(page, height, x = 0, y = 42, width = 774) {
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
  );
  const buffer = await page.screenshot({
    clip: { x, y, width, height },
    animations: 'disabled',
    caret: 'hide',
  });
  return loadImage(buffer);
}

async function chat(page) {
  const field = page.locator('slicc-chat textarea');
  const prompt = await page.evaluate(() => session.prompt);
  const typing = [];
  for (const count of [0, 8, 17, 23, 33, 40, 49, 58, prompt.length]) {
    await field.fill(prompt.slice(0, count));
    typing.push(await shot(page, 182, 262, 523, 472));
  }
  await field.fill('');
  await page.evaluate(() => session.app.dock.api.getPanel('agents').api.setSize({ width: 205 }));
  const agents = [await shot(page, 411)];
  for (const [i, shop] of ['Pier', 'Park'].entries()) {
    await page.evaluate((count) => session.delegate(count), i + 1);
    await page.getByText(`Read the ${shop} tab`).waitFor();
    agents.push(await shot(page, 411));
  }
  return { typing, agents };
}

async function shell(page) {
  await page.evaluate(() => {
    const { app } = session;
    app.show('files');
    app.show('terminal');
    app.dock.close('chat:cone');
    app.dock.api.getPanel('files').api.setSize({ width: 214 });
  });
  const term = await page.locator('slicc-terminal').elementHandle();
  await term.evaluate(async (el) => {
    await el.ready;
    el.fit();
  });
  await terminalText(term, 'slicc /home');
  await page.getByText('home', { exact: true }).first().click();
  await page.mouse.move(0, 0);
  await page.getByText('pier.tsv', { exact: true }).waitFor();
  const shots = [await shot(page, 297)];
  for (const [input, visible] of [
    ['ls\r', 'pier.tsv'],
    ['cat *.tsv', 'cat *.tsv'],
    [' | sort -n', 'sort -n'],
    [' | tee stock.tsv', 'tee stock.tsv'],
    ['\r', '11'],
  ]) {
    await term.evaluate((el, chunk) => el.send(chunk), input);
    await terminalText(term, visible, input === '\r' ? 3 : 2);
    if (input === '\r') {
      await page.evaluate(() => session.model.files.refresh());
      await page.getByText('stock.tsv', { exact: true }).waitFor();
    }
    shots.push(await shot(page, 297));
  }
  return shots;
}

function terminalText(term, text, prompts = 1) {
  return term.evaluate(
    async (el, expected) => {
      const deadline = performance.now() + 10000;
      while (performance.now() < deadline) {
        const screen = await el.readText().catch(() => '');
        if (
          screen.includes(expected.text) &&
          screen.split('slicc /home $').length > expected.prompts
        )
          return;
        await new Promise(requestAnimationFrame);
      }
      throw new Error(`Terminal did not reach ${expected.text}`);
    },
    { text, prompts }
  );
}

async function cron(page) {
  await page.evaluate(() => session.schedule());
  const term = await page.locator('slicc-terminal').elementHandle();
  await term.evaluate(async (el) => {
    await el.ready;
    el.fit();
    el.send('\fcrontab -l\r');
  });
  await terminalText(term, 'Refresh the batch board', 2);
  return shot(page, 143);
}

async function sprinkle(page) {
  const source = await readFile(join(import.meta.dirname, 'restock.html'), 'utf8');
  const font = await readFile(
    join(modules, folders.sans, 'outfit-latin-700-normal.woff2'),
    'base64'
  );
  await page.evaluate(
    async (html) => {
      const { app, openBoard } = session;
      await openBoard(html);
      app.dock.close('agents');
      app.dock.close('files');
      app.panels.move('sprinkle:batch', { ref: 'terminal:term-1', direction: 'within' });
      app.dock.reveal('sprinkle:batch');
    },
    source.replace('OUTFIT_BASE64', font)
  );
  const board = page.frameLocator('slicc-sprinkle iframe');
  const button = board.getByRole('button', { name: 'Low stock only' });
  await board.locator('article').nth(5).waitFor();
  await button.evaluate(async () => {
    await document.fonts.ready;
  });
  const full = await shot(page, 435);
  await button.click();
  await board.getByText('Churn next: Mango for Pier and Mint for Park').waitFor();
  return [full, await shot(page, 435)];
}

export function capture() {
  return shoot(async (page) => ({
    inventory: await page.evaluate(() => session.inventory),
    ...(await chat(page)),
    shell: await shell(page),
    board: await sprinkle(page),
    cron: await cron(page),
  }));
}
