import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'herald-dl-fallback-'));
writeFileSync(join(dir, 'master.key'), Buffer.alloc(32, 7));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'master.key');
process.env.NODE_ENV = 'test';

const {db, now, saveCredential, setSetting} = await import('../core/store.ts');
const {registerChat} = await import('../core/conversation/collab.ts');
const {
 canFallbackResourceDownloadToBot,
 canFallbackResourceDownloadToBotLive,
 isUserScopeDownloadError,
 keepOutputName,
 parseResourceDownloadMessageId,
 runDownloadWithFallback,
} = await import('../channels/feishu/tool.ts');

test.after(() => {
 rmSync(dir, {recursive: true, force: true});
});

function insertTask({id, space_id, status = 'running', mode = 'work', origin}) {
 const ts = now();
 db.prepare(
  'INSERT OR REPLACE INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES(?,?,?,?,?,?,?,?,?)',
 ).run(id, space_id, id, 'test', status, mode, JSON.stringify(origin), ts, ts);
 return db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
}

test('parseResourceDownloadMessageId rejects duplicate flags, missing/malformed params, -- terminator, and unknown flags', () => {
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id', 'om_123_abc-9', '--file-key', 'file_v3_1', '--type', 'file']),
  'om_123_abc-9',
 );
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id=om_456', '--file-key=file_v3_1', '--output=report.pdf']),
  'om_456',
 );
 // Missing --file-key MUST be rejected
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id', 'om_123']),
  null,
 );
 // Repeated --message-id / --file-key / --type / --output MUST all be rejected
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id', 'om_grp', '--message-id', 'om_dm', '--file-key', 'file_1']),
  null,
 );
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id', 'om_grp', '--file-key', 'file_1', '--file-key=file_2']),
  null,
 );
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id', 'om_grp', '--file-key', 'file_1', '--type', 'file', '--type', 'image']),
  null,
 );
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id', 'om_grp', '--file-key', 'file_1', '--output', 'a.pdf', '--output', 'b.pdf']),
  null,
 );
 // Invalid --message-id or --file-key format MUST be rejected
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id', 'bad_123', '--file-key', 'file_1']),
  null,
 );
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id', 'om_', '--file-key', 'file_1']),
  null,
 );
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id', 'om_123', '--file-key', 'file 1']),
  null,
 );
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id', 'om_123', '--file-key', 'file\n1']),
  null,
 );
 // Path / URL metacharacters in --file-key MUST be rejected
 for (const badKey of ['../secret', 'a/b', 'a\\b', 'file_1?x=1', 'file_1#frag', 'file%2f1', 'file&a=1']) {
  assert.equal(
   parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id', 'om_123', '--file-key', badKey]),
   null,
  );
 }
 // Terminator, unknown flag, or wrong command MUST be rejected
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id', 'om_grp', '--file-key', 'file_1', '--', '--message-id', 'om_dm']),
  null,
 );
 assert.equal(
  parseResourceDownloadMessageId(['im', '+messages-resources-download', '--message-id', 'om_grp', '--file-key', 'file_1', '--extra', '1']),
  null,
 );
 assert.equal(
  parseResourceDownloadMessageId(['im', '+chat-messages-list', '--message-id', 'om_grp', '--file-key', 'file_1']),
  null,
 );
});

test('keepOutputName sanitizes every --output occurrence, not only the first', () => {
 const args = ['im', '+messages-resources-download', '--output', '/etc/a.pdf', '--output=../../b.txt', '--output', '..'];
 keepOutputName(args);
 assert.deepEqual(args, ['im', '+messages-resources-download', '--output', 'a.pdf', '--output', 'b.txt']);
 // And duplicate sanitized --output flags are still rejected by parseResourceDownloadMessageId
 assert.equal(parseResourceDownloadMessageId([...args, '--message-id', 'om_123', '--file-key', 'file_1']), null);
});

