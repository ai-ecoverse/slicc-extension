import { readdir, readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { isMain } from './is-main.mjs';

const source = /^(?:extension\/(?:cdp|shield|debugger|guard)\.js|six\/extension\/)/;
const bundled =
  /['"](?:\.\.?\/)*(?:six\/extension\/[^\s'"]+\.ts|extension\/(?:cdp|shield|debugger)\.js)['"]/;
const browser = new Set(['test/integration/chrome.mjs', '@ai-ecoverse/slicc-shared-web/harness']);
const browserControls = new Set([
  'test/integration/reobserve-dom-bindings-chrome.test.mjs',
  'test/integration/frame-reply-chrome.test.mjs',
  'test/integration/blob-document-chrome.test.mjs',
]);

export async function guardTestFiles() {
  const entries = (await readdir('test/integration'))
    .filter((n) => n.endsWith('.test.mjs'))
    .sort()
    .map((n) => `test/integration/${n}`);
  const { metafile } = await build({
    entryPoints: entries,
    outdir: 'guard-test-graph',
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
    write: false,
    metafile: true,
    logLevel: 'silent',
  });
  const embedded = new Set();
  for (const file of Object.keys(metafile.inputs).filter((f) =>
    f.startsWith('test/integration/')
  )) {
    if (bundled.test(await readFile(file, 'utf8'))) embedded.add(file);
  }
  return entries.flatMap((file) => {
    const seen = new Set([file]);
    for (const module of seen)
      for (const dep of metafile.inputs[module]?.imports ?? []) seen.add(dep.path);
    if (
      !browserControls.has(file) &&
      ![...seen].some((module) => source.test(module) || embedded.has(module))
    )
      return [];
    return [{ file, chrome: [...seen].some((module) => browser.has(module)) }];
  });
}

if (isMain(import.meta.url)) console.log(JSON.stringify(await guardTestFiles(), null, 2));
