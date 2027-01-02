import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectHarnessConnectorIds,
  connectorProblemRoute,
  filterLoadedHarnesses,
  partitionSpaceConnectors,
  worstConnectorTone,
} from '../web/lib/harness-connectors.ts';

test('partitionSpaceConnectors separates harness connectors on private space without touching other spaces', () => {
  const harnessIds = new Set(['antigravity', 'claude']);

  // Harness-only private space leaves zero scene connectors
  const harnessOnly = partitionSpaceConnectors(
    { kind: 'private', connectors: ['antigravity', 'claude'] },
    harnessIds,
  );
  assert.deepEqual(harnessOnly.harnessConnectors, ['antigravity', 'claude']);
  assert.deepEqual(harnessOnly.sceneConnectors, []);

  // Channel connectors (feishu, qq, weixin) must never be misclassified as harness connectors
  const privWithChannel = partitionSpaceConnectors(
    { kind: 'private', connectors: ['antigravity', 'feishu', 'qq', 'weixin', 'custom-ext'] },
    harnessIds,
  );
  assert.deepEqual(privWithChannel.harnessConnectors, ['antigravity']);
  assert.deepEqual(privWithChannel.sceneConnectors, ['feishu', 'qq', 'weixin', 'custom-ext']);

  const company = partitionSpaceConnectors(
    { kind: 'company', connectors: ['feishu', 'claude'] },
    harnessIds,
  );
  assert.deepEqual(company.harnessConnectors, []);
  assert.deepEqual(company.sceneConnectors, ['feishu', 'claude']);
});

test('filterLoadedHarnesses restricts harness connector IDs to server-loaded harnesses with legacy fallback', () => {
  const bundled = [
    ['antigravity', { connectors: { antigravity: () => null } }],
    ['claude-code', { connectors: { claude: () => null } }],
  ];

  // Disabled built-in harness (claude-code) must not classify its connector ID as a harness connector
  const onlyAgy = filterLoadedHarnesses(bundled, [{ id: 'antigravity' }]);
  const onlyAgyIds = collectHarnessConnectorIds(onlyAgy);
  assert.deepEqual([...onlyAgyIds], ['antigravity']);

  const partitioned = partitionSpaceConnectors(
    { kind: 'private', connectors: ['antigravity', 'claude', 'custom-ext'] },
    onlyAgyIds,
  );
  assert.deepEqual(partitioned.harnessConnectors, ['antigravity']);
  assert.deepEqual(partitioned.sceneConnectors, ['claude', 'custom-ext']);

  // Explicit empty array means zero loaded harnesses
  assert.deepEqual(filterLoadedHarnesses(bundled, []), []);
  assert.equal(collectHarnessConnectorIds(filterLoadedHarnesses(bundled, [])).size, 0);

  // Undefined falls back to all bundled harnesses for compatibility with older servers
  const fallback = filterLoadedHarnesses(bundled, undefined);
  assert.deepEqual([...collectHarnessConnectorIds(fallback)], ['antigravity', 'claude']);
});

test('worstConnectorTone excludes harness connectors when requested and ignores unknown tones', () => {
  const harnessIds = new Set(['antigravity', 'claude']);
  const connectors = ['antigravity', 'claude'];
  const tones = { antigravity: 'ok', claude: 'bad' };

  assert.equal(worstConnectorTone(connectors, c => tones[c] || 'muted'), 'bad');
  assert.equal(worstConnectorTone(connectors, c => tones[c] || 'muted', harnessIds), 'muted');

  // Unknown tone must not yield indexOf === -1 and overwrite valid tones like 'bad' or 'ok'
  assert.equal(
    worstConnectorTone(['a', 'b'], c => (c === 'a' ? 'bad' : 'unexpected')),
    'bad',
  );
  assert.equal(
    worstConnectorTone(['a', 'b'], c => (c === 'a' ? 'unexpected' : 'ok')),
    'ok',
  );
  assert.equal(
    worstConnectorTone(['a'], () => 'unexpected'),
    'muted',
  );
});

test('connectorProblemRoute routes private harness alerts to settings/models and scene alerts to scene/<id>', () => {
  const harnessIds = new Set(['antigravity', 'claude']);
  assert.equal(
    connectorProblemRoute({ id: 'private', kind: 'private' }, 'claude', harnessIds),
    'settings/models',
  );
  assert.equal(
    connectorProblemRoute({ id: 'private', kind: 'private' }, 'custom-ext', harnessIds),
    'scene/private',
  );
  assert.equal(
    connectorProblemRoute({ id: 'co-acme', kind: 'company' }, 'feishu', harnessIds),
    'scene/co-acme',
  );
});
