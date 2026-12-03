import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const stale = ['six-sw.js', 'secrets.js', 'seven.js'];

test('packing a tree that still holds six build outputs ships none of them', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-extension-stale-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(join(root, 'extension'), join(dir, 'extension'), { recursive: true });
  for (const name of stale) await writeFile(join(dir, 'extension', name), 'export {};\n');
  execFileSync(process.execPath, [join(root, 'scripts/pack.mjs'), '7.99.0'], {
    cwd: dir,
    stdio: 'pipe',
  });
  const listed = execFileSync('unzip', ['-Z1', join(dir, 'artifacts/slicc-extension.zip')], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n');
  for (const name of stale) assert.equal(listed.includes(name), false, `${name} is not shipped`);
  for (const name of ['background.js', 'panel.js', 'sidepanel.js', 'manifest.json']) {
    assert.ok(listed.includes(name), `control: ${name} is shipped`);
  }
});