test('isUserScopeDownloadError matches only missing user OAuth scope/token errors and rejects 230002/230027/bare words', () => {
 assert.equal(isUserScopeDownloadError({ok: true}), false);
 // Allowed user OAuth scope / token / login errors
 assert.equal(isUserScopeDownloadError({ok: false, error: {code: 99991672, message: 'missing_scope im:message.group_msg:get_as_user'}}), true);
 assert.equal(isUserScopeDownloadError({ok: false, error: {code: 99991679, message: 'user unauthorized'}}), true);
 assert.equal(isUserScopeDownloadError({ok: false, error: {code: 99991668, message: 'Invalid access token'}}), true);
 assert.equal(isUserScopeDownloadError({ok: false, error: {code: 99991677, message: 'Token expired'}}), true);
 assert.equal(isUserScopeDownloadError({ok: false, error: {type: 'missing_scope', message: 'im:message.group_msg:get_as_user'}}), true);
 assert.equal(isUserScopeDownloadError({ok: false, diagnostic: 'user_access_token is missing; run lark-cli auth login'}), true);
 assert.equal(isUserScopeDownloadError({ok: false, diagnostic: 'Error: no user logged in'}), true);
 assert.equal(isUserScopeDownloadError({ok: false, diagnostic: 'not logged in'}), true);
 // Rejected: 230002 (not in chat), 230027 (access denied), 230011 (not found), timeout
 assert.equal(isUserScopeDownloadError({ok: false, error: {code: 230002, message: 'user not in chat'}}), false);
 assert.equal(isUserScopeDownloadError({ok: false, error: {code: 230027, message: 'no permission to download'}}), false);
 assert.equal(isUserScopeDownloadError({ok: false, diagnostic: 'API error 230002: user_access_token denied'}), false);
 assert.equal(isUserScopeDownloadError({ok: false, diagnostic: 'API error 230027: missing_scope'}), false);
 assert.equal(isUserScopeDownloadError({ok: false, error: {code: 230011, message: 'message not found'}}), false);
 assert.equal(isUserScopeDownloadError({ok: false, diagnostic: 'ETIMEDOUT'}), false);
 // Rejected: broad bare words (permission / scope / unauthorized) and filename collisions
 assert.equal(isUserScopeDownloadError({ok: false, diagnostic: 'permission denied for scope_notes.pdf'}), false);
 assert.equal(isUserScopeDownloadError({ok: false, error: {message: 'unauthorized request for permission.txt'}}), false);
 assert.equal(isUserScopeDownloadError({ok: false, file: 'missing_scope.pdf', error: {message: 'download failed'}}), false);
 assert.equal(isUserScopeDownloadError({ok: false, error: {code: 230011, message: 'not found'}, output: 'missing_scope.pdf'}), false);
});

