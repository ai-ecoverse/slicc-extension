import { copyFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMain } from './is-main.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'package.json'));

export const annotationsVersions = [1];

export function annotationsOf(mcpcat, versions = annotationsVersions) {
  const named = ['annotationApi', 'annotationEditor', 'acceptAnnotation'];
  if (!versions.includes(mcpcat.annotationsVersion)) {
    throw new Error(
      `build-annotations: @ai-ecoverse/mcpcat annotationsVersion ${mcpcat.annotationsVersion} is not one of ${versions.join(', ')}`
    );
  }
  const missing = named.filter((name) => typeof mcpcat[name] !== 'function');
  if (missing.length > 0 || !Number.isSafeInteger(mcpcat.ANNOTATION_BYTES)) {
    throw new Error(
      `build-annotations: @ai-ecoverse/mcpcat/annotations lacks ${missing.join(', ')}`
    );
  }
  return [
    'export {',
    '  ANNOTATION_BYTES as bytes,',
    '  acceptAnnotation as accept,',
    '  annotationApi as api,',
    '  annotationsVersion as version,',
    "} from './mcpcat-annotations.mjs';",
    'export function editor(channel) {',
    '  const send = (payload) => {',
    '    try {',
    "      chrome.runtime.sendMessage({ type: 'slicc-annotations', channel, payload }).catch(() => undefined);",
    '    } catch {}',
    '  };',
    `  (${mcpcat.annotationEditor.toString()})(channel, send);`,
    '}',
    '',
  ].join('\n');
}

export async function buildAnnotations(out = join(root, 'extension')) {
  const path = require.resolve('@ai-ecoverse/mcpcat/annotations');
  const source = annotationsOf(await import(pathToFileURL(path).href));
  copyFileSync(path, join(out, 'mcpcat-annotations.mjs'));
  writeFileSync(join(out, 'annotations.js'), source);
  return require('@ai-ecoverse/mcpcat/package.json').version;
}

if (isMain(import.meta.url)) {
  const version = await buildAnnotations(process.argv[2]);
  process.stdout.write(`annotations from @ai-ecoverse/mcpcat@${version}\n`);
}
