import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import catalog from '@ai-ecoverse/slicc-browsers' with { type: 'json' };
import { classifierSource } from '@ai-ecoverse/slicc-browsers/classifier';
import { engine } from '@ai-ecoverse/slicc-browsers/engine';
import vectors from '@ai-ecoverse/slicc-browsers/protected.json' with { type: 'json' };
import { guard, initScriptPrefix } from '../../extension/guard.js';
import { documentClassifier } from '../../extension/init-guard.js';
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

test('the shipped classifier is small, and both backends match every published URL and role', async () => {
  assert.equal(documentClassifier, classifierSource(catalog));
  for (const name of ['seven-gate-main.js', 'seven-gate.js', 'init-guard.js']) {
    assert.ok(Buffer.byteLength(await asset(name)) < 300_000, name);
  }
  assert.ok(Buffer.byteLength(initScriptPrefix(protectedRules)) < 300_000);
  for (const extraOrigins of [[], vectors.origins]) {
    const source = extraOrigins.length
      ? classifierSource(catalog, extraOrigins)
      : documentClassifier;
    const full = engine({ extraOrigins });
    for (const wasm of [true, false]) {
      const classify = vm.runInNewContext(
        '(' + source + ')',
        { URL, TextEncoder, TextDecoder },
        { contextCodeGeneration: { strings: false, wasm } }
      );
      for (const row of vectors.urls) {
        const expected = full.urlClass(row.url);
        const actual = classify(row.url);
        assert.equal(actual.protected, expected.protected, row.url);
        assert.equal(actual.role, expected.role, row.url);
        assert.equal(actual.unparseable, full.unparseable(row.url), row.url);
        if (extraOrigins.length) assert.equal(actual.protected, row.protected, row.url);
      }
    }
  }
});

test('the slim preflight keeps the full-engine document decision before any client code', () => {
  const script = new vm.Script(initScriptPrefix(protectedRules) + 'globalThis.ran = true');
  const full = engine();
  for (const wasm of [true, false]) {
    for (const [href, origin, domain] of [
      ['https://ordinary.test/doc', 'https://ordinary.test', 'ordinary.test'],
      ['https://sub.ordinary.test', 'https://sub.ordinary.test', 'ordinary.test'],
      ['https://ordinary.test', 'https://ordinary.test', 'vault.sliccy.ai'],
      ['https://seven.sliccy.ai', 'null', ''],
      ['about:srcdoc', 'https://ordinary.test', 'ordinary.test'],
      ['about:blank', 'https://vault.sliccy.ai', ''],
      ['about:blank', 'null', ''],
      ['blob:https://ordinary.test/id', 'https://ordinary.test', 'ordinary.test'],
      ['blob:https://vault.sliccy.ai/id', 'https://vault.sliccy.ai', ''],
      ['blob:null/id', 'null', ''],
      ['data:text/html,ordinary', 'null', ''],
      ['chrome-error://chromewebdata/', 'null', ''],
      ['about:blank', 'chrome-extension://other', ''],
    ]) {
      const location = new URL(href);
      const frame = full.frameClass({ url: href, securityOrigin: origin });
      const scheme =
        (full.inheriting(href) || location.protocol === 'blob:') && domain
          ? new URL(origin).protocol
          : location.protocol;
      const denied =
        frame.protected ||
        frame.sealed ||
        (domain && domain !== location.hostname && full.url(scheme + '//' + domain));
      const realm = vm.createContext(
        { location, self: { origin }, document: { domain }, URL, TextEncoder, TextDecoder },
        { codeGeneration: { strings: false, wasm } }
      );
      if (denied) assert.throws(() => script.runInContext(realm), /slicc: refused:/, href);
      else script.runInContext(realm);
      assert.equal(!!realm.ran, !denied, href);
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
        : 'globalThis.TextEncoder = undefined',
      realm
    );
    const source = initScriptPrefix(protectedRules) + 'globalThis.ran = true';
    assert.throws(() => vm.runInContext(source, realm), /slicc: refused:/);
    assert.equal(realm.ran, undefined);
    vm.runInContext(await asset('seven-gate.js'), realm);
    assert.equal(realm.__sliccSeven.allowed, false);
  }
});
