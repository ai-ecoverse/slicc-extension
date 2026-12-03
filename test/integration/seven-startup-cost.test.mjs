import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { launch } from './chrome.mjs';

const scripts = { main: 'seven-gate-main.js', isolated: 'seven-gate.js' };

async function instrument([directory]) {
  for (const [world, name] of Object.entries(scripts)) {
    const file = join(directory, name);
    const source = await readFile(file, 'utf8');
    const key = JSON.stringify('data-gate-' + world);
    await writeFile(
      file,
      `{
        const Native = WebAssembly.Module;
        const sample = {compiled:0,blocked:0};
        WebAssembly.Module = new Proxy(Native,{construct(target,args){try {const m = Reflect.construct(target,args);sample.compiled++; return m;}catch(e){if(e instanceof WebAssembly.CompileError)sample.blocked++; throw e;}}});
        const start = performance.now();
        try {\n${source}\n} finally {
          sample.ms = performance.now() - start;
          WebAssembly.Module = Native;
        }
        sample.allowed = globalThis.__sliccSeven?.allowed === true;
        document.addEventListener('DOMContentLoaded', () => document.documentElement.setAttribute(${key},JSON.stringify(sample)), {once:true});
      }`
    );
  }
}

const stats = (ns) => ({ first: ns[0], median: [...ns].sort((a, b) => a - b)[ns.length >> 1] });

async function measure(tab, path) {
  const samples = [];
  for (let i = 0; i < 7; i++) {
    const url = `https://seven.sliccy.ai${path}?gate-cost=${i}`;
    await tab.goto(url);
    const sample = await tab.until((href) => {
      if (location.href !== href || !globalThis.sliccExtension) return undefined;
      const el = document.documentElement;
      const main = el.getAttribute('data-gate-main');
      const isolated = el.getAttribute('data-gate-isolated');
      return main && isolated && { main: JSON.parse(main), isolated: JSON.parse(isolated) };
    }, url);
    for (const world of Object.keys(scripts)) {
      const { ms, allowed, compiled, blocked } = sample[world];
      assert.ok(Number.isFinite(ms) && ms >= 0 && allowed, JSON.stringify(sample));
      assert.notEqual(compiled > 0, blocked > 0, JSON.stringify(sample));
    }
    samples.push(sample);
  }
  return Object.fromEntries(
    Object.keys(scripts).map((world) => [
      world,
      {
        ms: stats(samples.map((s) => s[world].ms)),
        wasm: samples.filter((s) => s[world].compiled > 0).length,
        js: samples.filter((s) => s[world].blocked > 0).length,
      },
    ])
  );
}

test('Seven document-start gate timing on regular and strict-CSP pages', {
  timeout: 120000,
}, async (t) => {
  const chrome = await launch({ prepare: instrument });
  try {
    const base = await chrome.visit(t, 'https://ordinary.test/doc');
    for (const path of ['/doc', '/strict-csp']) {
      const tab = await base.tab();
      try {
        const report = await measure(tab, path);
        console.log(
          'seven-gate-startup',
          JSON.stringify({ host: 'seven.sliccy.ai', path, n: 7, ...report })
        );
      } finally {
        await tab.close();
      }
    }
  } finally {
    await chrome.close();
  }
});
