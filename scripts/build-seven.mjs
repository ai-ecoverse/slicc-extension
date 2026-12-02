import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { isMain } from './is-main.mjs';
import { stampPageVersion } from './page-version.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ext = join(root, 'extension');
const require = createRequire(join(root, 'package.json'));
const catalog = require('@ai-ecoverse/slicc-browsers/catalog.json');
const version = require('@ai-ecoverse/slicc-browsers/package.json').version;

function groupsOf(pattern) {
  if (typeof pattern !== 'string') return -1;
  try {
    return new RegExp(`${pattern}|`).exec('').length - 1;
  } catch {
    return -1;
  }
}

export function sevenOf(catalog) {
  const { sitePattern, originHostPattern, excludedLabels, excludedLabelPrefixes } = catalog.seven;
  const site = /^\[\*\.\]([a-z0-9.-]+)$/.exec(sitePattern);
  if (!site) throw new Error(`build-seven: unexpected seven.sitePattern ${sitePattern}`);
  const words = [...excludedLabels, ...excludedLabelPrefixes];
  const bad = words.find((w) => typeof w !== 'string' || !/^[a-z0-9-]+$/.test(w));
  if (bad !== undefined) throw new Error(`build-seven: unexpected label ${JSON.stringify(bad)}`);
  if (groupsOf(originHostPattern) !== 1) {
    throw new Error(`build-seven: unexpected seven.originHostPattern ${originHostPattern}`);
  }
  return { domain: site[1], originHostPattern, excludedLabels, excludedLabelPrefixes };
}

export function excludesOf(seven, sixHosts) {
  const { domain, excludedLabels, excludedLabelPrefixes } = seven;
  return {
    exclude_matches: [
      `https://${domain}/*`,
      ...excludedLabels
        .map((label) => `${label}.${domain}`)
        .filter((host) => !sixHosts.includes(host))
        .map((host) => `https://${host}/*`),
    ],
    exclude_globs: excludedLabelPrefixes.map((prefix) => `https://${prefix}*.${domain}/*`),
  };
}

export const initiatorLabels = ['lease-pilot'];

export function initiatorExcludesOf(seven, allowed = initiatorLabels) {
  return seven.excludedLabels
    .filter((label) => allowed.includes(label))
    .map((label) => `${label}.${seven.domain}`);
}

export function rulesOf(rules, seven) {
  const excluded = initiatorExcludesOf(seven);
  return rules.map((rule) => {
    if (!rule.condition.initiatorDomains?.includes(seven.domain)) return rule;
    const condition = {};
    for (const [key, value] of Object.entries(rule.condition)) {
      if (key === 'excludedInitiatorDomains') continue;
      condition[key] = value;
      if (key === 'initiatorDomains' && excluded.length > 0) {
        condition.excludedInitiatorDomains = excluded;
      }
    }
    return { ...rule, condition };
  });
}

export function syncRules(path, seven, ci = process.env.CI) {
  const before = readFileSync(path, 'utf8');
  const after = execFileSync(
    join(root, 'node_modules/.bin/biome'),
    ['format', '--stdin-file-path=extension/rules.json'],
    {
      cwd: root,
      input: JSON.stringify(rulesOf(JSON.parse(before), seven), null, 2),
      encoding: 'utf8',
    }
  );
  if (after === before) return;
  if (ci) {
    throw new Error(
      `build-seven: extension/rules.json initiator excludes differ from @ai-ecoverse/slicc-browsers@${version}; run npm run build and commit the rules`
    );
  }
  writeFileSync(path, after);
}

export function sixHostsOf(manifest) {
  return manifest.externally_connectable.matches
    .filter((m) => m.startsWith('https://'))
    .map((m) => new URL(m.replace('/*', '/')).hostname);
}

function engineFactory(file) {
  const { outputFiles } = buildSync({
    stdin: {
      contents: `export { engine } from '@ai-ecoverse/slicc-browsers/${file}';`,
      resolveDir: root,
    },
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'bundle',
    minify: true,
    legalComments: 'none',
    target: 'esnext',
  });
  return `(() => {${outputFiles[0].text}return bundle.engine()})()`;
}

function main() {
  const seven = sevenOf(catalog);
  const manifestPath = join(ext, 'manifest.json');
  const before = readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(before);
  const excludes = excludesOf(seven, sixHostsOf(manifest));
  let text = before;
  for (const [key, list] of Object.entries(excludes)) {
    const pattern = new RegExp(`"${key}": \\[[^\\]]*\\]`, 'g');
    const found = text.match(pattern)?.length ?? 0;
    if (found !== manifest.content_scripts.length) {
      throw new Error(`build-seven: ${key} appears ${found} times in the manifest`);
    }
    text = text.replace(pattern, `"${key}": ${JSON.stringify(list)}`);
  }
  writeFileSync(manifestPath, text);
  execFileSync(join(root, 'node_modules/.bin/biome'), ['format', '--write', manifestPath], {
    stdio: 'ignore',
  });
  const after = readFileSync(manifestPath, 'utf8');
  if (after !== before && process.env.CI) {
    writeFileSync(manifestPath, before);
    throw new Error(
      `build-seven: extension/manifest.json content_scripts excludes differ from @ai-ecoverse/slicc-browsers@${version}; run npm run build and commit the manifest`
    );
  }
  syncRules(join(ext, 'rules.json'), seven);
  rmSync(join(ext, 'seven.js'), { force: true });
  const wasm = engineFactory('protected.mjs');
  const js = engineFactory('protected-js.mjs');
  const loader = `(() => {if (typeof WebAssembly !== 'undefined') {try {return ${wasm}} catch (e) {if (!(e instanceof WebAssembly.CompileError)) throw e;}} return ${js}})()`;
  writeFileSync(
    join(ext, 'init-guard.js'),
    `export const documentEngine = ${JSON.stringify(loader)};\n`
  );
  const matcher = require.resolve('@ai-ecoverse/slicc-browsers/protected.mjs');
  for (const gate of ['seven-gate.js', 'seven-gate-main.js']) {
    writeFileSync(
      join(ext, gate),
      `globalThis.__sliccSeven = {};\nglobalThis.__sliccSeven.allowed = (() => {try {return ${loader}.urlClass(location.href).role === 'seven'} catch {return false}})();\n`
    );
  }
  stampPageVersion(ext, manifest.version);
  writeFileSync(
    join(ext, 'protected-rules.js'),
    `export const protectedRules = ${JSON.stringify({ ...catalog.protectedOrigins, refusal: catalog.refusals['surface.protected'], unparseableRefusal: catalog.refusals['url.invalid'], extensionFrames: { ...catalog.protectedOrigins.extensionFrames, shownRefusal: catalog.refusals['extension.shown'], presentRefusal: catalog.refusals['extension.present'] } })};\n`
  );
  copyFileSync(matcher, join(ext, 'protected.mjs'));
  process.stdout.write(
    `seven from @ai-ecoverse/slicc-browsers@${version}: excluded ${seven.excludedLabels.join(', ')}; prefixes ${seven.excludedLabelPrefixes.join(', ')}\n`
  );
}

if (isMain(import.meta.url)) main();
