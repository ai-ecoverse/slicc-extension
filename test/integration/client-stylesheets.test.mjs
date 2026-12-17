import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backend } from './fixtures/cdp-675-extension-backend.mjs';

const sheet = (styleSheetId, origin, extra = {}) => ({
  styleSheetId,
  frameId: 'root',
  isInline: false,
  sourceURL: '',
  origin,
  ...extra,
});
const kept = [
  sheet('inspector', 'inspector'),
  sheet('injected', 'injected'),
  sheet('injected-inline', 'injected', {
    isInline: true,
    sourceURL: 'https://example.test/x.css',
    hasSourceURL: true,
  }),
  sheet('injected-linked', 'injected', {
    sourceURL: 'https://example.test/x.css',
    hasSourceURL: false,
  }),
  sheet('injected-protected', 'injected', {
    sourceURL: 'https://vault.sliccy.ai/x.css',
    hasSourceURL: false,
  }),
];
const withheld = [
  sheet('injected-extension', 'injected', {
    sourceURL: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/content.css',
  }),
];
const shortened = kept.map((header) =>
  header.sourceURL.startsWith('https://vault.sliccy.ai/')
    ? { ...header, sourceURL: 'https://vault.sliccy.ai' }
    : header
);

test('seven: inspector and injected stylesheets on an ordinary page reach the client with their rule usage, also from a protected origin', async (t) => {
  const tab = await backend();
  t.after(tab.close);
  const usage = [...kept, ...withheld].map(({ styleSheetId }) => ({
    styleSheetId,
    used: true,
    startOffset: 0,
    endOffset: 2,
  }));
  const send = tab.api.debugger.sendCommand;
  tab.api.debugger.sendCommand = async (source, method, params) => {
    if (method === 'Runtime.evaluate') return { result: { type: 'object', objectId: '7.1.1' } };
    if (method === 'CSS.stopRuleUsageTracking') return { ruleUsage: structuredClone(usage) };
    if (method === 'CSS.takeCoverageDelta')
      return { coverage: structuredClone(usage), timestamp: 3 };
    return send(source, method, params);
  };
  for (const method of ['Runtime.enable', 'DOM.enable', 'CSS.enable'])
    assert.deepEqual((await tab.command(method)).result, {}, method);
  for (const header of [...kept, ...withheld]) await tab.emit('CSS.styleSheetAdded', { header });
  await tab.connection.settled();
  const shown = tab.messages
    .filter((message) => message.method === 'CSS.styleSheetAdded')
    .map((message) => message.params.header);
  assert.deepEqual(shown, shortened);
  assert.deepEqual((await tab.command('CSS.startRuleUsageTracking')).result, {});
  const rules = (await tab.command('CSS.stopRuleUsageTracking')).result.ruleUsage;
  const delta = (await tab.command('CSS.takeCoverageDelta')).result.coverage;
  for (const list of [rules, delta])
    for (const { styleSheetId } of kept)
      assert.ok(
        list.some((entry) => entry.styleSheetId === styleSheetId),
        styleSheetId
      );
});
