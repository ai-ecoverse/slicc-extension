import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { launch } from './chrome.mjs';
import { extId } from './extension-page.mjs';

const catalog = JSON.parse(
  await readFile(
    new URL('../../node_modules/@ai-ecoverse/slicc-browsers/catalog.json', import.meta.url)
  )
);
const ordinary = 'https://ordinary.test/marker';
const fakeId = 'a'.repeat(32);
const manifestId = 'https://ordinary.test/app';
const DOMAIN_METHODS = {
  Cast: [
    'enable',
    'disable',
    'setSinkToUse',
    'startDesktopMirroring',
    'startTabMirroring',
    'stopCasting',
  ],
  Extensions: [
    'enable',
    'disable',
    'loadUnpacked',
    'uninstall',
    'getStorageItems',
    'setStorageItems',
    'removeStorageItems',
    'clearStorageItems',
    'triggerAction',
  ],
  Tethering: ['enable', 'disable', 'bind', 'unbind'],
  Tracing: [
    'enable',
    'disable',
    'start',
    'end',
    'getCategories',
    'getTrackEventDescriptor',
    'recordClockSyncMarker',
    'requestMemoryDump',
  ],
};

function params(method, targetId) {
  const table = {
    'BackgroundService.clearEvents': { service: 'backgroundFetch' },
    'Emulation.addScreen': { left: 0, top: 0, width: 800, height: 600 },
    'Emulation.removeScreen': { screenId: '1' },
    'Emulation.setPrimaryScreen': { screenId: '1' },
    'Emulation.updateScreen': { screenId: '1', width: 640 },
    'Network.deleteDeviceBoundSession': { key: { site: 'https://ordinary.test', id: 'x' } },
    'Network.enableDeviceBoundSessions': { enable: false },
    'Browser.addPrivacySandboxEnrollmentOverride': { url: 'https://ordinary.test' },
    'Browser.executeBrowserCommand': { commandId: 'openTabSearch' },
    'Browser.setGlobalPrivacyControl': { enabled: false },
    'Cast.setSinkToUse': { sinkName: 'probe' },
    'Cast.startDesktopMirroring': { sinkName: 'probe' },
    'Cast.startTabMirroring': { sinkName: 'probe' },
    'Cast.stopCasting': { sinkName: 'probe' },
    'Extensions.loadUnpacked': { path: '/nonexistent-probe' },
    'Extensions.uninstall': { id: fakeId },
    'Extensions.getStorageItems': { id: fakeId, storageArea: 'local' },
    'Extensions.setStorageItems': { id: fakeId, storageArea: 'local', values: {} },
    'Extensions.removeStorageItems': { id: fakeId, storageArea: 'local', keys: [] },
    'Extensions.clearStorageItems': { id: fakeId, storageArea: 'local' },
    'Extensions.triggerAction': { id: fakeId, targetId },
    'Memory.setPressureNotificationsSuppressed': { suppressed: false },
    'Memory.simulatePressureNotification': { level: 'moderate' },
    'Memory.startSampling': { samplingInterval: 100000 },
    'PWA.changeAppUserSettings': { manifestId },
    'PWA.install': { manifestId },
    'PWA.launch': { manifestId },
    'PWA.launchFilesInApp': { manifestId, files: [] },
    'PWA.openCurrentPageInApp': { manifestId },
    'PWA.uninstall': { manifestId },
    'Page.setDownloadBehavior': { behavior: 'default' },
    'Security.setIgnoreCertificateErrors': { ignore: false },
    'Security.setOverrideCertificateErrors': { override: false },
    'Target.exposeDevToolsProtocol': { targetId },
    'Target.getDevToolsTarget': { targetId },
    'Target.openDevTools': { targetId },
    'Target.sendMessageToTarget': { targetId, message: '{}' },
    'Target.setRemoteLocations': { locations: [{ host: 'localhost', port: 9 }] },
    'Tethering.bind': { port: 49999 },
    'Tethering.unbind': { port: 49999 },
    'Tracing.recordClockSyncMarker': { syncId: 'probe' },
  };
  return table[method] ?? {};
}

const LAST = [
  'ServiceWorker.stopAllWorkers',
  'Browser.crashGpuProcess',
  'Browser.crash',
  'Browser.close',
];

