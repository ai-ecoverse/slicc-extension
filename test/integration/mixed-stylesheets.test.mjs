import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backend } from './fixtures/cdp-675-extension-backend.mjs';

const frames = {
  root: { id: 'root', loaderId: 'ordinary-document', url: 'https://ordinary.test/' },
  plain: { id: 'plain', parentId: 'root', loaderId: 'plain-document', url: 'https://other.test/' },
  vault: {
    id: 'vault',
    parentId: 'root',
    loaderId: 'vault-document',
    url: 'https://vault.sliccy.ai/frame',
  },
};
const origin = (frame) => ({ ...frame, securityOrigin: new URL(frame.url).origin });
const sheets = {
  top: { frameId: 'root', text: '.top { color: blue }' },
  plain: { frameId: 'plain', text: '.plain { color: green }' },
  vault: { frameId: 'vault', text: '.vault-secret { color: red }' },
  unowned: { frameId: 'gone', text: '.unowned-secret { color: red }' },
  named: {
    frameId: 'root',
    text: '.named { color: purple }',
    sourceURL: 'https://vault.sliccy.ai/named.css',
  },
};
const nodes = { root: 1, plain: 2, vault: 3 };

async function mixed(t) {
  const tab = await backend();
  t.after(tab.close);
  const navigation = tab.api.webNavigation.getAllFrames;
  tab.api.webNavigation.getAllFrames = async () => [
    ...(await navigation()),
    { frameId: 1, parentFrameId: 0, documentId: 'plain-document', url: frames.plain.url },
    { frameId: 2, parentFrameId: 0, documentId: 'vault-document', url: frames.vault.url },
  ];
  const send = tab.api.debugger.sendCommand;
  tab.api.debugger.sendCommand = async (source, method, params) => {
    const usage = Object.keys(sheets).map((styleSheetId) => ({
      styleSheetId,
      used: true,
      startOffset: 0,
      endOffset: 2,
    }));
    switch (method) {
      case 'Runtime.evaluate':
        return { result: { type: 'object', objectId: '7.1.1' } };
      case 'Page.getFrameTree':
        return {
          frameTree: {
            frame: origin(frames.root),
            childFrames: [{ frame: origin(frames.plain) }, { frame: origin(frames.vault) }],
          },
        };
      case 'DOMSnapshot.captureSnapshot':
        return {
          strings: Object.keys(nodes),
          documents: Object.values(nodes).map((id, at) => ({
            frameId: at,
            nodes: { backendNodeId: [id] },
          })),
        };
      case 'DOM.getDocument':
        return {
          root: {
            nodeId: nodes.root,
            backendNodeId: nodes.root,
            nodeName: '#document',
            children: [
              { nodeId: nodes.plain, backendNodeId: nodes.plain, nodeName: 'P' },
              { nodeId: nodes.vault, backendNodeId: nodes.vault, nodeName: 'P' },
            ],
          },
        };
      case 'DOM.describeNode':
        if (!Object.values(nodes).includes(params.nodeId))
          throw new Error('{"code":-32000,"message":"Could not find node with given id"}');
        return { node: { backendNodeId: params.nodeId } };
      case 'CSS.getStyleSheetText':
        return { text: sheets[params.styleSheetId]?.text ?? '' };
      case 'CSS.collectClassNames':
        return { classNames: [params.styleSheetId] };
      case 'CSS.stopRuleUsageTracking':
        return { ruleUsage: usage };
      case 'CSS.takeCoverageDelta':
        return { coverage: usage, timestamp: 4 };
      case 'CSS.getMediaQueries':
        return {
          medias: Object.keys(sheets).map((styleSheetId) => ({
            text: `${styleSheetId}-media`,
            source: 'mediaRule',
            styleSheetId,
          })),
        };
      case 'CSS.getMatchedStylesForNode':
        return {
          matchedCSSRules: [
            {
              rule: {
                styleSheetId: params.nodeId === nodes.vault ? 'vault' : 'top',
                selectorList: { text: params.nodeId === nodes.vault ? '.vault-secret' : '.top' },
              },
            },
          ],
        };
      default:
        return send(source, method, params);
    }
  };
  for (const frame of [frames.plain, frames.vault]) {
    await tab.emit('Page.frameAttached', { frameId: frame.id, parentFrameId: 'root' });
    await tab.emit('Page.frameNavigated', { frame: origin(frame) });
  }
  for (const method of ['Page.enable', 'Runtime.enable', 'DOM.enable', 'CSS.enable'])
    assert.deepEqual((await tab.command(method)).result, {}, method);
  assert.equal((await tab.command('DOM.getDocument')).result?.root?.nodeId, nodes.root);
  for (const [styleSheetId, { frameId, sourceURL = '' }] of Object.entries(sheets))
    await tab.emit('CSS.styleSheetAdded', {
      header: { styleSheetId, frameId, sourceURL, origin: 'regular', isInline: !sourceURL },
    });
  await tab.connection.settled();
  return tab;
}

