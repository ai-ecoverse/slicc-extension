import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function stampPageVersion(directory, version) {
  const path = join(directory, 'seven-gate-main.js');
  const prefix = 'globalThis.__sliccSeven = ';
  const source = readFileSync(path, 'utf8');
  const end = source.indexOf(';\n');
  if (!source.startsWith(prefix) || end < 0) throw new Error('missing Seven gate metadata');
  const seven = JSON.parse(source.slice(prefix.length, end));
  writeFileSync(path, `${prefix}${JSON.stringify({ ...seven, version })}${source.slice(end)}`);
}
