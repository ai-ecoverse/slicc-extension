import { createHash, createPublicKey } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import catalog from '@ai-ecoverse/slicc-browsers' with { type: 'json' };
import { launch as start } from '@ai-ecoverse/slicc-shared-web/harness';

const seven = catalog.seven;

import { copies } from './copies.mjs';
import { certificate, ims, pages, upstream } from './servers.mjs';

function spki(cert) {
  return createHash('sha256')
    .update(createPublicKey(cert).export({ type: 'spki', format: 'der' }))
    .digest('base64');
}

export async function launch({
  pinned = false,
  prepare,
  args = [],
  plain = [],
  plainPorts = [80],
  hosts = [],
  rules: extra = [],
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-extension-'));
  const copy = await copies(['extension/', 'test/integration/fixture-extension/']);
  try {
    if (prepare) await prepare(copy.paths);
  } catch (error) {
    await Promise.all([copy.remove(), rm(dir, { recursive: true, force: true })]);
    throw error;
  }
  const tls = await certificate(dir);
  const site = await pages(tls);
  const remote = await upstream(tls);
  const adobe = await ims(tls);
  const rules = [
    ...plain.flatMap((host) =>
      plainPorts.map((port) => `MAP ${host}:${port} 127.0.0.1:${site.plainPort}`)
    ),
    ...hosts.map((host) => `MAP ${host} 127.0.0.1:${site.port}`),
    `MAP seven.sliccy.ai 127.0.0.1:${site.port}`,
    `MAP sliccy.ai 127.0.0.1:${site.port}`,
    `MAP vault.sliccy.ai 127.0.0.1:${site.port}`,
    `MAP vault-preview.sliccy.ai 127.0.0.1:${site.port}`,
    `MAP vault-x.sliccy.ai 127.0.0.1:${site.port}`,
    `MAP vault-feature-x.sliccy.ai 127.0.0.1:${site.port}`,
    `MAP get.sliccy.ai 127.0.0.1:${site.port}`,
    `MAP echo.sliccy.ai 127.0.0.1:${site.port}`,
    `MAP lease-pilot.sliccy.ai 127.0.0.1:${site.port}`,
    `MAP ntfy.sliccy.ai 127.0.0.1:${site.port}`,
    `MAP main--seven.sliccy.ai 127.0.0.1:${site.port}`,
    `MAP www.sliccy.ai 127.0.0.1:${site.port}`,
    `MAP other.test 127.0.0.1:${site.port}`,
    `MAP discover.test 127.0.0.1:${site.port}`,
    `MAP ordinary.test 127.0.0.1:${site.port}`,
    `MAP challenged.test 127.0.0.1:${site.port}`,
    `MAP upstream.test:80 127.0.0.1:${remote.plainPort}`,
    `MAP upstream.test 127.0.0.1:${remote.port}`,
    `MAP next.test 127.0.0.1:${remote.port}`,
    `MAP hsts.dev 127.0.0.1:${remote.port}`,
    `MAP ims-na1.adobelogin.com 127.0.0.1:${adobe.port}`,
    ...extra,
  ].join(', ');
  const chrome = await start({
    roots: [['/', 'test/integration/page/']],
    coverage: process.env.SLICC_COVERAGE ? undefined : [],
    extensions: copy.paths,
    args: [
      pinned
        ? `--ignore-certificate-errors-spki-list=${spki(tls.cert)}`
        : '--ignore-certificate-errors',
      `--host-resolver-rules=${rules}`,
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      ...args,
    ],
  }).catch(async (error) => {
    await Promise.all([
      site.close(),
      remote.close(),
      adobe.close(),
      copy.remove(),
      rm(dir, { recursive: true, force: true }),
    ]);
    throw error;
  });
  const opened = new WeakMap();

  const allowedHosts = new Set(['www.sliccy.ai', 'seven.sliccy.ai']);
  function expectsExtension(hostname) {
    if (allowedHosts.has(hostname)) return true;
    const label = new RegExp(seven.originHostPattern).exec(hostname)?.[1];
    if (!label) return false;
    const { excludedLabels, excludedLabelPrefixes } = seven;
    if (excludedLabels.includes(label) || excludedLabelPrefixes.some((p) => label.startsWith(p))) {
      return false;
    }
    return true;
  }

  async function visit(t, href, opts = {}) {
    const first = opened.get(t);
    const page = first ? await first.tab() : await chrome.page(t);
    if (!first) opened.set(t, page);
    await page.goto(href);
    const host = new URL(href).hostname;
    const needsExt = opts.expectExtension ?? expectsExtension(host);
    await page.until(
      (target, ext) =>
        document.readyState === 'complete' &&
        location.href === target &&
        (!ext || 'sliccExtension' in globalThis),
      href,
      needsExt
    );
    return page;
  }

  return {
    url: chrome.url,
    profile: chrome.profile,
    site,
    cdp: chrome.cdp,
    upstream: remote,
    ims: adobe,
    extensions: copy.paths,
    visit,
    async close() {
      await chrome.close();
      await copy.remove();
      await Promise.all([site.close(), remote.close(), adobe.close()]);
      await rm(dir, { recursive: true, force: true });
    },
  };
}
