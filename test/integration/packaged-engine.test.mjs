import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { engine } from '@ai-ecoverse/slicc-browsers/engine';
import { guard } from '../../extension/guard.js';
import { bundledMatcher } from '../../extension/init-guard.js';

const asset = (name) => readFile(new URL(`../../extension/${name}`, import.meta.url), 'utf8');

test('the packaged worker engine starts synchronously under MV3; the in-document copy needs no network or Web APIs', async () => {
  const manifest = JSON.parse(await asset('manifest.json'));
  assert.match(manifest.content_security_policy.extension_pages, /'wasm-unsafe-eval'/);
  assert.match(await asset(manifest.background.service_worker), /import '.\/six-sw.js'/);
  assert.match(await asset('six-sw.js'), /from ["'].\/guard.js["']/);
  assert.deepEqual(guard.info(), engine().info());
  const realm = vm.createContext({});
  const digest = vm.runInContext(
    `(() => {${bundledMatcher}return sliccGuard.engine().info().digest;})()`,
    realm
  );
  assert.equal(digest, guard.info().digest);
  assert.deepEqual(Object.keys(realm), []);
});

test('if WebAssembly cannot start the document receives no Seven API', async () => {
  const realm = vm.createContext({
    location: { href: 'https://seven.sliccy.ai/' },
    WebAssembly: undefined,
  });
  assert.throws(() => vm.runInContext(gate, realm));
  vm.runInContext(await asset('page.js'), realm);
  assert.equal(realm.sliccExtension, undefined);
});

const gate = await asset('seven-gate-main.js');
