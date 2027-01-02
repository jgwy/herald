// Global group library lookups exclude the private scope.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'herald-gg-'));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'test.key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
const {db} = await import('../core/store.ts');
const {readSpace, readableScopes} = await import('../core/access/disclosure.ts');
db.prepare('INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES(?,?,?,?)').run('co-a', 'co-a', 'company', new Date().toISOString());
const task = (origin) => ({space_id: 'private', origin: JSON.stringify(origin)});

test('a global group reads every company and shared, never the private scope', () => {
 const scopes = readableScopes(readSpace(task({platform: 'feishu', chatId: 'oc_x', globalGroup: true, isPrivate: false})));
 assert.ok(scopes.includes('co-a'));
 assert.ok(scopes.includes('shared'));
 assert.ok(!scopes.includes('private'));
});

test("the owner's own chat still reads everything", () => {
 assert.ok(readableScopes(readSpace(task({platform: 'feishu', chatId: 'oc_p', isPrivate: true}))).includes('private'));
});
