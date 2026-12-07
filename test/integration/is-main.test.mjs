import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const checkout = fileURLToPath(new URL('../..', import.meta.url));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'main-guard-')));
const root = join(scratch, 'copy');
for (const name of ['package.json', 'biome.json', '.gitignore', 'scripts', 'extension']) {
  cpSync(join(checkout, name), join(root, name), { recursive: true });
}
symlinkSync(join(checkout, 'node_modules'), join(root, 'node_modules'), 'dir');
const linked = join(scratch, 'repo');
symlinkSync(root, linked, 'dir');
after(() => rmSync(scratch, { recursive: true, force: true }));

function run(cwd, script) {
  return execFileSync(process.execPath, [script], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, CI: '' },
  });
}

function stamps(dir) {
  return Object.fromEntries(
    readdirSync(dir).map((name) => [name, statSync(join(dir, name)).mtimeMs])
  );
}

test('build-seven runs its main through a real path (control) and through a symlinked checkout', () => {
  const before = stamps(join(checkout, 'extension'));
  const copied = stamps(join(root, 'extension'));
  assert.match(run(root, join(root, 'scripts/build-seven.mjs')), /excluded/);
  assert.match(run(linked, join(linked, 'scripts/build-seven.mjs')), /excluded/);
  assert.notEqual(stamps(join(root, 'extension'))['init-guard.js'], copied['init-guard.js']);
  assert.deepEqual(stamps(join(checkout, 'extension')), before);
});

test('isMain is true for the entry script through a symlink and false for an imported module', () => {
  const probe = `import { isMain } from ${JSON.stringify(join(linked, 'scripts/is-main.mjs'))}; process.stdout.write(String(isMain(${JSON.stringify(`file://${join(root, 'scripts/is-main.mjs')}`)}, ${JSON.stringify(join(linked, 'scripts/is-main.mjs'))})) + ' ' + String(isMain(${JSON.stringify(`file://${join(root, 'scripts/build-seven.mjs')}`)}, ${JSON.stringify(join(linked, 'scripts/is-main.mjs'))})));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
    encoding: 'utf8',
  });
  assert.equal(out, 'true false');
});