test('canFallbackResourceDownloadToBot enforces overheard, denied/retracted, platform/appId/enabled, globalGroup, and ownerPrivateSeat', () => {
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('s1','s1','company',?)").run(now());
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('s2','s2','company',?)").run(now());
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('alpha','alpha','company',?)").run(now());
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('beta','beta','company',?)").run(now());
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('private','private','personal',?)").run(now());

 saveCredential('s1', 'feishu', {appId: 'cli_app1', appSecret: 'sec', enabled: true, ownerId: 'u_owner', privateChatId: 'oc_p2p1'});
 saveCredential('alpha', 'feishu', {appId: 'cli_alpha', appSecret: 'sec', enabled: true, ownerId: 'u_owner', privateChatId: 'oc_p2p_alpha'});
 saveCredential('beta', 'feishu', {appId: 'cli_beta', appSecret: 'sec', enabled: false, ownerId: 'u_owner', privateChatId: 'oc_p2p_beta'});

 registerChat('cli_app1', 's1', 'oc_grp1', {name: 'Group 1', kind: 'group', member: 1});
 registerChat('cli_app1', 's1', 'oc_grp2', {name: 'Group 2', kind: 'group', member: 1});
 registerChat('cli_app1', 's1', 'oc_old', {name: 'Kicked Group', kind: 'group', member: 0});
 registerChat('cli_app1', 's1', 'oc_p2p1', {name: '', kind: 'p2p', member: 0});
 registerChat('cli_app1', 's1', 'oc_p2p_other', {name: '', kind: 'p2p', member: 0});
 registerChat('cli_alpha', 'alpha', 'oc_global1', {name: 'Global Group', kind: 'group', member: 1});
 registerChat('cli_beta', 'beta', 'oc_beta1', {name: 'Beta Group', kind: 'group', member: 1});

 const ins = db.prepare(
  'INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,created,source,handled) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
 );
 ins.run('m1', 's1', 'cli_app1', 'oc_grp1', 'om_grp1_msg', 'u1', 'Alice', 'user', '[文件 a.zip file_v3_1]', now(), 'event', null);
 ins.run('m2', 's1', 'cli_app1', 'oc_grp2', 'om_grp2_msg', 'u2', 'Bob', 'user', '[文件 b.zip file_v3_2]', now(), 'event', null);
 ins.run('m3', 's1', 'cli_app1', 'oc_old', 'om_old_msg', 'u1', 'Alice', 'user', '[文件 old.zip file_v3_3]', now(), 'event', null);
 ins.run('m4', 's1', 'cli_app1', 'oc_p2p1', 'om_p2p_msg', 'u_owner', 'Owner', 'user', '[文件 secret.pdf file_v3_4]', now(), 'event', null);
 ins.run('m5', 's1', 'cli_app1', 'oc_p2p_other', 'om_p2p_other_msg', 'u2', 'Bob', 'user', '[文件 bob.pdf file_v3_5]', now(), 'event', null);
 ins.run('m6', 's1', 'cli_app1', 'oc_grp1', 'om_denied_msg', 'u_bad', 'Blocked', 'user', '[文件 bad.zip file_v3_6]', now(), 'event', 'denied');
 ins.run('m7', 's1', 'cli_app1', 'oc_grp1', 'om_retracted_msg', 'u1', 'Alice', 'user', '[已撤回]', now(), 'event', null);
 ins.run('m8', 'alpha', 'cli_alpha', 'oc_global1', 'om_global_msg', 'u1', 'Alice', 'user', '[文件 g.zip file_v3_8]', now(), 'event', null);
 ins.run('m9', 'beta', 'cli_beta', 'oc_beta1', 'om_beta_msg', 'u1', 'Alice', 'user', '[文件 beta.zip file_v3_9]', now(), 'event', null);

 const dl = (mid) => ['im', '+messages-resources-download', '--message-id', mid, '--file-key', 'file_v3_1', '--type', 'file'];

 // 1. Non-owner in oc_grp1: allowed ONLY for active non-denied non-retracted same-group messages
 const memberGrp1 = {space_id: 's1', task: {space_id: 's1', mode: 'work', origin: JSON.stringify({platform: 'feishu', configSpace: 's1', appId: 'cli_app1', chatId: 'oc_grp1', isPrivate: false, isOwner: false, senderId: 'u1', senderType: 'user'})}};
 assert.equal(canFallbackResourceDownloadToBot(dl('om_grp1_msg'), 'cli_app1', memberGrp1, 's1'), true);
 assert.equal(canFallbackResourceDownloadToBot(dl('om_grp2_msg'), 'cli_app1', memberGrp1, 's1'), false);
 assert.equal(canFallbackResourceDownloadToBot(dl('om_old_msg'), 'cli_app1', memberGrp1, 's1'), false);
 assert.equal(canFallbackResourceDownloadToBot(dl('om_p2p_msg'), 'cli_app1', memberGrp1, 's1'), false);
 assert.equal(canFallbackResourceDownloadToBot(dl('om_denied_msg'), 'cli_app1', memberGrp1, 's1'), false);
 assert.equal(canFallbackResourceDownloadToBot(dl('om_retracted_msg'), 'cli_app1', memberGrp1, 's1'), false);

 // 2. Borrowed space (task in s2 borrowing s1): rejected
 const borrowed = {space_id: 's2', task: {space_id: 's2', mode: 'work', origin: JSON.stringify({platform: 'feishu', configSpace: 's2', appId: 'cli_app1', chatId: 'oc_grp1', isPrivate: false, isOwner: false, senderId: 'u1', senderType: 'user'})}};
 assert.equal(canFallbackResourceDownloadToBot(dl('om_grp1_msg'), 'cli_app1', borrowed, 's1'), false);

 // 3. Overheard tasks (same group, even with isOwner=true): rejected
 const overheardOwner = {space_id: 's1', task: {space_id: 's1', mode: 'qa', origin: JSON.stringify({platform: 'feishu', configSpace: 's1', appId: 'cli_app1', chatId: 'oc_grp1', isPrivate: false, isOwner: true, implicit: true, senderId: 'u_owner', senderType: 'user'})}};
 assert.equal(canFallbackResourceDownloadToBot(dl('om_grp1_msg'), 'cli_app1', overheardOwner, 's1'), false);
 assert.equal(canFallbackResourceDownloadToBot(dl('om_p2p_msg'), 'cli_app1', overheardOwner, 's1'), false);
 const overheardAmbient = {space_id: 's1', task: {space_id: 's1', mode: 'qa', origin: JSON.stringify({platform: 'feishu', configSpace: 's1', appId: 'cli_app1', chatId: 'oc_grp1', isPrivate: false, isOwner: false, ambient: true, senderId: 'u1', senderType: 'user'})}};
 assert.equal(canFallbackResourceDownloadToBot(dl('om_grp1_msg'), 'cli_app1', overheardAmbient, 's1'), false);

 // 4. Cross-platform, mismatched appId, and disabled credential: all rejected
 const qqOrigin = {space_id: 's1', task: {space_id: 's1', mode: 'work', origin: JSON.stringify({platform: 'qq', configSpace: 's1', appId: 'cli_app1', chatId: 'oc_grp1', isPrivate: false, isOwner: false, senderId: 'u1', senderType: 'user'})}};
 assert.equal(canFallbackResourceDownloadToBot(dl('om_grp1_msg'), 'cli_app1', qqOrigin, 's1'), false);
 const wrongAppOrigin = {space_id: 's1', task: {space_id: 's1', mode: 'work', origin: JSON.stringify({platform: 'feishu', configSpace: 's1', appId: 'cli_other', chatId: 'oc_grp1', isPrivate: false, isOwner: false, senderId: 'u1', senderType: 'user'})}};
 assert.equal(canFallbackResourceDownloadToBot(dl('om_grp1_msg'), 'cli_app1', wrongAppOrigin, 's1'), false);
 const disabledSpace = {space_id: 'beta', task: {space_id: 'beta', mode: 'work', origin: JSON.stringify({platform: 'feishu', configSpace: 'beta', appId: 'cli_beta', chatId: 'oc_beta1', isPrivate: false, isOwner: false, senderId: 'u1', senderType: 'user'})}};
 assert.equal(canFallbackResourceDownloadToBot(dl('om_beta_msg'), 'cli_beta', disabledSpace, 'beta'), false);

 // 5. Owner in group: allowed for same group, blocked for DM
 const ownerInGroup = {space_id: 's1', task: {space_id: 's1', mode: 'work', origin: JSON.stringify({platform: 'feishu', configSpace: 's1', appId: 'cli_app1', chatId: 'oc_grp1', isPrivate: false, isOwner: true, senderId: 'u_owner', senderType: 'user'})}};
 assert.equal(canFallbackResourceDownloadToBot(dl('om_grp1_msg'), 'cli_app1', ownerInGroup, 's1'), true);
 assert.equal(canFallbackResourceDownloadToBot(dl('om_p2p_msg'), 'cli_app1', ownerInGroup, 's1'), false);

 // 6. Owner private seat: allowed for owner's own DM & unsynced messages, but blocked for disabled cred, denied/retracted, and other users' p2p DM
 const ownerDashboard = {space_id: 'private', task: {space_id: 'private', mode: 'work', origin: JSON.stringify({platform: 'dashboard', isOwner: true})}};
 assert.equal(canFallbackResourceDownloadToBot(dl('om_p2p_msg'), 'cli_app1', ownerDashboard, 's1'), true);
 assert.equal(canFallbackResourceDownloadToBot(dl('om_unsynced_999'), 'cli_app1', ownerDashboard, 's1'), true);
 assert.equal(canFallbackResourceDownloadToBot(dl('om_p2p_other_msg'), 'cli_app1', ownerDashboard, 's1'), false);
 assert.equal(canFallbackResourceDownloadToBot(dl('om_denied_msg'), 'cli_app1', ownerDashboard, 's1'), false);
 assert.equal(canFallbackResourceDownloadToBot(dl('om_retracted_msg'), 'cli_app1', ownerDashboard, 's1'), false);
 assert.equal(canFallbackResourceDownloadToBot(dl('om_beta_msg'), 'cli_beta', ownerDashboard, 'beta'), false);

 // 7. Global group task (w.space_id = 'private', globalGroup: true, configSpace: 'alpha'):
 // MUST fail-closed when supervisor is null/mismatched, and allow only when supervisor matches alpha/feishu/cli_alpha
 const globalGrpTask = {space_id: 'private', task: {space_id: 'private', mode: 'work', origin: JSON.stringify({platform: 'feishu', configSpace: 'alpha', appId: 'cli_alpha', chatId: 'oc_global1', isPrivate: false, globalGroup: true, isOwner: false, senderId: 'u1', senderType: 'user'})}};
 setSetting('supervisor', null);
 assert.equal(canFallbackResourceDownloadToBot(dl('om_global_msg'), 'cli_alpha', globalGrpTask, 'alpha'), false);
 const tGlobalNullSup = insertTask({
  id: 't_global_null_sup',
  space_id: 'private',
  status: 'running',
  origin: {platform: 'feishu', configSpace: 'alpha', appId: 'cli_alpha', chatId: 'oc_global1', isPrivate: false, globalGroup: true, isOwner: false, senderId: 'u1', senderType: 'user'},
 });
 assert.equal(canFallbackResourceDownloadToBotLive(dl('om_global_msg'), 'cli_alpha', {task_id: tGlobalNullSup.id, space_id: 'private', task: tGlobalNullSup}, 'alpha'), false);

 setSetting('supervisor', {spaceId: 'alpha', kind: 'feishu', appId: 'cli_alpha'});
 assert.equal(canFallbackResourceDownloadToBot(dl('om_global_msg'), 'cli_alpha', globalGrpTask, 'alpha'), true);
 assert.equal(canFallbackResourceDownloadToBotLive(dl('om_global_msg'), 'cli_alpha', {task_id: tGlobalNullSup.id, space_id: 'private', task: tGlobalNullSup}, 'alpha'), true);
 assert.equal(canFallbackResourceDownloadToBot(dl('om_grp1_msg'), 'cli_app1', globalGrpTask, 's1'), false);
 setSetting('supervisor', null);
});

