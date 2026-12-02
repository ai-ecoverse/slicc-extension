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

test('the document gates and init prefix run without wasm or dynamic compilation', async () => {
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
          WebAssembly: undefined,
        },
        { codeGeneration: { strings: false, wasm: false } }
      );
      vm.runInContext(gate, realm);
      assert.equal(realm.__sliccSeven.allowed, guard.urlClass(location.href).role === 'seven');
      const run = () => vm.runInContext(`${initScriptPrefix(protectedRules)};true`, realm);
      if (guard.url(location.href)) assert.throws(run, /slicc: refused:/);
      else assert.equal(run(), true);
    }
  }
});
