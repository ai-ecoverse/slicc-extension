import assert from 'node:assert/strict';
import { test } from 'node:test';
import { engine } from '@ai-ecoverse/slicc-browsers/engine';
import vectors from '@ai-ecoverse/slicc-browsers/protected.json' with { type: 'json' };
import baseline from 'guard-baseline' with { type: 'json' };
import { frameAccessProtected, frameContentProtected } from '../../extension/guard.js';
import { protectedOrigins, strictGuard } from './fixtures/legacy-guard.mjs';

const rules = baseline.protectedOrigins;
const old = strictGuard(protectedOrigins(rules, vectors.origins), rules);
const current = engine({ extraOrigins: vectors.origins });
const inherited = (url) => !url || /^about:(?:blank|srcdoc)(?:[?#]|$)/i.test(url);
const foreign = (origin) =>
  ['chrome-extension:', 'moz-extension:', 'safari-web-extension:', 'ms-browser-extension:'].some(
    (s) => origin?.toLowerCase().startsWith(s)
  );
const strictExternal = 'opaque://exa%20mple.other.test/';
const urls = [
  strictExternal,
  'wss://vault.sliccy.ai/stream',
  'ws://seven.sliccy.ai/socket',
  'https://user@example.test@www.sliccy.ai/',
  'https://seven.sliccy.ai@get.sliccy.ai/',
  'blob:https://seven%2esliccy.ai/id',
  'view-source:https://exa%20mple.sliccy.ai/',
  'file://xn--a.example.com/x',
  'https://ims-na1.adobelogin.com/ims/authorize',
  'blob:https://ordinary.test/891388bb',
  'about:blank#form',
  'about:srcdoc',
  'data:text/html,opaque',
  'chrome-error://chromewebdata/',
  'wss://vault.sliccy.ai:8443/path',
  'ws://get.sliccy.ai/',
  'https://xn--a.%73liccy.ai/',
  'blob:http://exa%20mple.sliccy.ai/id',
  'file://exa%20mple.sliccy.ai/x',
  'ws://exa%20mple.sliccy.ai/',
  'wss://exa%20mple.sliccy.ai/',
];

function legacyURL(url, options) {
  return old.url(url, options) || old.url(url.replace(/^ws(s?):/i, 'http$1:'), options);
}

const UNICODE18 = 'Unicode 18 IDNA: a host the old parser rejected is valid and ordinary';

function reparsed(url) {
  return old.unparseable(url) && !current.unparseable(url);
}

function websocketOwner(row) {
  return (
    /^wss?:/i.test(row.url) && old.target({ ...row, url: row.url.replace(/^ws(s?):/i, 'http$1:') })
  );
}

function compare(before, after, reason, row) {
  if (before === after) return;
  assert.ok(reason, `unapproved change ${before} -> ${after}: ${JSON.stringify(row)}`);
}

test('old and engine URL decisions, including read-only and websocket evidence', () => {
  for (const url of new Set([...vectors.urls.map((row) => row.url), ...urls])) {
    for (const readOnly of [true, false]) {
      const before = legacyURL(url, { readOnly });
      const after = current.url(url, { readOnly });
      const reason = before
        ? (url === strictExternal && 'non-special scheme') ||
          (reparsed(url) && current.urlClass(url).role === 'ordinary' && UNICODE18)
        : current.unparseable(url) && 'Rust URL parser or read-only protective fallback';
      compare(before, after, reason, { url, readOnly });
    }
  }
});

test('old and engine target, cookie and partition decisions', () => {
  for (const row of vectors.targets) {
    const before = old.target(row);
    const classification = current.targetClass(row);
    const after = classification.protected;
    if ('sealed' in row) assert.equal(classification.sealed, row.sealed, JSON.stringify(row));
    const emptyDocument =
      current.inheriting(row.url) &&
      !current.url(row.url) &&
      (row.previous || row.opener || row.contextOrigin?.toLowerCase().startsWith('about:'));
    const errorDocument =
      (row.documentURL === rules.errorPage.url || row.url === rules.errorPage.url) &&
      (classification.sealed || row.url === row.unreachableURL);
    const reason =
      !before && after && classification.sealed && row.type === 'iframe'
        ? '2c: a sealed child target is protected'
        : emptyDocument || errorDocument
          ? 'own origin: opener, previous verdict and failed URL do not prevent recovery'
          : before && !after && reparsed(row.url) && classification.role === 'ordinary'
            ? UNICODE18
            : !before && after && websocketOwner(row)
              ? 'WebSocket ownership now also applies to targets'
              : !before && current.unparseable(row.url) && 'Rust URL parser';
    compare(before, after, reason, row);
    assert.equal(after, row.protected, JSON.stringify(row));
  }
  for (const row of vectors.frames) {
    const failed = row.unreachableURL ?? row.unreachableUrl;
    const confirmedError =
      row.url === rules.errorPage.url || row.documentURL === rules.errorPage.url;
    const own = legacyURL(row.securityOrigin ?? '') || old.target({ url: '', type: row.type });
    const context = row.contextOrigin?.toLowerCase().startsWith('about:')
      ? old.target({ url: 'about:blank', contextOrigin: row.contextOrigin })
      : legacyURL(row.contextOrigin ?? '');
    const before =
      own ||
      context ||
      foreign(row.url) ||
      foreign(row.securityOrigin) ||
      legacyURL(row.url) ||
      legacyURL(failed ?? '');
    const after = current.frameClass(row);
    const reason =
      before && !after.protected && !own && confirmedError && after.sealed
        ? 'own origin: recovery of a confirmed error document, never content authorization'
        : row.contextOrigin?.toLowerCase().startsWith('about:') && !own && !legacyURL(row.url)
          ? 'own origin: about: is a URL, not a reported security origin'
          : !before &&
            row.contextOrigin &&
            current.url(row.contextOrigin) &&
            'own origin: reported realm or worker owner';
    compare(before, after.protected, reason, row);
    assert.equal(after.protected, row.protected, JSON.stringify(row));
    if ('sealed' in row) assert.equal(after.sealed, row.sealed, JSON.stringify(row));
    if (row.role) assert.equal(after.role, row.role, JSON.stringify(row));
  }
  for (const { domain } of vectors.cookieDomains) {
    assert.equal(current.cookieDomain(domain), old.cookieDomain(domain), domain);
  }
  for (const { key, role, protected: want } of vectors.storageKeys) {
    const before = old.storageKey(key);
    const after = current.storageKey(key).protected;
    assert.equal(after, want, key);
    const changed = key.replace(/(^|\^0)ws(s?):/gi, '$1http$2:');
    const ws = changed !== key && old.storageKey(changed);
    const reason =
      (before && !after && role === 'ordinary' && key.split('^0').some(reparsed) && UNICODE18) ||
      (!before &&
        (ws
          ? 'WebSocket ownership now also applies to storage keys'
          : role === 'unparseable'
            ? 'strict Chromium StorageKey grammar: a malformed key is protected'
            : role === 'extra' && 'a ^0 site covers the configured extra origins it contains'));
    compare(before, after, reason, key);
  }
});

test('isolated worlds currently recognised as extension worlds remain classified as such', () => {
  for (const scheme of [
    'chrome-extension',
    'moz-extension',
    'safari-web-extension',
    'ms-browser-extension',
  ]) {
    const origin = `${scheme}://example`;
    assert.equal(current.foreignWorld(origin), true, origin);
    assert.equal(current.extensionFrame(origin), scheme === 'chrome-extension', origin);
  }
});

test('the old frame withholding rule and the explicit origin-read outcome are compared separately', () => {
  for (const url of ['', 'about:blank', 'about:srcdoc'])
    for (const read of ['failed', 'ok', 'none', 'protected']) {
      const origin = read === 'protected' ? 'https://vault.sliccy.ai' : '';
      const before = (inherited(url) && !origin) || legacyURL(origin);
      const after = frameContentProtected({
        url,
        securityOrigin: origin,
        originRead: read === 'protected' ? 'ok' : read,
      });
      compare(
        before,
        after,
        read === 'none' || read === 'ok'
          ? 'Lars: no read attempted or a successful empty read is ordinary'
          : false,
        { url, read }
      );
      assert.equal(after, read === 'failed' || read === 'protected');
    }
  for (const scheme of [
    'chrome-extension',
    'moz-extension',
    'ms-browser-extension',
    'safari-web-extension',
  ]) {
    const url = scheme + '://fixture';
    assert.equal(foreign(url), true);
    assert.equal(
      frameContentProtected({ url }),
      scheme === 'chrome-extension',
      'only Chrome extension URLs are frame destinations in this transport'
    );
  }
  for (const { origin, foreign: want, extensionFrame } of vectors.foreignWorlds) {
    const configured = current.foreignWorld(origin);
    compare(
      foreign(origin),
      configured,
      !foreign(origin)
        ? 'read-only protective fallback for an invalid origin'
        : vectors.origins.some(
            (extra) =>
              new URL(extra).protocol === 'moz-extension:' &&
              extra.toLowerCase().replace(/\.$/, '') === origin.toLowerCase().replace(/\.$/, '')
          ) && 'configured own origin is not a foreign world',
      origin
    );
    assert.equal(configured, want, origin);
    assert.equal(current.extensionFrame(origin), extensionFrame, origin);
  }
  for (const { url, inheriting } of vectors.inheritingUrls) {
    assert.equal(old.inheriting(url), current.inheriting(url), url);
    assert.equal(current.inheriting(url), inheriting, url);
  }
  for (const { host, protected: want } of vectors.zoneHosts) {
    assert.equal(old.zoneHost(host), current.zoneHost(host), host);
    assert.equal(current.zoneHost(host), want, host);
  }
  const bad = { url: rules.errorPage.url, unreachableUrl: 'not a url' };
  assert.equal(frameAccessProtected(bad), false);
  assert.equal(frameContentProtected(bad), true);
});

test('only a formerly authorised https sender has the seven role', () => {
  assert.equal(baseline.protectedOrigins.errorPage.target, 'previous');
  const { originHostPattern, excludedLabels, excludedLabelPrefixes } = baseline.seven;
  const pattern = new RegExp(originHostPattern);
  const hosts = [
    'www',
    'seven',
    'main--seven',
    'vault-preview',
    'vault-x',
    '-seven',
    'seven-',
    'a.b',
    'a'.repeat(63),
    'a'.repeat(64),
    ...excludedLabels,
  ];
  const urls = hosts.flatMap((name) =>
    ['http', 'https'].map((scheme) => `${scheme}://${name}.sliccy.ai/`)
  );
  for (const url of [...urls, ...vectors.urls.map((row) => row.url)]) {
    if (!URL.canParse(url)) continue;
    const u = new URL(url);
    const label = pattern.exec(u.hostname)?.[1];
    const before = Boolean(
      u.protocol === 'https:' &&
        label &&
        !excludedLabels.includes(label) &&
        !excludedLabelPrefixes.some((p) => label.startsWith(p))
    );
    const after = current.urlClass(url).role === 'seven';
    const role = current.urlClass(url).role;
    const reason =
      before &&
      !after &&
      ((current.unparseable(url) && 'Rust URL parser') ||
        (role === 'slicc' &&
          'Unicode 18 IDNA: a one-label Unicode host that IDNA rejects keeps the zone class, slicc, and is never a Seven label'));
    compare(before, after, reason, url);
  }
});