test('runDownloadWithFallback enforces TOCTOU live checks (cancelled task, changed cred, retracted msg) and handles oversized bot success', async () => {
 const dl = ['im', '+messages-resources-download', '--message-id', 'om_grp1_msg', '--file-key', 'file_v3_1', '--type', 'file'];
 const baseOrigin = {platform: 'feishu', configSpace: 's1', appId: 'cli_app1', chatId: 'oc_grp1', isPrivate: false, isOwner: false, senderId: 'u1', senderType: 'user'};

 // A. Happy path: --as user returns 99991672 missing_scope, live task stays running -> falls back to --as bot
 const tOk = insertTask({id: 't_fallback_ok', space_id: 's1', status: 'running', origin: baseOrigin});
 const callsOk = [];
 const resOk = await runDownloadWithFallback('s1', dl, {task_id: tOk.id, space_id: 's1', task: tOk}, async (_space, args) => {
  callsOk.push(args.at(-1));
  if (args.at(-1) === 'user') return {r: {ok: false, error: {code: 99991672, message: 'missing_scope im:message.group_msg:get_as_user'}}, files: []};
  return {r: {ok: true, exitCode: 0}, files: ['/session/downloads/a.zip']};
 });
 assert.deepEqual(callsOk, ['user', 'bot']);
 assert.equal(resOk.ok, true);
 assert.deepEqual(resOk.files, ['/session/downloads/a.zip']);

 // B. TOCTOU: task cancelled during --as user await -> MUST NOT invoke --as bot
 const tCancel = insertTask({id: 't_fallback_cancel', space_id: 's1', status: 'running', origin: baseOrigin});
 const callsCancel = [];
 const resCancel = await runDownloadWithFallback('s1', dl, {task_id: tCancel.id, space_id: 's1', task: tCancel}, async (_space, args) => {
  callsCancel.push(args.at(-1));
  db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(tCancel.id);
  return {r: {ok: false, error: {code: 99991672, message: 'missing_scope im:message.group_msg:get_as_user'}}, files: []};
 });
 assert.deepEqual(callsCancel, ['user']);
 assert.equal(resCancel.ok, false);
 assert.equal(canFallbackResourceDownloadToBotLive(dl, 'cli_app1', {task_id: tCancel.id, space_id: 's1', task: tCancel}, 's1'), false);

 // C. TOCTOU: credential appId changed or disabled during --as user await -> MUST NOT invoke --as bot
 const tCred = insertTask({id: 't_fallback_cred', space_id: 's1', status: 'running', origin: baseOrigin});
 const callsCred = [];
 try {
  const resCred = await runDownloadWithFallback('s1', dl, {task_id: tCred.id, space_id: 's1', task: tCred}, async (_space, args) => {
   callsCred.push(args.at(-1));
   saveCredential('s1', 'feishu', {appId: 'cli_app1_rotated', appSecret: 'sec', enabled: true, ownerId: 'u_owner', privateChatId: 'oc_p2p1'});
   return {r: {ok: false, error: {code: 99991679, message: 'user unauthorized'}}, files: []};
  });
  assert.deepEqual(callsCred, ['user']);
  assert.equal(resCred.ok, false);
 } finally {
  saveCredential('s1', 'feishu', {appId: 'cli_app1', appSecret: 'sec', enabled: true, ownerId: 'u_owner', privateChatId: 'oc_p2p1'});
 }

 // D. TOCTOU: message retracted during --as user await -> MUST NOT invoke --as bot
 const tRetract = insertTask({id: 't_fallback_retract', space_id: 's1', status: 'running', origin: baseOrigin});
 const callsRetract = [];
 try {
  await runDownloadWithFallback('s1', dl, {task_id: tRetract.id, space_id: 's1', task: tRetract}, async (_space, args) => {
   callsRetract.push(args.at(-1));
   db.prepare("UPDATE chat_messages SET text='[已撤回]' WHERE app_id='cli_app1' AND message_id='om_grp1_msg'").run();
   return {r: {ok: false, error: {code: 99991672, message: 'missing_scope'}}, files: []};
  });
  assert.deepEqual(callsRetract, ['user']);
 } finally {
  db.prepare("UPDATE chat_messages SET text='[文件 a.zip file_v3_1]' WHERE app_id='cli_app1' AND message_id='om_grp1_msg'").run();
 }

 // E. TOCTOU: globalGroup supervisor revoked during --as user await -> MUST NOT invoke --as bot
 setSetting('supervisor', {spaceId: 'alpha', kind: 'feishu', appId: 'cli_alpha'});
 const tGlobal = insertTask({
  id: 't_fallback_global',
  space_id: 'private',
  status: 'running',
  origin: {platform: 'feishu', configSpace: 'alpha', appId: 'cli_alpha', chatId: 'oc_global1', isPrivate: false, globalGroup: true, isOwner: false, senderId: 'u1', senderType: 'user'},
 });
 const callsGlobal = [];
 await runDownloadWithFallback('alpha', ['im', '+messages-resources-download', '--message-id', 'om_global_msg', '--file-key', 'file_v3_8', '--type', 'file'], {task_id: tGlobal.id, space_id: 'private', task: tGlobal}, async (_space, args) => {
  callsGlobal.push(args.at(-1));
  setSetting('supervisor', null);
  return {r: {ok: false, error: {code: 99991672, message: 'missing_scope'}}, files: []};
 });
 assert.deepEqual(callsGlobal, ['user']);

 // F. TOCTOU: private-space Feishu owner DM checks live ownerId / privateChatId / supervisor
 const dmDl = ['im', '+messages-resources-download', '--message-id', 'om_p2p_msg', '--file-key', 'file_v3_4', '--type', 'file'];
 const dmOrigin = {platform: 'feishu', configSpace: 's1', appId: 'cli_app1', chatId: 'oc_p2p1', isPrivate: true, isOwner: true, senderId: 'u_owner', senderType: 'user'};
 setSetting('supervisor', {spaceId: 's1', kind: 'feishu', appId: 'cli_app1'});
 const tOwnerDm = insertTask({id: 't_fallback_owner_dm', space_id: 'private', status: 'running', origin: dmOrigin});
 assert.equal(canFallbackResourceDownloadToBotLive(dmDl, 'cli_app1', {task_id: tOwnerDm.id, space_id: 'private', task: tOwnerDm}, 's1'), true);
 // Owner DM loses supervisor during --as user await -> MUST NOT invoke --as bot
 const callsDmSup = [];
 try {
  await runDownloadWithFallback('s1', dmDl, {task_id: tOwnerDm.id, space_id: 'private', task: tOwnerDm}, async (_space, args) => {
   callsDmSup.push(args.at(-1));
   setSetting('supervisor', null);
   return {r: {ok: false, error: {code: 99991672, message: 'missing_scope'}}, files: []};
  });
  assert.deepEqual(callsDmSup, ['user']);
 } finally {
  setSetting('supervisor', {spaceId: 's1', kind: 'feishu', appId: 'cli_app1'});
 }
 // Owner DM ownerId or privateChatId changes during --as user await -> MUST NOT invoke --as bot
 const callsDmOwner = [];
 try {
  await runDownloadWithFallback('s1', dmDl, {task_id: tOwnerDm.id, space_id: 'private', task: tOwnerDm}, async (_space, args) => {
   callsDmOwner.push(args.at(-1));
   saveCredential('s1', 'feishu', {appId: 'cli_app1', appSecret: 'sec', enabled: true, ownerId: 'u_new_owner', privateChatId: 'oc_p2p1'});
   return {r: {ok: false, error: {code: 99991672, message: 'missing_scope'}}, files: []};
  });
  assert.deepEqual(callsDmOwner, ['user']);
  saveCredential('s1', 'feishu', {appId: 'cli_app1', appSecret: 'sec', enabled: true, ownerId: 'u_owner', privateChatId: 'oc_p2p_other_new'});
  assert.equal(canFallbackResourceDownloadToBotLive(dmDl, 'cli_app1', {task_id: tOwnerDm.id, space_id: 'private', task: tOwnerDm}, 's1'), false);
 } finally {
  saveCredential('s1', 'feishu', {appId: 'cli_app1', appSecret: 'sec', enabled: true, ownerId: 'u_owner', privateChatId: 'oc_p2p1'});
  setSetting('supervisor', null);
 }

 // G. Bot fallback succeeds (ok: true) but hands over 0 files (e.g. >50MB limit): returns bot result + explicit hint, not user scope error
 const tBig = insertTask({id: 't_fallback_oversized', space_id: 's1', status: 'running', origin: baseOrigin});
 const callsBig = [];
 const resBig = await runDownloadWithFallback('s1', dl, {task_id: tBig.id, space_id: 's1', task: tBig}, async (_space, args) => {
  callsBig.push(args.at(-1));
  if (args.at(-1) === 'user') return {r: {ok: false, error: {code: 99991672, message: 'missing_scope'}}, files: []};
  return {r: {ok: true, exitCode: 0}, files: []};
 });
 assert.deepEqual(callsBig, ['user', 'bot']);
 assert.equal(resBig.ok, true);
 assert.deepEqual(resBig.files, []);
 assert.match(String(resBig.hint || ''), /50 MB/);
});

