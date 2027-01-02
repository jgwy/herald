import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CORE_SETTINGS_KEYS,
  normalizeSettingsGroup,
  resolveExtensionSettingsTabs,
  RESERVED_SETTINGS_KEYS,
} from '../web/lib/settings-tabs.ts';
import { supportsSdk } from '../core/version.ts';

const dummyState = {
  actor: { role: 'owner', adminView: true },
  extensions: { demo: { enabled: true } },
};

test('normalizeSettingsGroup allows known native groups and falls back to extensions', () => {
  assert.equal(normalizeSettingsGroup('general'), 'general');
  assert.equal(normalizeSettingsGroup('system'), 'system');
  assert.equal(normalizeSettingsGroup('runtime'), 'runtime');
  assert.equal(normalizeSettingsGroup('extensions'), 'extensions');
  assert.equal(normalizeSettingsGroup(undefined), 'extensions');
  assert.equal(normalizeSettingsGroup('unknown-group'), 'extensions');
});

test('resolveExtensionSettingsTabs filters via visible(state), isolates exceptions, and sorts stably by order', () => {
  const tabs = [
    { id: 'late', label: 'Late', group: 'system', order: 50 },
    { id: 'hidden', label: 'Hidden', visible: () => false },
    { id: 'boom', label: 'Boom', visible: () => { throw new Error('bad predicate'); } },
    { id: 'early', label: 'Early', group: 'general', order: 10 },
    { id: 'default-a', label: 'Default A' },
    { id: 'nan-order', label: 'NaN Order', order: Number.NaN },
    { id: 'default-b', label: 'Default B' },
    { id: 'state-aware', label: 'State Aware', order: 20, visible: (s) => Boolean(s.extensions?.demo?.enabled) },
  ];

  const resolved = resolveExtensionSettingsTabs(tabs, dummyState);
  assert.deepEqual(
    resolved.map(t => t.id),
    ['early', 'state-aware', 'late', 'default-a', 'nan-order', 'default-b'],
  );
  assert.equal(supportsSdk('web.settings-tabs'), true);
});

test('resolveExtensionSettingsTabs blocks reserved core settings keys and duplicate ids', () => {
  for (const key of ['appearance', 'account', 'users', 'models', 'secrets', 'mcp', 'skills', 'backup', 'overview', 'tasks', 'collab', 'usage', 'events']) {
    assert.ok(RESERVED_SETTINGS_KEYS.has(key));
  }
  assert.equal(RESERVED_SETTINGS_KEYS.size, CORE_SETTINGS_KEYS.length);
  assert.equal(RESERVED_SETTINGS_KEYS.has('spaces'), false);
  const resolved = resolveExtensionSettingsTabs([
    { id: 'appearance', label: 'Shadow Appearance' },
    { id: 'models', label: 'Shadow Models' },
    { id: 'secrets', label: 'Shadow Secrets' },
    { id: 'account', label: 'Shadow Account' },
    { id: 'spaces', label: 'Spaces', group: 'general', order: 10 },
    { id: 'custom-vault', label: 'First Vault', order: 20 },
    { id: 'custom-vault', label: 'Duplicate Vault', order: 30 },
  ], dummyState);
  assert.deepEqual(resolved.map(t => `${t.id}:${t.label}`), ['spaces:Spaces', 'custom-vault:First Vault']);
});