function methods() {
  const out = [];
  for (const entry of catalog.commandScope.neverForward) {
    if (!entry.endsWith('.*')) out.push(entry);
    else {
      const domain = entry.slice(0, -2);
      for (const name of [...(DOMAIN_METHODS[domain] ?? ['enable', 'disable']), 'probeMissing'])
        out.push(`${domain}.${name}`);
    }
  }
  const unique = [...new Set(out)];
  return [
    'Runtime.evaluate',
    'Memory.getDOMCounters',
    ...unique.filter((m) => !LAST.includes(m)),
    ...LAST.filter((m) => unique.includes(m)),
  ];
}

async function worker(chrome) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const { targetInfos } = await chrome.cdp.send('Target.getTargets');
    const target = targetInfos.find(
      (info) =>
        info.type === 'service_worker' && info.url === `chrome-extension://${extId}/background.js`
    );
    if (target) {
      const { sessionId } = await chrome.cdp.send('Target.attachToTarget', {
        targetId: target.targetId,
        flatten: true,
      });
      const run = async (expression) => {
        const answer = await chrome.cdp.send(
          'Runtime.evaluate',
          { expression, returnByValue: true, awaitPromise: true },
          sessionId,
          15000
        );
        if (answer.exceptionDetails) throw new Error(JSON.stringify(answer.exceptionDetails));
        return answer.result?.value;
      };
      const ready = await run(
        "typeof chrome?.tabs?.query + ',' + typeof chrome?.debugger?.sendCommand"
      ).catch(() => undefined);
      if (ready === 'function,function') return run;
      console.log(`PROBE worker not ready: ${ready}`);
      await chrome.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('no extension service worker');
}

test('probe: native chrome.debugger answers for the catalog command scope', async (t) => {
  const chrome = await launch({ realistic: true });
  const rows = [];
  try {
    await chrome.visit(t, ordinary, { expectExtension: false });
    let run = await worker(chrome);
    const ua = await run('navigator.userAgent');
    console.log(`PROBE ua ${ua}`);
    const setup = `(async () => {
      const [tab] = await chrome.tabs.query({ url: ${JSON.stringify(`${ordinary}*`)} });
      if (!tab) throw new Error('no ordinary tab');
      globalThis.__probeTab = tab.id;
      const targets = await chrome.debugger.getTargets();
      const own = targets.find((target) => target.tabId === tab.id);
      if (!globalThis.__probeAttached) {
        await chrome.debugger.attach({ tabId: tab.id }, '1.3');
        globalThis.__probeAttached = true;
      }
      return own?.id ?? '';
    })()`;
    let targetId = await run(setup);
    for (const method of methods()) {
      const p = method === 'Runtime.evaluate' ? { expression: '1' } : params(method, targetId);
      const expression = `(async () => {
        if (!globalThis.__probeAttached) {
          await chrome.debugger.attach({ tabId: globalThis.__probeTab }, '1.3');
          globalThis.__probeAttached = true;
        }
        let timer;
        try {
          const result = await Promise.race([
            chrome.debugger.sendCommand({ tabId: globalThis.__probeTab }, ${JSON.stringify(method)}, ${JSON.stringify(p)}),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('probe timeout 5000ms')), 5000); }),
          ]);
          return { ok: true, result: JSON.stringify(result ?? null).slice(0, 160) };
        } catch (error) {
          const text = String(error?.message ?? error);
          if (/detached|not attached/i.test(text)) globalThis.__probeAttached = false;
          return { ok: false, error: text.slice(0, 300) };
        } finally {
          clearTimeout(timer);
        }
      })()`;
      let row;
      try {
        row = await run(expression);
      } catch (error) {
        row = { ok: false, error: `worker gone: ${String(error?.message ?? error).slice(0, 200)}` };
        try {
          run = await worker(chrome);
          targetId = await run(setup);
        } catch (again) {
          console.log(`PROBE ${method} lost the browser: ${again?.message ?? again}`);
          rows.push({ method, ...row });
          break;
        }
      }
      rows.push({ method, ...row });
      console.log(
        `PROBE ${row.ok ? 'ACCEPTED' : 'REJECTED'} ${method} ${row.ok ? row.result : row.error}`
      );
    }
  } finally {
    console.log(`PROBE JSON ${JSON.stringify(rows)}`);
    t.diagnostic(`PROBE JSON ${JSON.stringify(rows)}`);
    await chrome.close().catch(() => undefined);
  }
  assert.ok(rows.length > 0);
});
