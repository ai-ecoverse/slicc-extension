import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { argv, cwd } from 'node:process';
import { pathToFileURL } from 'node:url';
import { stampPageVersion } from './page-version.mjs';

const root = cwd();
const outDir = join(root, 'artifacts');
const zipPath = join(outDir, 'slicc-extension.zip');
const stage = mkdtempSync(join(tmpdir(), 'slicc-extension-pack-'));
const version = argv[2];
const stale = new Set(['six-sw.js', 'secrets.js', 'seven.js']);
const parts = version?.split('.') ?? [];
const valid =
  parts.length <= 4 &&
  parts.every((part) => /^(0|[1-9]\d{0,4})$/.test(part) && Number(part) <= 65535) &&
  parts.some((part) => part !== '0');
if (version !== undefined && !valid) {
  throw new Error(`not a Chrome extension version: ${version}`);
}

cpSync(join(root, 'extension'), stage, {
  recursive: true,
  filter: (path) => !path.includes('_metadata') && !stale.has(basename(path)),
});
const files = readdirSync(stage, { recursive: true });
for (const entry of [
  'guard.js',
  'protected.mjs',
  'init-guard.js',
  'protected-rules.js',
  'command-scope.js',
]) {
  if (!files.includes(entry)) {
    rmSync(stage, { recursive: true, force: true });
    throw new Error(`pack: missing guard file ${entry}`);
  }
}
try {
  const { engine } = await import(pathToFileURL(join(stage, 'protected.mjs')));
  const guard = engine?.();
  if (
    !guard ||
    typeof guard.frameClass !== 'function' ||
    typeof guard.targetClass !== 'function' ||
    typeof guard.foreignWorld !== 'function'
  ) {
    throw new Error('pack: protected.mjs lacks the synchronous own-frame and foreign-world engine');
  }
} catch (error) {
  rmSync(stage, { recursive: true, force: true });
  throw error;
}
const sources = files.filter((path) => /\.(ts|mts|cts|tsx|map)$/.test(path));
if (sources.length > 0) {
  rmSync(stage, { recursive: true, force: true });
  throw new Error(`pack: refusing to ship sources: ${sources.join(', ')}`);
}
if (version) {
  const manifest = JSON.parse(readFileSync(join(stage, 'manifest.json'), 'utf8'));
  const stamped = { ...manifest, version };
  writeFileSync(join(stage, 'manifest.json'), `${JSON.stringify(stamped, null, 2)}\n`);
  stampPageVersion(stage, version);
}
mkdirSync(outDir, { recursive: true });
rmSync(zipPath, { force: true });
execFileSync('zip', ['-r', '-X', '-q', zipPath, '.'], { cwd: stage, stdio: 'inherit' });
rmSync(stage, { recursive: true, force: true });
process.stdout.write(`${zipPath}\n`);