const ids = (list) => list.map((entry) => entry.styleSheetId);

test('seven: a protected child frame leaves the top and ordinary frames their stylesheets, also one from a protected origin, and withholds its own', async (t) => {
  const tab = await mixed(t);
  const added = tab.messages
    .filter((message) => message.method === 'CSS.styleSheetAdded')
    .map((message) => message.params.header.styleSheetId);
  assert.deepEqual(added, ['top', 'plain', 'named']);
  for (const styleSheetId of ['top', 'plain', 'named']) {
    assert.equal(
      (await tab.command('CSS.getStyleSheetText', { styleSheetId })).result?.text,
      sheets[styleSheetId].text
    );
    assert.deepEqual((await tab.command('CSS.collectClassNames', { styleSheetId })).result, {
      classNames: [styleSheetId],
    });
  }
  assert.deepEqual((await tab.command('CSS.startRuleUsageTracking')).result, {});
  const delta = (await tab.command('CSS.takeCoverageDelta')).result;
  assert.deepEqual(ids(delta.coverage), ['top', 'plain', 'named']);
  assert.equal(delta.timestamp, 4);
  assert.deepEqual(ids((await tab.command('CSS.stopRuleUsageTracking')).result.ruleUsage), [
    'top',
    'plain',
    'named',
  ]);
  assert.deepEqual(ids((await tab.command('CSS.getMediaQueries')).result.medias), [
    'top',
    'plain',
    'named',
  ]);
  const matched = await tab.command('CSS.getMatchedStylesForNode', { nodeId: nodes.root });
  assert.equal(matched.result?.matchedCSSRules?.[0]?.rule.styleSheetId, 'top');
  await tab.emit('CSS.styleSheetChanged', { styleSheetId: 'top' });
  await tab.emit('CSS.styleSheetRemoved', { styleSheetId: 'plain' });
  await tab.connection.settled();
  assert.ok(
    tab.messages.some(
      (message) =>
        message.method === 'CSS.styleSheetChanged' && message.params.styleSheetId === 'top'
    )
  );
  assert.ok(
    tab.messages.some(
      (message) =>
        message.method === 'CSS.styleSheetRemoved' && message.params.styleSheetId === 'plain'
    )
  );
});

