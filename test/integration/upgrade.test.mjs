import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launch } from '@ai-ecoverse/slicc-shared-web/harness';
import { extId } from './extension-page.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const cache = join(root, 'node_modules/.cache/slicc-extension-releases');
const secretsUrl = `chrome-extension://${extId}/secrets.html`;
const manifestUrl = `chrome-extension://${extId}/manifest.json`;

const releases = {
  '6.249.3': {
    url: 'https://github.com/ai-ecoverse/slicc/releases/download/v6.249.3/sliccy-extension-v6.249.3.zip',
    sha256: 'd383ca3e56b6cf89c4c91add3bf6439b14837875ee9528f5e72dfbf3e49f23e0',
  },
  '7.15.18': {
    url: 'https://github.com/ai-ecoverse/slicc-extension/releases/download/v7.15.18/slicc-extension.zip',
    sha256: '95aabc3783a0622614144bcc37f63503dc1902c0f04c49afa1b39efa4dc4127c',
  },
};

async function release(version) {
  const { url, sha256 } = releases[version];
  const zip = join(cache, `${version}.zip`);
  if (!existsSync(zip)) {
    const response = await fetch(url);
    assert.ok(response.ok, `download ${url}: ${response.status}`);
    await mkdir(cache, { recursive: true });
    await writeFile(zip, Buffer.from(await response.arrayBuffer()));
  }
  const digest = createHash('sha256')
    .update(await readFile(zip))
    .digest('hex');
  assert.equal(digest, sha256, `${version} release zip is the pinned one`);
  return zip;
}

async function replaceWith(dir, source) {
  for (const entry of await readdir(dir)) await rm(join(dir, entry), { recursive: true });
  await cp(source, dir, { recursive: true, filter: (path) => !path.includes('_metadata') });
}

function database() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('slicc-secrets');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const stores = [...db.objectStoreNames].sort();
      const read = (name) =>
        new Promise((done) => {
          if (!stores.includes(name)) return done(null);
          const all = db.transaction(name, 'readonly').objectStore(name).getAll();
          all.onsuccess = () => done(all.result);
        });
      Promise.all([read('keys'), read('records')]).then(([keys, records]) => {
        const out = {
          version: db.version,
          stores,
          keys: keys?.map((k) => k?.constructor?.name ?? typeof k) ?? null,
          records: records ?? null,
        };
        db.close();
        resolve(out);
      }, reject);
    };
  });
}

function decrypted(name, swap) {
  const request = (r) =>
    new Promise((resolve, reject) => {
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return (async () => {
    const db = await request(indexedDB.open('slicc-secrets'));
    const keys = () => db.transaction('keys', 'readwrite').objectStore('keys');
    const original = await request(keys().get('aes-gcm-secrets'));
    const records = db.objectStoreNames.contains('records')
      ? await request(db.transaction('records', 'readonly').objectStore('records').getAll())
      : [];
    const local = (await chrome.storage.local.get(name))[name];
    const sealed = records.find((r) => r.name === name)?.value ?? local;
    const open = (key) =>
      crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(sealed.iv) }, key, bytes(sealed.ct)).then(
        (plain) => new TextDecoder().decode(plain),
        () => null
      );
    let swapped;
    if (swap) {
      const other = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
        'encrypt',
        'decrypt',
      ]);
      await request(keys().put(other, 'aes-gcm-secrets'));
      swapped = await open(await request(keys().get('aes-gcm-secrets')));
      await request(keys().put(original, 'aes-gcm-secrets'));
    }
    const plain = await open(await request(keys().get('aes-gcm-secrets')));
    db.close();
    return { plain, swapped };
  })();
}

async function openSecrets(page, version) {
  await page.send('Page.navigate', { url: secretsUrl });
  await page.until(
    (want) =>
      location.href.startsWith('chrome-extension://') &&
      document.readyState === 'complete' &&
      chrome.runtime.getManifest().version === want &&
      document.getElementById('c-save') !== null,
    version
  );
}

async function saveSecret(page, name, value, domains) {
  await page.evaluate(
    (n, v, d) => {
      document.querySelector('[data-pane="custom"]')?.click();
      document.getElementById('c-name').value = n;
      document.getElementById('c-value').value = v;
      document.getElementById('c-domains').value = d;
      document.getElementById('c-save').click();
    },
    name,
    value,
    domains
  );
  await page.until(
    (n) =>
      [...document.querySelectorAll('#list .secret-row')].some((row) => row.dataset.name === n),
    name
  );
}

async function stored(page) {
  return {
    database: await page.evaluate(database),
    local: await page.evaluate(() => chrome.storage.local.get(null)),
  };
}

async function upgrade(t, from) {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-extension-upgrade-'));
  execFileSync('unzip', ['-q', await release(from), '-d', dir]);
  const chrome = await launch({
    roots: [['/', 'test/integration/page/']],
    coverage: process.env.SLICC_COVERAGE ? undefined : [],
    extensions: [dir],
  });
  try {
    const name = `UPGRADE_${from.replaceAll('.', '_')}`;
    const value = `plaintext-${from}-${Date.now()}`;
    const old = await chrome.page(t);
    await openSecrets(old, from);
    await saveSecret(old, name, value, 'upstream.test');
    await old.evaluate(() => chrome.storage.local.set({ slicc_seven_upgraded: true }));
    assert.equal(
      (await old.evaluate(decrypted, name, false)).plain,
      value,
      'control: the old build decrypts it'
    );
    const before = await stored(old);
    assert.ok(JSON.stringify(before).includes(name), 'the old build stored the secret');

    await replaceWith(dir, join(root, 'extension'));
    const { id } = await chrome.cdp.send('Extensions.loadUnpacked', { path: dir });
    assert.equal(id, extId, 'the new build updates the same extension in place');
    let fresh;
    for (let attempt = 0; ; attempt++) {
      fresh = await old.tab();
      try {
        await fresh.send('Page.navigate', { url: manifestUrl });
        await fresh.until(
          () =>
            location.href.startsWith('chrome-extension://') &&
            document.readyState === 'complete' &&
            chrome.runtime.getManifest().version === '0.0.0'
        );
        break;
      } catch (error) {
        if (attempt === 5) throw error;
        await fresh.close().catch(() => undefined);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.deepEqual(await stored(fresh), before, 'every stored record and key is left in place');
    assert.deepEqual(
      await fresh.evaluate(decrypted, name, true),
      { plain: value, swapped: null },
      'the stored key still decrypts the secret saved before the update, and a swapped key would not'
    );
    assert.equal(await fresh.evaluate(() => chrome.runtime.getManifest().options_ui), undefined);
  } finally {
    await chrome.close();
    await rm(dir, { recursive: true, force: true });
  }
}

for (const from of Object.keys(releases)) {
  test(`an update from ${from} leaves its secrets database and storage.local exactly as they were`, async (t) => {
    await upgrade(t, from);
  });
}
