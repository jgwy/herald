// Boot a v0.1.8 database and check login, CLI, task permissions and broker tools.
import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {createCipheriv, createHash, randomBytes, scryptSync} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {promisify} from 'node:util';
import * as OTPAuth from 'otpauth';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

const execFileAsync = promisify(execFile);
const REPO = resolve(import.meta.dirname, '..');

function freePort() {
 return new Promise((ok, fail) => {
  const s = createServer();
  s.once('error', fail);
  s.listen(0, '127.0.0.1', () => {
   const addr = s.address();
   s.close(() => ok(addr.port));
  });
 });
}

function hashPass(password) {
 const salt = randomBytes(16).toString('hex');
 return salt + ':' + scryptSync(password, salt, 64).toString('hex');
}

function sha256(text) {
 return createHash('sha256').update(text).digest('hex');
}

function seal(keyBuf, value) {
 const iv = randomBytes(12);
 const c = createCipheriv('aes-256-gcm', keyBuf, iv);
 return Buffer.concat([iv, c.update(JSON.stringify(value)), c.final(), c.getAuthTag()]).toString('base64');
}

function availableExtensions() {
 const base = join(REPO, 'extensions');
 if (!existsSync(base)) return [];
 let configured = [];
 try {
  const raw = JSON.parse(readFileSync(join(REPO, 'config', 'profile.json'), 'utf8'));
  if (Array.isArray(raw.extensions)) configured = raw.extensions;
 } catch {}
 return configured.filter(name => existsSync(join(base, name, 'extension.json')) && existsSync(join(base, name, 'index.ts')));
}

function availableHarnesses() {
 const base = join(REPO, 'harnesses');
 if (!existsSync(base)) return [];
 return readdirSync(base, {withFileTypes: true})
  .filter(d => d.isDirectory() && existsSync(join(base, d.name, 'harness.json')) && existsSync(join(base, d.name, 'harness.ts')))
  .map(d => d.name)
  .sort();
}

function cookieHeader(res) {
 const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
 return setCookies.map(c => c.split(';')[0]).join('; ');
}

function parseMcpText(result) {
 const txt = result?.content?.find(c => c.type === 'text')?.text ?? '';
 try { return JSON.parse(txt); } catch { return txt; }
}

function seedLegacy018Db(dataDir, keyBuf, password, totpSecret) {
 mkdirSync(join(dataDir, 'control'), {recursive: true, mode: 0o700});
 mkdirSync(join(dataDir, 'spaces', 'private', 'workspace'), {recursive: true, mode: 0o700});
 mkdirSync(join(dataDir, 'spaces', 'c1', 'workspace'), {recursive: true, mode: 0o700});
 mkdirSync(join(dataDir, 'spaces', 'guest', 'workspace'), {recursive: true, mode: 0o700});
 const db = new DatabaseSync(join(dataDir, 'control', 'herald.sqlite'));
 // The dashboard includes the last 30 days, independent of the database schema version.
 const ts = new Date(Date.now() - 86400_000).toISOString();
 db.exec(`
  PRAGMA journal_mode=WAL;
  PRAGMA foreign_keys=ON;
  CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE admin(id INTEGER PRIMARY KEY CHECK(id=1), username TEXT NOT NULL, password TEXT NOT NULL,
   totp TEXT NOT NULL, last_counter INTEGER NOT NULL DEFAULT -1, recovery TEXT NOT NULL);
  CREATE TABLE sessions(token TEXT PRIMARY KEY, expires INTEGER NOT NULL);
  CREATE TABLE spaces(id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, created TEXT NOT NULL);
  CREATE TABLE credentials(space_id TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, updated TEXT NOT NULL,
   PRIMARY KEY(space_id, kind));
  CREATE TABLE tasks(id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id), title TEXT NOT NULL,
   prompt TEXT NOT NULL, status TEXT NOT NULL, mode TEXT NOT NULL, origin TEXT NOT NULL DEFAULT '{}', session_id TEXT,
   result TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL, approved TEXT,
   next_wake TEXT, container TEXT, attempts INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE documents(id TEXT PRIMARY KEY, space_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
   source TEXT NOT NULL, version INTEGER NOT NULL, updated TEXT NOT NULL);
  CREATE TABLE document_versions(id TEXT NOT NULL, version INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
   source TEXT NOT NULL, created TEXT NOT NULL, PRIMARY KEY(id, version));
  CREATE TABLE events(id INTEGER PRIMARY KEY AUTOINCREMENT, space_id TEXT, task_id TEXT, kind TEXT NOT NULL,
   message TEXT NOT NULL, created TEXT NOT NULL);
  CREATE TABLE receipts(id TEXT PRIMARY KEY, space_id TEXT NOT NULL, created TEXT NOT NULL);
  CREATE TABLE usage(id TEXT PRIMARY KEY, task_id TEXT, space_id TEXT, provider TEXT NOT NULL, month TEXT NOT NULL,
   reserved REAL NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
   output_tokens INTEGER NOT NULL DEFAULT 0, cached_tokens INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, created TEXT NOT NULL);
  CREATE TABLE worker_tokens(token TEXT PRIMARY KEY, task_id TEXT NOT NULL, space_id TEXT NOT NULL, expires INTEGER NOT NULL);
  CREATE TABLE questions(id TEXT PRIMARY KEY, task_id TEXT NOT NULL, body TEXT NOT NULL, answer TEXT, created TEXT NOT NULL);
  CREATE TABLE checkpoints(id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, executor TEXT NOT NULL,
   kind TEXT NOT NULL, text TEXT NOT NULL, created TEXT NOT NULL);
  CREATE TABLE operations(id TEXT PRIMARY KEY, task_id TEXT NOT NULL, tool TEXT NOT NULL, status TEXT NOT NULL,
   result TEXT, created TEXT NOT NULL);
  CREATE TABLE outbox(id TEXT PRIMARY KEY, task_id TEXT, origin TEXT NOT NULL, body TEXT NOT NULL,
   status TEXT NOT NULL DEFAULT 'pending', error TEXT NOT NULL DEFAULT '', created TEXT NOT NULL);
  CREATE TABLE chats(app_id TEXT NOT NULL, chat_id TEXT NOT NULL, space_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
   kind TEXT NOT NULL DEFAULT 'group', member INTEGER NOT NULL DEFAULT 0, cursor TEXT, polled TEXT, poll_error TEXT NOT NULL DEFAULT '',
   last_message TEXT, PRIMARY KEY(app_id, chat_id));
  CREATE TABLE chat_messages(id TEXT PRIMARY KEY, space_id TEXT NOT NULL, app_id TEXT NOT NULL, chat_id TEXT NOT NULL,
   message_id TEXT NOT NULL, sender_id TEXT NOT NULL DEFAULT '', sender_name TEXT NOT NULL DEFAULT '',
   sender_type TEXT NOT NULL DEFAULT 'user', text TEXT NOT NULL, mentions TEXT NOT NULL DEFAULT '[]', reply_to TEXT, thread_id TEXT,
   created TEXT NOT NULL, source TEXT NOT NULL, addressed INTEGER NOT NULL DEFAULT 0, for_owner INTEGER NOT NULL DEFAULT 0, task_id TEXT);
  CREATE TABLE agents(app_id TEXT NOT NULL, open_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
   seen TEXT NOT NULL, messages INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(app_id, open_id));
 `);
 db.prepare('INSERT INTO admin(id,username,password,totp,last_counter,recovery) VALUES(1,?,?,?,?,?)')
  .run('owner', hashPass(password), seal(keyBuf, totpSecret), -1, JSON.stringify([sha256('REC-1234')]));
 db.prepare('INSERT INTO spaces(id,name,kind,created) VALUES(?,?,?,?)').run('private', 'Private', 'private', ts);
 db.prepare('INSERT INTO spaces(id,name,kind,created) VALUES(?,?,?,?)').run('c1', 'Main Space', 'company', ts);
 db.prepare('INSERT INTO spaces(id,name,kind,created) VALUES(?,?,?,?)').run('guest', 'Guest', 'guest', ts);
 db.prepare('INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,result,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?)')
  .run('legacy0001', 'private', 'Legacy Dashboard Task', 'check status', 'complete', 'work',
   JSON.stringify({platform: 'dashboard'}), 'done before upgrade', ts, ts);
 db.prepare('INSERT INTO documents(id,space_id,title,body,source,version,updated) VALUES(?,?,?,?,?,?,?)')
  .run('doc_legacy_1', 'c1', 'Legacy Note', 'Hello from v0.1.8', 'note', 1, ts);
 db.prepare('INSERT INTO document_versions(id,version,title,body,source,created) VALUES(?,?,?,?,?,?)')
  .run('doc_legacy_1', 1, 'Legacy Note', 'Hello from v0.1.8', 'note', ts);
 db.prepare('INSERT INTO credentials(space_id,kind,value,updated) VALUES(?,?,?,?)')
  .run('private', 'secret:legacy-svc', seal(keyBuf, {value: 'legacy_val_123'}), ts);
 db.prepare('INSERT INTO events(space_id,task_id,kind,message,created) VALUES(?,?,?,?,?)')
  .run('private', 'legacy0001', 'complete', 'Legacy event preserved', ts);
 db.close();
}