test('seven: the protected frame’s stylesheets, unowned sheets, its nodes and owner-less CSS events stay withheld', async (t) => {
  const tab = await mixed(t);
  const reads = [];
  for (const styleSheetId of ['vault', 'unowned', 'never-announced']) {
    for (const [method, params] of [
      ['CSS.getStyleSheetText', { styleSheetId }],
      ['CSS.collectClassNames', { styleSheetId }],
      ['CSS.setStyleSheetText', { styleSheetId, text: '' }],
      ['CSS.getLocationForSelector', { styleSheetId, selectorText: '.vault-secret' }],
      [
        'CSS.setStyleTexts',
        {
          edits: [
            { styleSheetId: 'top', range: {}, text: '' },
            { styleSheetId, range: {}, text: '' },
          ],
        },
      ],
    ])
      reads.push([method, await tab.command(method, params)]);
  }
  for (const [method, params] of [
    ['CSS.getMatchedStylesForNode', { nodeId: nodes.vault }],
    ['CSS.getComputedStyleForNode', { nodeId: nodes.vault }],
    ['CSS.getMatchedStylesForNode', { nodeId: 99 }],
    ['CSS.forcePseudoState', { nodeId: nodes.vault, forcedPseudoClasses: ['hover'] }],
    [
      'CSS.addRule',
      {
        styleSheetId: 'top',
        ruleText: '.x {}',
        location: {},
        nodeForPropertySyntaxValidation: nodes.vault,
      },
    ],
    ['CSS.createStyleSheet', { frameId: 'vault' }],
    ['CSS.getEnvironmentVariables', {}],
    ['CSS.setLocalFontsEnabled', { enabled: false }],
    ['CSS.trackComputedStyleUpdates', { propertiesToTrack: [] }],
    ['CSS.takeComputedStyleUpdates', {}],
    ['CSS.unknownFutureRead', {}],
  ])
    reads.push([method, await tab.command(method, params)]);
  for (const [method, reply] of reads) {
    assert.match(reply.error ?? '', /slicc: refused/, method);
    assert.doesNotMatch(JSON.stringify(reply), /secret/, method);
  }
  assert.deepEqual((await tab.command('CSS.startRuleUsageTracking')).result, {});
  for (const [method, key] of [
    ['CSS.takeCoverageDelta', 'coverage'],
    ['CSS.stopRuleUsageTracking', 'ruleUsage'],
    ['CSS.getMediaQueries', 'medias'],
  ]) {
    const listed = ids((await tab.command(method)).result[key]);
    assert.deepEqual(listed, ['top', 'plain', 'named'], method);
  }
  const before = tab.messages.length;
  for (const [method, params] of [
    ['CSS.styleSheetChanged', { styleSheetId: 'vault' }],
    ['CSS.styleSheetRemoved', { styleSheetId: 'vault' }],
    ['CSS.styleSheetChanged', { styleSheetId: 'unowned' }],
    [
      'CSS.styleSheetAdded',
      {
        header: {
          styleSheetId: 'vault-late',
          frameId: 'vault',
          sourceURL: '',
          origin: 'inspector',
          isInline: false,
        },
      },
    ],
    ['CSS.computedStyleUpdated', { nodeId: nodes.vault }],
    ['CSS.fontsUpdated', { font: { fontFamily: 'secret' } }],
    ['CSS.mediaQueryResultChanged', {}],
  ])
    await tab.emit(method, params);
  await tab.connection.settled();
  assert.deepEqual(
    tab.messages.slice(before).filter((message) => message.method?.startsWith('CSS.')),
    []
  );
});

test('seven: an ordinary frame’s stylesheets are withheld once its document is replaced by a protected one', async (t) => {
  const tab = await mixed(t);
  frames.plain = { ...frames.plain, loaderId: 'plain-vault', url: 'https://vault.sliccy.ai/next' };
  t.after(() => {
    frames.plain = {
      id: 'plain',
      parentId: 'root',
      loaderId: 'plain-document',
      url: 'https://other.test/',
    };
  });
  await tab.emit('Page.frameNavigated', { frame: origin(frames.plain) });
  await tab.connection.settled();
  const reply = await tab.command('CSS.getStyleSheetText', { styleSheetId: 'plain' });
  assert.match(reply.error ?? '', /slicc: refused/);
  assert.deepEqual(
    (await tab.command('CSS.getStyleSheetText', { styleSheetId: 'top' })).result?.text,
    sheets.top.text
  );
  assert.deepEqual((await tab.command('CSS.startRuleUsageTracking')).result, {});
  assert.deepEqual(ids((await tab.command('CSS.takeCoverageDelta')).result.coverage), [
    'top',
    'named',
  ]);
});
