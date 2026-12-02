import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { engine } from '@ai-ecoverse/slicc-browsers/engine';
import { guard, initScriptPrefix } from '../../extension/guard.js';
import { protectedRules } from '../../extension/protected-rules.js';

const asset = (name) => readFile(new URL(`../../extension/${name}`, import.meta.url), 'utf8');

test('the packaged worker loads the engine synchronously under MV3', async () => {
  const manifest = JSON.parse(await asset('manifest.json'));
  assert.match(manifest.content_security_policy.extension_pages, /'wasm-unsafe-eval'/);
  assert.match(await asset(manifest.background.service_worker), /import '.\/six-sw.js'/);
  assert.match(await asset('six-sw.js'), /from ["'].\/guard.js["']/);
  assert.deepEqual(guard.info(), engine().info());
  assert.equal(
    await asset('protected.mjs'),
    await readFile(
      new URL(import.meta.resolve('@ai-ecoverse/slicc-browsers/protected.mjs')),
      'utf8'
    )
  );
});

test('the document gates and init prefix give identical decisions with Wasm or CSP fallback', async () => {
  const prefix = initScriptPrefix(protectedRules);
  for (const wasm of [true, false]) {
    for (const name of ['seven-gate-main.js', 'seven-gate.js']) {
      const gate = await asset(name);
      for (const host of ['seven.sliccy.ai', 'www.sliccy.ai', 'vault.sliccy.ai', 'ordinary.test']) {
        const location = new URL(`https://${host}/`);
        const realm = vm.createContext(
          {
            location,
            document: { domain: host },
            self: { origin: location.origin },
            URL,
            TextEncoder,
            TextDecoder,
          },
          { codeGeneration: { strings: false, wasm } }
        );
        vm.runInContext(gate, realm);
        assert.equal(realm.__sliccSeven.allowed, guard.urlClass(location.href).role === 'seven');
        const run = () => vm.runInContext(prefix + 'true', realm);
        if (guard.url(location.href)) assert.throws(run, /slicc: refused:/);
        else assert.equal(run(), true);
      }
    }
  }
});

test('an inheriting document checks its effective domain against the inherited origin before client code', () => {
  const source = initScriptPrefix(protectedRules) + 'globalThis.ran = true';
  for (const wasm of [true, false]) {
    for (const [origin, domain, allowed] of [
      ['https://ordinary.test', 'ordinary.test', true],
      ['https://child.ordinary.test', 'ordinary.test', true],
      ['https://child.seven.sliccy.ai', 'seven.sliccy.ai', false],
      ['chrome-extension://fixture', 'fixture', false],
    ]) {
      const realm = vm.createContext(
        {
          location: new URL('about:blank'),
          self: { origin },
          document: { domain },
          URL,
          TextEncoder,
          TextDecoder,
        },
        { codeGeneration: { strings: false, wasm } }
      );
      if (allowed) vm.runInContext(source, realm);
      else assert.throws(() => vm.runInContext(source, realm), /slicc: refused:/);
      assert.equal(realm.ran, allowed || undefined);
    }
  }
});

test('a Wasm runtime failure does not silently switch engines; a failed fallback also refuses', async () => {
  const location = new URL('https://ordinary.test/');
  for (const wasm of [true, false]) {
    const realm = vm.createContext(
      {
        location,
        document: { domain: location.hostname },
        self: { origin: location.origin },
        URL,
        TextEncoder,
        TextDecoder,
      },
      { codeGeneration: { strings: false, wasm } }
    );
    vm.runInContext(
      wasm
        ? 'WebAssembly.Instance = class { constructor() { throw Error("instance failed") } }'
        : 'globalThis.Float64Array = undefined',
      realm
    );
    const source = initScriptPrefix(protectedRules) + 'globalThis.ran = true';
    assert.throws(() => vm.runInContext(source, realm), /slicc: refused:/);
    assert.equal(realm.ran, undefined);
    vm.runInContext(await asset('seven-gate.js'), realm);
    assert.equal(realm.__sliccSeven.allowed, false);
  }
});