test('Cold-start real core/main.ts on legacy 0.1.8 SQLite, login, /api/state, harnesses, CLI E2E, and clean SIGTERM', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-parity-srv-'));
 const keyBuf = randomBytes(32);
 const keyFile = join(dir, 'master.key');
 writeFileSync(keyFile, keyBuf, {mode: 0o600});
 const dataDir = join(dir, 'data');
 const password = 'Strong-Legacy-Pass-2026!';
 const totpSecret = new OTPAuth.Secret({size: 20}).base32;
 seedLegacy018Db(dataDir, keyBuf, password, totpSecret);

 const dashPort = await freePort();
 const brokerPort = await freePort();
 const enabledExts = availableExtensions();
 const profileFile = join(dir, 'profile.json');
 writeFileSync(profileFile, JSON.stringify({
  agent: {name: 'Herald'},
  owner: {name: 'Owner', full: 'Owner'},
  timezone: {id: 'UTC', label: 'UTC', place: 'UTC'},
  defaultLocale: 'zh-CN', language: 'zh-CN',
  publicUrl: `http://127.0.0.1:${dashPort}`,
  extensions: enabledExts,
  scenes: [{id: 'c1', name: 'Main Space', main: true}],
  github: {account: 'owner-acct', orgs: []},
  gitlab: {host: ''},
 }));

 const env = {
  ...process.env,
  HERALD_DATA: dataDir,
  HERALD_KEY: keyFile,
  HERALD_CONFIG: profileFile,
  HERALD_BROKER_HOST: '127.0.0.1',
  HERALD_BROKER_PORT: String(brokerPort),
  HERALD_PORT: String(dashPort),
 };
 const proc = spawn(process.execPath, ['core/main.ts'], {cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc']});
 let stderr = '', stdout = '', base = `http://127.0.0.1:${dashPort}`;
 proc.stdout.on('data', d => { stdout += d; });
 proc.stderr.on('data', d => { stderr += d; });
 proc.on('message', m => { if (m?.dashboardURL) base = m.dashboardURL; });
 t.after(() => {
  if (proc.exitCode === null) proc.kill('SIGKILL');
  rmSync(dir, {recursive: true, force: true});
 });

 let up = false;
 for (let i = 0; i < 80 && !up && proc.exitCode === null; i++) {
  await new Promise(r => setTimeout(r, 250));
  if (!base) continue;
  try {
   const r = await fetch(base + '/health');
   if (r.status === 200) up = true;
  } catch {}
 }
 assert.ok(up, `core/main.ts failed to start:\nstdout=${stdout.slice(-1000)}\nstderr=${stderr.slice(-1000)}`);
 const health = await (await fetch(base + '/health')).json();
 assert.equal(health.ok, true);
 assert.equal(health.checks?.broker, 'ok');
 assert.equal(health.checks?.database, 'ok');
 assert.equal(health.components?.failedPlugins, 0);

 // Legacy 0.1.8 admin login + automatic migration to users(owner)
 const authStatus = await (await fetch(base + '/api/auth/status')).json();
 assert.equal(authStatus.initialized, true);
 const totp = new OTPAuth.TOTP({issuer: 'Herald', label: 'owner', algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(totpSecret)});
 const loginRes = await fetch(base + '/api/auth/login', {
  method: 'POST',
  headers: {'content-type': 'application/json', origin: base},
  body: JSON.stringify({username: 'owner', password, code: totp.generate()}),
 });
 assert.equal(loginRes.status, 200, `legacy admin login failed: ${await loginRes.clone().text()}`);
 const cookie = cookieHeader(loginRes);
 assert.ok(cookie.includes('herald='), 'session cookie missing');

 // /api/state contains all loaded harnesses, legacy task, legacy doc, and enabled extensions
 const stateRes = await fetch(base + '/api/state', {headers: {cookie}});
 assert.equal(stateRes.status, 200);
 const state = await stateRes.json();
 assert.ok(state.tasks.some(x => x.id === 'legacy0001'), 'legacy 0.1.8 dashboard task missing from /api/state');
 assert.ok(state.documents.some(x => x.id === 'doc_legacy_1'), 'legacy 0.1.8 doc missing from /api/state');
 const loadedHarnesses = new Set((state.harnesses || []).map(h => h.id));
 const expectedHarnesses = availableHarnesses();
 assert.ok(expectedHarnesses.length > 0, 'expected at least one harness in harnesses/');
 for (const hid of expectedHarnesses) {
  assert.ok(loadedHarnesses.has(hid), `harness ${hid} not loaded`);
 }
 const loadErrors = (state.events || []).filter(e => e.kind === 'error' && /扩展|执行器|通道|加载失败/.test(e.message));
 assert.deepEqual(loadErrors, [], `unexpected startup load errors: ${JSON.stringify(loadErrors)}`);

 // Verify owner migrated in users table
 const checkDb = new DatabaseSync(join(dataDir, 'control', 'herald.sqlite'), {readOnly: true});
 const ownerRow = checkDb.prepare("SELECT id,role,username FROM users WHERE id='owner'").get();
 checkDb.close();
 assert.equal(ownerRow?.role, 'owner');
 assert.equal(ownerRow?.username, 'owner');

 // CLI login pollSecret check (start returns 409 when feishu_login isn't configured; check directly via poll endpoint too)
 const startLogin = await fetch(base + '/api/cli/login/start', {method: 'POST'});
 assert.equal(startLogin.status, 409);

 // Real CLI E2E: issue owner and friend CLI keys via DB (same format as channels/cli/accounts.ts)
 const ownerKey = 'tic_owner_' + randomBytes(16).toString('hex');
 const friendKey = 'tic_friend_' + randomBytes(16).toString('hex');
 const rwDb = new DatabaseSync(join(dataDir, 'control', 'herald.sqlite'));
 const ts = new Date().toISOString();
 rwDb.prepare("INSERT OR REPLACE INTO cli_users(id,name,role,status,daily,created) VALUES('owner','Owner','owner','active',1000,?)").run(ts);
 rwDb.prepare("INSERT OR REPLACE INTO cli_users(id,name,role,status,daily,created) VALUES('f1','Friend','friend','active',50,?)").run(ts);
 rwDb.prepare('INSERT INTO cli_keys(hash,user_id,label,prefix,created) VALUES(?,?,?,?,?)').run(sha256(ownerKey), 'owner', 'test', ownerKey.slice(0, 12), ts);
 rwDb.prepare('INSERT INTO cli_keys(hash,user_id,label,prefix,created) VALUES(?,?,?,?,?)').run(sha256(friendKey), 'f1', 'test', friendKey.slice(0, 12), ts);
 rwDb.close();

 // Download the served CLI just like install.sh does (so RELEASE_SERVER points to this test server)
 const cliPath = join(dir, 'herald-cli.mjs');
 const cliRes = await fetch(base + '/cli/herald');
 assert.equal(cliRes.status, 200);
 writeFileSync(cliPath, await cliRes.text(), {mode: 0o755});
 const xdgFriend = join(dir, 'xdg-friend');
 const xdgOwner = join(dir, 'xdg-owner');
 const runCli = (xdg, args, extraEnv = {}) => execFileAsync(process.execPath, [cliPath, ...args], {
  env: {...process.env, XDG_CONFIG_HOME: xdg, HERALD_LANG:'en', HERALD_SERVER: base, ...extraEnv},
  timeout: 15000,
 });

 // help / help ask (before login)
 const helpOut = (await runCli(xdgFriend, ['help'])).stdout;
 assert.ok(/ask/i.test(helpOut), `unexpected help output: ${helpOut.slice(0, 300)}`);
 assert.ok((await runCli(xdgFriend, ['help', 'ask'])).stdout.includes('--no-wait'));

 // Check the authenticated CLI account.
 await runCli(xdgFriend, ['login', '--key', friendKey, '--server', base]);
 const who = await runCli(xdgFriend, ['whoami']);
 assert.ok(who.stdout.includes('Friend') || who.stdout.includes('friend'), `unexpected whoami: ${who.stdout}`);

 // put (-j concurrent) / files (--json) / get (--sha256)
 const srcDir = join(dir, 'upload-src');
 mkdirSync(srcDir, {recursive: true});
 writeFileSync(join(srcDir, 'a.txt'), 'alpha');
 writeFileSync(join(srcDir, 'c.txt'), 'gamma');
 const putBoth = await runCli(xdgFriend, ['put', join(srcDir, 'a.txt'), join(srcDir, 'c.txt'), '-d', 'inbox/batch', '-j', '2']);
 const putCombined = putBoth.stdout + putBoth.stderr;
 assert.ok(putCombined.includes('a.txt') && putCombined.includes('c.txt'));
 const expectedSha = sha256('gamma');
 assert.ok(putCombined.includes(expectedSha.slice(0, 12)), 'put missing sha256');

 // files & files --json & get (--sha256)
 const filesOut = await runCli(xdgFriend, ['files', 'inbox/batch']);
 assert.ok(filesOut.stdout.includes('a.txt') && filesOut.stdout.includes('c.txt'));
 const filesJson = JSON.parse((await runCli(xdgFriend, ['files', 'inbox/batch', '--json'])).stdout);
 assert.ok(Array.isArray(filesJson) && filesJson.some(x => x.name === 'c.txt'));
 const dlDir = join(dir, 'dl');
 mkdirSync(dlDir, {recursive: true});
 const getOut = await runCli(xdgFriend, ['get', 'inbox/batch/c.txt', '-o', join(dlDir, 'c.txt'), '--sha256']);
 assert.equal(readFileSync(join(dlDir, 'c.txt'), 'utf8'), 'gamma');
 assert.ok(getOut.stdout.includes(expectedSha.slice(0, 12)), 'get --sha256 missing hash');

 // ask --no-wait & status & status --json
 const askOut = await runCli(xdgFriend, ['ask', '--no-wait', 'quick parity ping']);
 assert.match(askOut.stdout, /Submitted:\s*[0-9a-f]+/);
 const statusOut = await runCli(xdgFriend, ['status']);
 assert.ok(statusOut.stdout.includes('quick parity ping') || statusOut.stdout.includes('queued'));
 const statusJson = JSON.parse((await runCli(xdgFriend, ['status', '--json'])).stdout);
 assert.ok(Array.isArray(statusJson) && statusJson.some(x => String(x.title).includes('quick parity ping')));

 // CLI admin/secrets RBAC: friend 403, owner 200
 assert.equal((await fetch(base + '/api/cli/secrets', {headers: {authorization: `Bearer ${friendKey}`}})).status, 403);
 assert.equal((await fetch(base + '/api/cli/admin/users', {headers: {authorization: `Bearer ${friendKey}`}})).status, 403);
 assert.equal((await fetch(base + '/api/cli/secrets', {headers: {authorization: `Bearer ${ownerKey}`}})).status, 200);
 assert.equal((await fetch(base + '/api/cli/admin/users', {headers: {authorization: `Bearer ${ownerKey}`}})).status, 200);
 // Owner CLI client login & version
 await runCli(xdgOwner, ['login', '--key', ownerKey, '--server', base]);
 const currentVersion = JSON.parse(readFileSync(join(REPO,'package.json'),'utf8')).version;
 assert.equal((await runCli(xdgOwner, ['version'])).stdout.split(' ')[0], currentVersion);

 // Graceful SIGTERM shutdown within 5s with exit code 0
 const exitPromise = new Promise(res => proc.once('exit', (code, sig) => res({code, sig})));
 proc.kill('SIGTERM');
 const exited = await Promise.race([
  exitPromise,
  new Promise((_, rej) => setTimeout(() => rej(new Error('SIGTERM shutdown exceeded 5s')), 5000)),
 ]);
 assert.equal(exited.code, 0, `expected exit code 0 on SIGTERM, got ${JSON.stringify(exited)}`);
});

test('Real core/mcp/server.mjs <-> real Broker tool matrix across 5 identities + prompts & approval loop', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'herald-parity-mcp-'));
 const keyBuf = randomBytes(32);
 const keyFile = join(dir, 'master.key');
 writeFileSync(keyFile, keyBuf, {mode: 0o600});
 const dataDir = join(dir, 'data');
 const brokerPort = await freePort();
 const enabledExts = availableExtensions();
 const profileFile = join(dir, 'profile.json');
 writeFileSync(profileFile, JSON.stringify({
  agent: {name: 'Herald'},
  owner: {name: 'Owner', full: 'Owner'},
  timezone: {id: 'UTC', label: 'UTC', place: 'UTC'},
  defaultLocale: 'zh-CN', language: 'zh-CN',
  publicUrl: 'http://127.0.0.1:18760',
  extensions: enabledExts,
  scenes: [{id: 'c1', name: 'Main Space', main: true}, {id: 'c2', name: 'Other Space'}],
  github: {account: 'owner-acct', orgs: []},
  gitlab: {host: ''},
 }));

 process.env.HERALD_DATA = dataDir;
 process.env.HERALD_KEY = keyFile;
 process.env.HERALD_CONFIG = profileFile;
 process.env.HERALD_BROKER_HOST = '127.0.0.1';
 process.env.HERALD_BROKER_PORT = String(brokerPort);
 process.env.HERALD_PROFILE = readFileSync(profileFile, 'utf8');

 const {db, hash, now, saveCredential, setSetting} = await import('../core/store.ts');
 const {loadChannels} = await import('../core/channel.ts');
 const {loadExtensions} = await import('../core/extensions.ts');
 const {toolManifest} = await import('../core/extension-hooks.ts');
 const {registerHostAction} = await import('../core/host-actions.ts');
 const service = {description:'Service status',params:{probe:{type:'boolean'}},run:async (_w,b)=>({ok:b.probe===true})};
 registerHostAction('service_status',service);
 assert.throws(()=>registerHostAction('task',service),/Duplicate/);
 assert.throws(()=>registerHostAction('service_status',{...service}),/Duplicate/);
 const {loadHarnesses} = await import('../core/harness.ts');
 const {startRuntime, stopBroker} = await import('../core/broker/runtime.ts');
 const {saveDocument} = await import('../core/api/documents.ts');
 const {answerQuestion} = await import('../core/broker/inbox.ts');
 const {approveRequest} = await import('../core/conversation/owner-commands.ts');
 const {systemFor, turnNote, messageNotes} = await import('../prompts/index.mjs');
 const {buildPrompt} = await import('../core/conversation/conversation.ts');

 await loadChannels();
 await loadExtensions();
 await loadHarnesses();
 await startRuntime(saveDocument);
 t.after(async () => {
  await stopBroker();
  try { db.close(); } catch {}
  rmSync(dir, {recursive: true, force: true});
 });

 const ts = now();
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('c1','Main Space','company',?)").run(ts);
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('c2','Other Space','company',?)").run(ts);
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('guest','Guest','guest',?)").run(ts);
 saveCredential('c1', 'feishu', {enabled: true, appId: 'app_c1', appSecret: 'sec_c1', ownerId: 'ou_owner', privateChatId: 'oc_dm'});
 setSetting('supervisor', {spaceId: 'c1', kind: 'feishu', appId: 'app_c1'});
 db.prepare("INSERT OR IGNORE INTO cli_users(id,name,role,status,daily,created) VALUES('f1','Friend','friend','active',50,?)").run(ts);
 db.prepare("INSERT OR IGNORE INTO chats(app_id,chat_id,space_id,name,kind,member,polled) VALUES('app_c1','oc_c1','c1','Team Room','group',1,?)").run(ts);
 db.prepare("INSERT OR IGNORE INTO chat_messages(id,space_id,app_id,chat_id,message_id,sender_id,sender_name,sender_type,text,created,source,addressed) VALUES('m1','c1','app_c1','oc_c1','om_1','ou_mem','Member','user','hello team',?,'poll',1)").run(ts);
 const {recordEpisode}=await import('../core/knowledge/memory.ts');
 db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,result,status,mode,origin,created,updated)
  VALUES('episode-1','c1','Parity Recall','parity recall topic','parity recall answer','complete','work',?,?,?)`)
  .run(JSON.stringify({platform:'feishu',appId:'app_c1',chatId:'oc_c1',senderName:'Member',senderId:'ou_mem'}),ts,ts);
 recordEpisode('episode-1');

 const makeTask = (id, space, mode, approved, origin, taint = '[]') => {
  const token = randomBytes(24).toString('base64url');
  db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,attempts,origin,taint,approved,session_key,created,updated)
   VALUES(?,?,?,?, 'running', ?, 1, ?, ?, ?, ?, ?, ?)`)
   .run(id, space, `Task ${id}`, `Prompt ${id}`, mode, JSON.stringify(origin), taint, approved ? ts : null, `sk_${id}`, ts, ts);
  db.prepare('INSERT INTO worker_tokens(token,task_id,space_id,expires) VALUES(?,?,?,?)')
   .run(hash(token), id, space, Date.now() + 3600e3);
  return token;
 };

 const tokOwnerDm = makeTask('t_odm', 'private', 'work', true, {platform: 'feishu', appId: 'app_c1', configSpace: 'c1', chatId: 'oc_dm', isOwner: true, isPrivate: true, ownerDM: true, senderId: 'ou_owner'});
 const tokOwnerGrp = makeTask('t_ogrp', 'c1', 'work', true, {platform: 'feishu', appId: 'app_c1', configSpace: 'c1', chatId: 'oc_c1', isOwner: true, isPrivate: false, senderId: 'ou_owner'});
 const tokApproved = makeTask('t_appr', 'c1', 'work', true, {platform: 'feishu', appId: 'app_c1', configSpace: 'c1', chatId: 'oc_c1', isOwner: false, ownerApproved: true, isPrivate: false, senderId: 'ou_mem', senderName: 'Member'});
 const tokDelegated = makeTask('t_del', 'c1', 'work', true, {platform: 'feishu', appId: 'app_c1', configSpace: 'c1', chatId: 'oc_c1', isOwner: false, delegated: true, isPrivate: false, senderId: 'ou_mem', senderName: 'Member'});
 const tokMemberQa = makeTask('t_mqa', 'c1', 'qa', false, {platform: 'feishu', appId: 'app_c1', configSpace: 'c1', chatId: 'oc_c1', isOwner: false, isPrivate: false, senderId: 'ou_mem', senderName: 'Member'});
 const tokGuest = makeTask('t_gst', 'guest', 'work', false, {cli: true, cliUser: 'f1', senderId: 'f1', senderName: 'Friend'});

 const brokerUrl = `http://127.0.0.1:${brokerPort}`;
 const clients = [];
 async function connectMcp(token) {
  const transport = new StdioClientTransport({
   command: process.execPath,
   args: [join(REPO, 'core', 'mcp', 'server.mjs')],
   env: {
    ...process.env,
    HERALD_MCP_CONFIG: JSON.stringify({broker: brokerUrl, token, webSearch: false, exclude: []}),
   },
  });
  const client = new Client({name: 'parity-test', version: '0.2.0'});
  await client.connect(transport);
  clients.push(client);
  return client;
 }
 t.after(async () => {
  await Promise.allSettled(clients.map(c => c.close()));
 });

 const [mcpOwnerDm, mcpOwnerGrp, mcpApproved, mcpDelegated, mcpMemberQa, mcpGuest] = await Promise.all([
  connectMcp(tokOwnerDm),
  connectMcp(tokOwnerGrp),
  connectMcp(tokApproved),
  connectMcp(tokDelegated),
  connectMcp(tokMemberQa),
  connectMcp(tokGuest),
 ]);

 // tools/list parity
 const coreExpected = [
  'bash', 'view_image', 'company_context', 'read_guide', 'knowledge', 'recall', 'task_history', 'list_skills',
  'lark', 'send_message', 'unsend', 'transfer', 'inbox', 'schedule_wake', 'remember', 'request_work',
  'gitlab', 'herald_ops', 'github', 'git_remote', 'owner_config', 'usage', 'read_skill',
 ];
 const listDm = (await mcpOwnerDm.listTools()).tools.map(x => x.name);
 const listMem = (await mcpDelegated.listTools()).tools.map(x => x.name);
 const listGuest = (await mcpGuest.listTools()).tools.map(x => x.name);
 for (const name of coreExpected) {
  assert.ok(listDm.includes(name), `owner DM missing core tool ${name}`);
  assert.ok(listMem.includes(name), `member missing core tool ${name}`);
 }
 assert.deepEqual(
  listDm.filter(n => coreExpected.includes(n)),
  listMem.filter(n => coreExpected.includes(n)),
  'core tool ordering must stay identical across owner and member (prompt cache stability)',
 );
 for (const forbidden of ['owner_config', 'herald_ops', 'lark', 'gitlab', 'github']) {
  assert.ok(!listGuest.includes(forbidden), `guest must not see ${forbidden}`);
 }
 // Extension tools check (all enabled extensions with mcp !== false appear)
 const ownerDmTask = db.prepare('SELECT * FROM tasks WHERE id=?').get('t_odm');
 const extToolNames = (toolManifest(ownerDmTask).tools || []).filter(tl => tl.mcp !== false).map(tl => tl.name);
 for (const tn of extToolNames) {
  assert.ok(listDm.includes(tn), `owner DM missing extension tool ${tn}`);
 }

 // read_guide
 const guideIdx = parseMcpText(await mcpOwnerDm.callTool({name: 'read_guide', arguments: {}}));
 assert.ok(JSON.stringify(guideIdx).includes('tools'));
 const guideTools = parseMcpText(await mcpOwnerDm.callTool({name: 'read_guide', arguments: {id: 'tools'}}));
 assert.ok(JSON.stringify(guideTools).length > 50);
 const guideApprExt = await mcpApproved.callTool({name: 'read_guide', arguments: {id: 'extensions'}});
 assert.ok(!guideApprExt.isError || JSON.stringify(guideApprExt).includes('找不到'), 'ownerApproved guide call should not be 403');

 // remember + knowledge CRUD
 const createdDoc = parseMcpText(await mcpOwnerDm.callTool({name: 'remember', arguments: {scope: 'c1', path: 'projects/parity.md', title: 'Parity Page', summary: 'workspace check', body: 'initial body'}}));
 assert.ok(createdDoc?.id, `remember failed: ${JSON.stringify(createdDoc)}`);
 const searchedDoc = parseMcpText(await mcpOwnerGrp.callTool({name: 'knowledge', arguments: {query: 'Parity Page'}}));
 assert.ok(JSON.stringify(searchedDoc).includes('Parity Page'));
 const readDoc = parseMcpText(await mcpOwnerGrp.callTool({name: 'knowledge', arguments: {id: createdDoc.id}}));
 assert.ok(JSON.stringify(readDoc).includes('initial body'));
 const updatedDoc = parseMcpText(await mcpOwnerDm.callTool({name: 'remember', arguments: {id: createdDoc.id, append: '\nappended line'}}));
 assert.ok(updatedDoc?.ok !== false);
 const deletedDoc = parseMcpText(await mcpOwnerDm.callTool({name: 'remember', arguments: {id: createdDoc.id, delete: true}}));
 assert.ok(deletedDoc?.ok !== false);

 // company_context, recall, task_history, list_skills, usage, inbox
 assert.ok(JSON.stringify(parseMcpText(await mcpOwnerDm.callTool({name: 'company_context', arguments: {section: 'spaces'}}))).includes('c1'));
 assert.ok(JSON.stringify(parseMcpText(await mcpOwnerDm.callTool({name: 'company_context', arguments: {section: 'tasks', spaceId: 'guest'}}))).length > 0);
 assert.equal((await mcpGuest.callTool({name: 'company_context', arguments: {section: 'spaces'}})).isError, true);
 assert.ok(JSON.stringify(parseMcpText(await mcpOwnerGrp.callTool({name: 'recall', arguments: {query: 'parity recall topic'}}))).includes('parity recall'));
 assert.ok(!(await mcpOwnerDm.callTool({name: 'task_history', arguments: {}})).isError);
 const skillsRes = await mcpOwnerDm.callTool({name: 'list_skills', arguments: {}});
 assert.ok(!skillsRes.isError);
 const skillsList = parseMcpText(skillsRes);
 assert.ok(Array.isArray(skillsList?.skills ?? skillsList));
 assert.ok(!(await mcpOwnerDm.callTool({name: 'usage', arguments: {days: 7}})).isError);
 assert.ok(JSON.stringify(parseMcpText(await mcpOwnerGrp.callTool({name: 'inbox', arguments: {chatId: 'oc_c1'}}))).includes('hello team'));

 // send_message + taint disclosure check
 assert.ok(!(await mcpOwnerGrp.callTool({name: 'send_message', arguments: {text: '[话题] parity update'}})).isError);
 assert.ok(!(await mcpOwnerGrp.callTool({name: 'send_message', arguments: {text: 'owner decision needed', to: 'owner', question: true}})).isError);
 const tokTainted = makeTask('t_tnt', 'c1', 'work', true, {platform: 'feishu', appId: 'app_c1', configSpace: 'c1', chatId: 'oc_c1', isOwner: false, delegated: true, isPrivate: false, senderId: 'ou_mem'}, JSON.stringify(['c2']));
 const mcpTainted = await connectMcp(tokTainted);
 assert.equal((await mcpTainted.callTool({name: 'send_message', arguments: {text: 'leak check'}})).isError, true, 'tainted non-owner task must be blocked from group');
 assert.ok(!(await mcpTainted.callTool({name: 'send_message', arguments: {text: 'private note', to: 'owner'}})).isError);
 const tokTaintedAppr = makeTask('t_tnta', 'c1', 'work', true, {platform: 'feishu', appId: 'app_c1', configSpace: 'c1', chatId: 'oc_c1', isOwner: false, ownerApproved: true, isPrivate: false, senderId: 'ou_mem'}, JSON.stringify(['c2']));
 const mcpTaintedAppr = await connectMcp(tokTaintedAppr);
 assert.ok(!(await mcpTaintedAppr.callTool({name: 'send_message', arguments: {text: 'owner approved send'}})).isError);

 // unsend: owner & ownerApproved pass auth gate (404 not found instead of 403), unapproved member gets 403
 const unsendOwner = await mcpOwnerGrp.callTool({name: 'unsend', arguments: {ref: 'nonexistent'}});
 assert.ok(!JSON.stringify(unsendOwner).includes('只有'), 'owner unsend must pass auth');
 const unsendAppr = await mcpApproved.callTool({name: 'unsend', arguments: {ref: 'nonexistent'}});
 assert.ok(!JSON.stringify(unsendAppr).includes('只有'), 'ownerApproved unsend must pass auth');
 const unsendMem = await mcpDelegated.callTool({name: 'unsend', arguments: {ref: 'nonexistent'}});
 assert.equal(unsendMem.isError, true);
 assert.ok(JSON.stringify(unsendMem).includes('只有'));

 // schedule_wake (one-shot + recurrence)
 const futureIso = new Date(Date.now() + 3600e3).toISOString();
 assert.ok(!(await mcpOwnerGrp.callTool({name: 'schedule_wake', arguments: {at: futureIso, reason: 'one-shot follow up'}})).isError);
 assert.ok(!(await mcpOwnerGrp.callTool({name: 'schedule_wake', arguments: {at: futureIso, reason: 'daily check', recurrence: {kind: 'daily', times: ['09:00']}}})).isError);

 // request_work (member Q&A creates awaiting_approval task)
 const reqWork = parseMcpText(await mcpMemberQa.callTool({name: 'request_work', arguments: {title: 'Parity Work Request', prompt: 'please do this'}}));
 const waitingRow = db.prepare("SELECT id,status,origin FROM tasks WHERE title='Parity Work Request'").get();
 assert.equal(waitingRow?.status, 'awaiting_approval', `request_work failed: ${JSON.stringify(reqWork)}`);

 // approveRequest sets ownerApproved=true and queues the task
 approveRequest(waitingRow.id, 'owner');
 const afterApprove = db.prepare('SELECT status,origin FROM tasks WHERE id=?').get(waitingRow.id);
 assert.equal(afterApprove.status, 'queued');
 assert.equal(JSON.parse(afterApprove.origin).ownerApproved, true);
 assert.equal(JSON.parse(afterApprove.origin).approvedBy, 'owner');

 // Question replies only record who answered, regardless of the words used.
 db.prepare("INSERT INTO questions(id,task_id,body,created) VALUES('q_par_1','t_mqa','confirm?',?)").run(ts);
 answerQuestion('q_par_1', 'approved');
 const qOrigin = JSON.parse(db.prepare('SELECT origin FROM tasks WHERE id=?').get('t_mqa').origin);
 assert.equal(qOrigin.ownerApproved, undefined);
 assert.equal(qOrigin.answeredByOwner, true);

 // herald_ops on owner DM & group; users SQL blocked
 for (const client of [mcpOwnerDm, mcpOwnerGrp]) {
  for (const args of [{action: 'health'}, {action: 'tasks'}, {action: 'events'}, {action: 'sql', query: 'SELECT COUNT(*) AS c FROM tasks'}]) {
   const r = await client.callTool({name: 'herald_ops', arguments: args});
   assert.ok(!r.isError, `herald_ops ${args.action} failed: ${JSON.stringify(r)}`);
  }
  const blockedSql = await client.callTool({name: 'herald_ops', arguments: {action: 'sql', query: 'SELECT * FROM users'}});
  assert.equal(blockedSql.isError, true, 'herald_ops sql must block users table');
 }

 // owner_config full action matrix
 const oc = (client, args) => client.callTool({name: 'owner_config', arguments: args});
 const rAdd = parseMcpText(await oc(mcpOwnerGrp, {action: 'rule_add', text: 'Parity rule', scope: 'chat'}));
 const ruleId = rAdd?.rule?.id || rAdd?.id;
 assert.ok(ruleId, `rule_add failed: ${JSON.stringify(rAdd)}`);
 assert.ok(JSON.stringify(parseMcpText(await oc(mcpOwnerGrp, {action: 'list'}))).includes('Parity rule'));
 assert.ok(!(await oc(mcpOwnerGrp, {action: 'rule_remove', id: ruleId})).isError);
 assert.equal((await oc(mcpOwnerGrp, {action: 'member_work', on: true, scope: 'chat'})).isError, true);
 assert.ok(!(await oc(mcpOwnerGrp, {action: 'settings', key: 'collab.workEffort', value: 'medium'})).isError);
 // Primary workspace member can change numeric settings, cannot change ownerAliases or executor.main
 assert.ok(!(await oc(mcpDelegated, {action: 'settings', key: 'collab.workEffort', value: 'high'})).isError);
 assert.equal((await oc(mcpDelegated, {action: 'settings', key: 'ownerAliases', value: []})).isError, true);
 assert.equal((await oc(mcpDelegated, {action: 'settings', key: 'executor.main', value: 'codex'})).isError, true);
 // grant CRUD
 const gAdd = parseMcpText(await oc(mcpOwnerGrp, {action: 'grant', op: 'add', name: 'parity-grant', what: ['write:gitlab'], who: ['owner'], where: ['c1']}));
 assert.ok(gAdd?.id || gAdd?.ok, `grant add failed: ${JSON.stringify(gAdd)}`);
 assert.ok(!(await oc(mcpOwnerGrp, {action: 'grant', op: 'list'})).isError);
 assert.ok(!(await oc(mcpOwnerGrp, {action: 'grant', op: 'uses'})).isError);
 if (gAdd?.id) assert.ok(!(await oc(mcpOwnerGrp, {action: 'grant', op: 'remove', id: gAdd.id})).isError);
 // friend CRUD
 const fIssue = parseMcpText(await oc(mcpOwnerGrp, {action: 'friend', op: 'issue', name: 'New Friend', role: 'visitor', daily: 10}));
 assert.ok(fIssue?.ok !== false);
 const fList = parseMcpText(await oc(mcpOwnerGrp, {action: 'friend', op: 'list'}));
 assert.ok(JSON.stringify(fList).includes('New Friend'));
 assert.ok(!(await oc(mcpOwnerGrp, {action: 'friend', op: 'role', id: 'f1', role: 'visitor'})).isError);
 assert.ok(!(await oc(mcpOwnerGrp, {action: 'friend', op: 'daily', id: 'f1', daily: 25})).isError);
 assert.ok(!(await oc(mcpOwnerGrp, {action: 'friend', op: 'rename', id: 'f1', name: 'Friend Renamed'})).isError);
 assert.ok(!(await oc(mcpOwnerGrp, {action: 'friend', op: 'revoke', id: 'f1'})).isError);
 // executor list / route / unroute
 assert.ok(!(await oc(mcpOwnerGrp, {action: 'executor'})).isError);
 assert.ok(!(await oc(mcpOwnerGrp, {action: 'executor', use: 'codex', route: {name: 'parity-route', words: ['parity-kw']}})).isError);
 assert.ok(!(await oc(mcpOwnerGrp, {action: 'executor', unroute: 'parity-route'})).isError);
 // secret CRUD + ownerApproved save new OK, remove 403
 assert.ok(!(await oc(mcpOwnerGrp, {action: 'secret', op: 'define', name: 'par-sec', title: 'Parity', fields: [{key: 'token', label: 'Token'}]})).isError);
 assert.ok(!(await oc(mcpOwnerGrp, {action: 'secret', op: 'list'})).isError);
 assert.ok(!(await oc(mcpApproved, {action: 'secret', op: 'save', name: 'par-sec', field: 'token', value: 'new_val_123'})).isError);
 const addAccount = {action: 'secret', op: 'define', name: 'par-sec', fields: [{key: 'account', label: 'Account'}]};
 assert.ok(!(await oc(mcpApproved, addAccount)).isError);
 assert.equal((await oc(mcpApproved, {...addAccount, drop: ['token']})).isError, true);
 const {secret} = await import('../core/broker/secrets.ts');
 assert.equal(secret('par-sec', 'token'), 'new_val_123');
 assert.equal((await oc(mcpApproved, {action: 'secret', op: 'remove', name: 'par-sec'})).isError, true);
 assert.ok(!(await oc(mcpOwnerGrp, {action: 'secret', op: 'remove', name: 'par-sec'})).isError);
 // Trusted host actions must not be advertised or delegated to approved tasks.
 const configSchema = async client => (await client.listTools()).tools.find(x=>x.name==='owner_config').inputSchema.properties;
 assert.ok(!(await configSchema(mcpOwnerGrp)).action.enum.includes('extension'));
 assert.equal((await oc(mcpOwnerGrp, {action:'extension',op:'list'})).isError,true);
 assert.ok((await configSchema(mcpOwnerDm)).action.enum.includes('service_status'));
 assert.equal((await configSchema(mcpOwnerGrp)).probe.type,'boolean');
 assert.ok(!(await configSchema(mcpApproved)).action.enum.includes('service_status'));
 const probe={action:'service_status',probe:true};
 assert.equal(parseMcpText(await oc(mcpOwnerDm,probe)).ok,true);
 assert.equal(parseMcpText(await oc(mcpOwnerGrp,probe)).ok,true);
 assert.equal((await oc(mcpApproved,probe)).isError,true);
 // wakes / pending / answer
 assert.ok(!(await oc(mcpOwnerGrp, {action: 'wakes'})).isError);
 assert.ok(!(await oc(mcpOwnerDm, {action: 'pending'})).isError);
 db.prepare("INSERT INTO questions(id,task_id,body,created) VALUES('q_par_2','t_del','second?',?)").run(ts);
 assert.ok(!(await oc(mcpOwnerDm, {action: 'answer', id: 'q_par_2', answer: 'yes'})).isError);
 const answered = JSON.parse(db.prepare("SELECT origin FROM tasks WHERE id='t_del'").get().origin);
 assert.equal(answered.answeredByOwner, true);
 assert.equal(answered.delegated, true);
 assert.equal(answered.ownerApproved, undefined);
 assert.equal((await oc(mcpDelegated, {action: 'secret', op: 'list'})).isError, true);

 // Prompt parity across all personas and modes
 for (const spec of [
  {space: 'private', mode: 'work', executor: 'claude-code', audience: 'owner', ownerControl: true, chat: {kind: 'private', platform: 'feishu', askerType: 'owner'}},
  {space: 'c1', mode: 'work', executor: 'antigravity', audience: 'owner', ownerControl: true, chat: {kind: 'group', platform: 'feishu', askerType: 'owner'}},
  {space: 'c1', mode: 'work', executor: 'codex', audience: 'member', ownerControl: false, ownerApproved: true, chat: {kind: 'group', platform: 'feishu', askerType: 'member'}},
  {space: 'c1', mode: 'work', executor: 'codex', audience: 'member', ownerControl: false, chat: {kind: 'group', platform: 'feishu', askerType: 'member', delegated: true}},
  {space: 'c1', mode: 'qa', executor: 'codex', audience: 'member', ownerControl: false, chat: {kind: 'group', platform: 'feishu', askerType: 'member'}},
  {space: 'guest', mode: 'work', executor: 'codex', audience: 'guest', ownerControl: false, chat: {kind: 'private', asker: 'Friend'}},
 ]) {
  const sys = systemFor(spec);
  assert.ok(sys.length > 200, `systemFor unexpectedly short for ${spec.space}/${spec.mode}`);
 }
 const apprTurn = turnNote({space: 'c1', mode: 'work', ownerControl: false, ownerApproved: true, chat: {kind: 'group', askerType: 'member'}});
 assert.ok((apprTurn.includes('【本人已批准】') || apprTurn.includes('【Owner-approved】')) && !apprTurn.includes('【他人】') && !apprTurn.includes('【Not the owner】'));
 const apprPerm = messageNotes.permission('work', {ownerApproved: true});
 assert.ok(apprPerm.includes('亲自批准') || apprPerm.includes('Personally approved'));
 const builtAppr = buildPrompt(db.prepare('SELECT * FROM tasks WHERE id=?').get('t_appr'), apprTurn);
 assert.ok(builtAppr.includes('Prompt t_appr'));
 assert.ok(messageNotes.quick().length > 20);
 assert.ok(messageNotes.listen({ambient: true}).length > 20);
 assert.ok(messageNotes.wake().length > 20);

 // buildPrompt omits siblings/warm silence-inducing notes on ownerApproved work tasks
 const {attachmentsFor, resolveAttachments} = await import('../core/container/files.ts');
 const sibTask = db.prepare('SELECT * FROM tasks WHERE id=?').get('t_appr');
 const builtWithSib = buildPrompt(sibTask, apprTurn);
 assert.ok(!builtWithSib.includes('同一聊天里还没结束的任务') && !builtWithSib.includes('Open tasks in this chat'), 'ownerApproved work task must not inject siblings note');
 assert.ok(!builtWithSib.includes('还热着的其他会话'), 'ownerApproved work task must not inject warm sessions note');

 // attachmentsFor / resolveAttachments attach proper HTTP statusCode (no false 500s)
 assert.throws(() => attachmentsFor(sibTask, ['/tmp/outside.txt']), e => e.statusCode === 400);
 assert.throws(() => attachmentsFor(sibTask, ['/workspace/does-not-exist-parity.txt']), e => e.statusCode === 404);
 assert.throws(() => resolveAttachments(sibTask, ['/tmp/outside.txt']), e => e.statusCode === 400);
 assert.throws(() => resolveAttachments(sibTask, ['/workspace/does-not-exist-parity.txt']), e => e.statusCode === 404);

 // Shared MCP anti-loop & repeated-error breaker (createToolGuard)
 const {createToolGuard} = await import('../core/mcp/server.mjs');
 const guard = createToolGuard({locale:'zh-CN'});
 // 1st & 2nd identical errors warn; 3rd short-circuits locally
 assert.equal(guard.before('github', {action: 'get', path: '/a'}), null);
 const e1 = guard.afterError('github', {path: '/a', action: 'get'}, 'HTTP 404');
 assert.ok(!e1.includes('【防循环】'));
 assert.equal(guard.before('github', {action: 'get', path: '/a'}), null);
 const e2 = guard.afterError('github', {action: 'get', path: '/a'}, 'HTTP 404');
 assert.ok(e2.includes('【防循环】'));
 const shortCircuited = guard.before('github', {action: 'get', path: '/a'});
 assert.equal(shortCircuited?.isError, true);
 assert.ok(shortCircuited.content[0].text.includes('【防循环】'));
 // Deterministic read-only tool deduplicates on 3rd identical success
 guard.afterOk('web_search', {query: 'parity', num: 5});
 assert.equal(guard.before('web_search', {num: 5, query: 'parity'}), null);
 guard.afterOk('web_search', {num: 5, query: 'parity'});
 const deduped = guard.before('web_search', {query: 'parity', num: 5});
 assert.equal(deduped?.isError, false);
 assert.ok(deduped.content[0].text.includes('【防循环】'));
 // Dynamic bash polling is never deduplicated on repeated successes
 for (let i = 0; i < 4; i++) {
  assert.equal(guard.before('bash', {command: 'ls'}), null);
  guard.afterOk('bash', {command: 'ls'});
 }
 // Same tool failing 4 consecutive times with different args appends hint
 const g2 = createToolGuard({locale:'zh-CN'});
 g2.afterError('lark', {args: ['1']}, 'err1');
 g2.afterError('lark', {args: ['2']}, 'err2');
 g2.afterError('lark', {args: ['3']}, 'err3');
 const e4 = g2.afterError('lark', {args: ['4']}, 'err4');
 assert.ok(e4.includes('【提示】') && e4.includes('连续失败 4 次'));
});