test('team mode TOCTOU re-verifies live channel membership before bot fallback', () => {
 const teamDir = mkdtempSync(join(tmpdir(), 'herald-dl-fallback-team-'));
 try {
  writeFileSync(join(teamDir, 'master.key'), Buffer.alloc(32, 9));
  const script = `
   import assert from 'node:assert/strict';
   const {db, now, saveCredential} = await import('./core/store.ts');
   const {registerChat} = await import('./core/conversation/collab.ts');
   const {runDownloadWithFallback} = await import('./channels/feishu/tool.ts');

   db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('team1','team1','company',?)").run(now());
   saveCredential('team1', 'feishu', {appId: 'cli_t1', appSecret: 'sec', enabled: true, ownerId: 'u_owner'});
   registerChat('cli_t1', 'team1', 'oc_tgrp', {name: 'Team Group', kind: 'group', member: 1});
   db.prepare("INSERT INTO users(id,username,display_name,role,status,created,updated) VALUES('u_m1','m1','Member 1','member','active',?,?)").run(now(), now());
   db.prepare("INSERT INTO space_members(space_id,user_id,role,created) VALUES('team1','u_m1','member',?)").run(now());
   db.prepare("INSERT INTO user_identities(provider,tenant,external_id,user_id,created) VALUES('channel:feishu','cli_t1','ou_m1','u_m1',?)").run(now());
   db.prepare("INSERT INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,created,source) VALUES('tm1','team1','cli_t1','oc_tgrp','om_tm1','ou_m1','M1','user','[文件 a.zip file_v3_1]',?,'event')").run(now());

   const origin = {platform: 'feishu', configSpace: 'team1', appId: 'cli_t1', chatId: 'oc_tgrp', isPrivate: false, isOwner: false, senderId: 'ou_m1', senderType: 'user', teamUserId: 'u_m1', teamAdmission: 'members'};
   const ts = now();
   db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated) VALUES('tt1','team1','t','p','running','work',?,?,?)").run(JSON.stringify(origin), ts, ts);
   const task = db.prepare("SELECT * FROM tasks WHERE id='tt1'").get();
   const dl = ['im', '+messages-resources-download', '--message-id', 'om_tm1', '--file-key', 'file_v3_1', '--type', 'file'];

   // Revoke member account during --as user await -> TOCTOU MUST block --as bot
   const calls = [];
   const res = await runDownloadWithFallback('team1', dl, {task_id: task.id, space_id: 'team1', task}, async (_space, args) => {
    calls.push(args.at(-1));
    db.prepare("UPDATE users SET status='disabled' WHERE id='u_m1'").run();
    return {r: {ok: false, error: {code: 99991672, message: 'missing_scope'}}, files: []};
   });
   assert.deepEqual(calls, ['user']);
   assert.equal(res.ok, false);

   // Corrupted teamPolicy setting must fail-closed (never throw out of live check)
   db.prepare("UPDATE users SET status='active' WHERE id='u_m1'").run();
   const originDelegated = {...origin, delegated: true};
   db.prepare("UPDATE tasks SET origin=? WHERE id='tt1'").run(JSON.stringify(originDelegated));
   db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)").run('teamPolicy:team1', JSON.stringify({chat: 'invalid_mode'}));
   const callsCorrupt = [];
   const resCorrupt = await runDownloadWithFallback('team1', dl, {task_id: task.id, space_id: 'team1', task: {...task, origin: JSON.stringify(originDelegated)}}, async (_space, args) => {
    callsCorrupt.push(args.at(-1));
    return {r: {ok: false, error: {code: 99991672, message: 'missing_scope'}}, files: []};
   });
   assert.deepEqual(callsCorrupt, ['user']);
   assert.equal(resCorrupt.ok, false);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
   cwd: process.cwd(),
   env: {
    ...process.env,
    HERALD_DATA: teamDir,
    HERALD_KEY: join(teamDir, 'master.key'),
    HERALD_MODE: 'team',
    HERALD_PROFILE: JSON.stringify({
     mode: 'team',
     publicUrl: 'https://example.invalid',
     timezone: {id: 'Asia/Shanghai', label: 'UTC+8'},
     agent: {name: 'Agent'},
     owner: {name: 'Owner'},
    }),
    NODE_ENV: 'test',
   },
   stdio: 'pipe',
  });
 } finally {
  rmSync(teamDir, {recursive: true, force: true});
 }
});
