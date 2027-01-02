import assert from 'node:assert/strict';
import test from 'node:test';
import { SPACE_KIND } from '../web/format.ts';
import { getLanguage, setLanguage } from '../web/i18n.ts';
import settingsMessages from '../web/locales/settings.ts';
import { normalizeSpaces } from '../web/scenes.ts';

test('SPACE_KIND maps guest to cliVisitors in both en and zh-CN', () => {
  const prev = getLanguage();
  try {
    setLanguage({ ...prev, locale: 'en' });
    assert.equal(SPACE_KIND.guest, 'CLI guests');
    setLanguage({ ...prev, locale: 'zh-CN' });
    assert.equal(SPACE_KIND.guest, '访客（命令行）');
  } finally {
    setLanguage(prev);
  }
});

test('normalizeSpaces derives no fallback chat connectors for legacy guest spaces and orders after company', () => {
  const prev = getLanguage();
  try {
    setLanguage({ ...prev, locale: 'en' });
    const spaces = normalizeSpaces({
      spaces: [
        { id: 'guest', name: '访客（命令行）', kind: 'guest', platform: null },
        { id: 'co-acme', name: 'Acme', kind: 'company', platform: 'feishu' },
        { id: 'shared', name: '共同知识', kind: 'shared', platform: null },
        { id: 'private', name: '个人全局记忆', kind: 'private', platform: null },
      ],
      tasks: [],
      events: [],
      questions: [],
      credentials: [],
    });

    assert.deepEqual(spaces.map(s => s.id), ['private', 'shared', 'co-acme', 'guest']);
    const guest = spaces.find(s => s.id === 'guest');
    assert.ok(guest);
    assert.equal(guest.name, 'CLI guests');
    assert.deepEqual(guest.connectors, []);
    assert.equal(guest.platform, null);
  } finally {
    setLanguage(prev);
  }
});

test('guestInfo and guestDocs are defined in both en and zh-CN', () => {
  assert.equal(settingsMessages.guestInfo[0].length > 0, true);
  assert.equal(settingsMessages.guestInfo[1].length > 0, true);
  assert.equal(settingsMessages.guestDocs[0].length > 0, true);
  assert.equal(settingsMessages.guestDocs[1].length > 0, true);
});
