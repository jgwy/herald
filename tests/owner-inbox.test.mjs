import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

test("the owner hears about a company's work from that company's bot; via picks another; else the main bot", async t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-owner-inbox-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 process.env.HERALD_DATA = dir;
 process.env.HERALD_KEY = join(dir, 'test.key');
 writeFileSync(process.env.HERALD_KEY, randomBytes(32));
 const {db, saveCredential, setSetting} = await import('../core/store.ts');
 t.after(() => db.close());
 const {addChannel} = await import('../core/channel.ts');
 const {ownerInbox, ownerInboxFor, ownerInboxVia} = await import('../core/broker/desk.ts');
 addChannel({id: 'fake', label: 'x', scenes: {}, config: {save: 'bot'}, ownerDM: true, start() {}, deliver: async () => 'om'});
 const add = (id, name) => db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,?,?)").run(id, name, 'company', new Date().toISOString());
 add('main', '主工作区'); add('acme', 'ACME 公司'); add('quiet', '没有机器人');
 saveCredential('main', 'fake', {enabled: true, appId: 'main-bot', ownerId: 'ou-main', privateChatId: 'pc-main'});
 saveCredential('acme', 'fake', {enabled: true, appId: 'acme-bot', ownerId: 'ou-acme'});
 setSetting('supervisor', {spaceId: 'main', kind: 'fake', appId: 'main-bot'});

 // Nothing about a company: the main bot's private chat.
 assert.equal(ownerInbox().chatId, 'pc-main');
 // A task of ACME's: ACME's own bot, a direct message to the owner's ACME account.
 const acmeTask = {origin: JSON.stringify({platform: 'fake', configSpace: 'acme', chatId: 'g1'})};
 const to = ownerInboxFor(acmeTask);
 assert.equal(to.appId, 'acme-bot');
 assert.equal(to.openId, 'ou-acme');
 assert.equal(to.ownerDM, true);
 // A primary workspace or private task stays on the main bot; a company without a bot falls back to it too.
 assert.equal(ownerInboxFor({origin: JSON.stringify({platform: 'fake', configSpace: 'main'})}).chatId, 'pc-main');
 assert.equal(ownerInboxFor({origin: JSON.stringify({platform: 'fake', configSpace: 'quiet'})}).chatId, 'pc-main');
 // via: by space id or by name; an unknown one is refused (null), the primary workspace gives the main bot.
 assert.equal(ownerInboxVia('acme').appId, 'acme-bot');
 assert.equal(ownerInboxVia('ACME').appId, 'acme-bot');
 assert.equal(ownerInboxVia('main').chatId, 'pc-main');
 assert.equal(ownerInboxVia('nowhere'), null);
 assert.equal(ownerInboxVia(''), null);
 // A disabled company bot is skipped.
 saveCredential('acme', 'fake', {enabled: false, appId: 'acme-bot', ownerId: 'ou-acme'});
 assert.equal(ownerInboxFor(acmeTask).chatId, 'pc-main');
});
