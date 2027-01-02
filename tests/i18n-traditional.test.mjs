import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import {z} from 'zod';

const dir = mkdtempSync(join(tmpdir(), 'i18n-traditional-'));
process.env.HERALD_DATA = join(dir, 'data');
process.env.HERALD_KEY = join(dir, 'master.key');
process.env.HERALD_PROFILE = JSON.stringify({mode: 'team', owner: {name: 'Owner'}, agent: {name: 'Desk'}, defaultLocale: 'zh-CN', extensions: []});
writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode: 0o600});

const {toChineseVariant} = await import('../core/i18n/zh-convert.ts');
const {LOCALES, isLocale, matchLocale, negotiateLocale, packText, translate, validateLocalePack} = await import('../core/i18n/shared.ts');
const {withLocale} = await import('../core/i18n/context.ts');
const {localizeError, localizeValidationError, systemMessage} = await import('../core/i18n/errors.ts');
const {accessError} = await import('../core/i18n/access-errors.ts');
const {db, now} = await import('../core/store.ts');
const {migrateWebThreadsReplyLocale} = await import('../core/db/schema.ts');
const {languageHooks, languageRoutes, workspaceLanguages} = await import('../core/api/languages.ts');
const {createThread, updateThread} = await import('../core/api/chat/threads.ts');
const {harnessesView} = await import('../core/api/harnesses.ts');
const {usageByScene} = await import('../core/api/usage-scenes.ts');
const {heraldRange} = await import('../core/version.ts');
const {inspectPdfBuffer} = await import('../core/container/pdf-check.ts');
const {promptLocale, replyInstruction} = await import('../prompts/locale.mjs');
const {startSession, authenticated} = await import('../core/api/auth.ts');
const {setLanguage} = await import('../web/i18n.ts');
const {connectionSummary, connectorHealth} = await import('../web/scenes.ts');
const {modelText, summarizeChange} = await import('../web/lib/model-text.ts');

after(() => {
 db.close();
 rmSync(dir, {recursive: true, force: true});
});

test('matchLocale and Accept-Language negotiation distinguish zh-HK, zh-TW, zh-CN and en', () => {
 assert.deepEqual(LOCALES, ['en', 'zh-CN', 'zh-HK', 'zh-TW']);
 for (const l of LOCALES) assert.equal(isLocale(l), true);
 assert.equal(isLocale('zh-MO'), false);

 for (const tag of ['zh-HK', 'zh-hk', 'zh-MO', 'zh-mo', 'zh-Hant-HK', 'zh-Hant-MO', 'zh_HK.UTF-8']) {
  assert.equal(matchLocale(tag), 'zh-HK', tag);
 }
 for (const tag of ['zh-TW', 'zh-tw', 'zh-Hant-TW', 'zh-Hant', 'zh_TW.UTF-8']) {
  assert.equal(matchLocale(tag), 'zh-TW', tag);
 }
 for (const tag of ['zh', 'zh-CN', 'zh-SG', 'zh-Hans', 'zh-Hans-CN', 'zh-Hans-HK', 'zh_CN.UTF-8']) {
  assert.equal(matchLocale(tag), 'zh-CN', tag);
 }
 for (const tag of ['en', 'en-US', 'en-GB', 'en_AU.UTF-8']) {
  assert.equal(matchLocale(tag), 'en', tag);
 }
 assert.equal(matchLocale('ja-JP'), undefined);

 assert.equal(negotiateLocale('zh-HK, zh-TW;q=0.9, zh-CN;q=0.8, en;q=0.7', 'en'), 'zh-HK');
 assert.equal(negotiateLocale('en;q=0.5, zh-Hant;q=0.9', 'zh-CN'), 'zh-TW');
 assert.equal(negotiateLocale('fr;q=0.9, zh-MO;q=0.7, en-GB;q=0.6', 'zh-CN'), 'zh-HK');
 assert.equal(negotiateLocale('zh-Hans;q=0.8, zh-TW;q=0.5', 'en'), 'zh-CN');
});

test('toChineseVariant produces authentic distinct HK vs TW IT vocabulary and accurate disambiguation', () => {
 const pairs = [
  ['软件', '軟件', '軟體'],
  ['硬件', '硬件', '硬體'],
  ['网络', '網絡', '網路'],
  ['在线', '在線', '線上'],
  ['用户', '用戶', '使用者'],
  ['账号', '帳戶', '帳號'],
  ['项目', '項目', '專案'],
  ['数据', '數據', '資料'],
  ['密钥', '密鑰', '金鑰'],
  ['工作空间', '工作空間', '工作區'],
  ['命令行', '命令行', '命令列'],
  ['看板', '看板', '儀表板'],
  ['审批', '審批', '核准'],
  ['智能体', '智能體', '智慧體'],
  ['流水线', '流水線', '管線'],
  ['内存', '記憶體', '記憶體'],
  ['信息', '資訊', '資訊'],
  ['消息', '訊息', '訊息'],
  ['文件', '檔案', '檔案'],
  ['文件夹', '資料夾', '資料夾'],
  ['服务器', '伺服器', '伺服器'],
  ['默认', '預設', '預設'],
  ['界面', '介面', '介面'],
  ['链接', '連結', '連結'],
  ['登录', '登入', '登入'],
  ['设置', '設定', '設定'],
  ['凭据', '憑證', '憑證'],
  ['令牌', '權杖', '權杖'],
  ['扩展', '擴充功能', '擴充功能'],
  ['终端', '終端機', '終端機'],
  ['刷新', '重新整理', '重新整理'],
  ['创建', '建立', '建立'],
  ['支持', '支援', '支援'],
  ['加载', '載入', '載入'],
  ['缓存', '快取', '快取'],
  ['记录', '紀錄', '紀錄'],
  ['私聊', '私訊', '私訊'],
  ['群聊', '群組', '群組'],
  ['文档', '文件', '文件'],
 ];
 for (const [cn, hk, tw] of pairs) {
  assert.equal(toChineseVariant(cn, 'zh-HK'), hk, `HK ${cn}`);
  assert.equal(toChineseVariant(cn, 'zh-TW'), tw, `TW ${cn}`);
 }

 // Multi-character disambiguation and proxy non-collision.
 const disambig = '以后 皇后 面条 下面 头发 发展 干嘛 干燥 干扰 回复 复制 复用 合并 批准 里程碑 里边 日志 注册 本周 周期 周围 代理服务器 经代理';
 assert.equal(
  toChineseVariant(disambig, 'zh-HK'),
  '以後 皇后 麵條 下面 頭髮 發展 幹嘛 乾燥 干擾 回覆 複製 複用 合併 批准 里程碑 裡邊 日誌 註冊 本週 週期 周圍 代理伺服器 經代理',
 );
 assert.equal(
  toChineseVariant(disambig, 'zh-TW'),
  '以後 皇后 麵條 下面 頭髮 發展 幹嘛 乾燥 干擾 回覆 複製 複用 合併 批准 里程碑 裡邊 日誌 註冊 本週 週期 周圍 代理伺服器 經代理',
 );
});

test('translate and toChineseVariant preserve placeholders, user values, inline code and URLs', () => {
 const tmpl = '请检查 {name} 的软件和文件配置，运行 `git clone 软件仓库` 或访问 https://example.com/软件/文件';
 const hk = translate('zh-HK', 'Check {name}', tmpl, {name: '软件项目'});
 const tw = translate('zh-TW', 'Check {name}', tmpl, {name: '软件项目'});
 assert.equal(hk, '請檢查 软件项目 的軟件和檔案配置，運行 `git clone 软件仓库` 或存取 https://example.com/软件/文件');
 assert.equal(tw, '請檢查 软件项目 的軟體和檔案配置，運行 `git clone 软件仓库` 或存取 https://example.com/软件/文件');
});

test('errors.ts and access-errors.ts localize templates before interpolating params for HK and TW', () => {
 const hkAuth = withLocale('zh-HK', () => localizeError('账号或权限已变更，请重新登录', 401));
 const twAuth = withLocale('zh-TW', () => localizeError('账号或权限已变更，请重新登录', 401));
 assert.equal(hkAuth.code, 'AUTH_CHANGED');
 assert.equal(twAuth.code, 'AUTH_CHANGED');
 assert.equal(hkAuth.error, '帳戶或權限已變更，請重新登入');
 assert.equal(twAuth.error, '帳號或權限已變更，請重新登入');

 // User-supplied spaceId containing simplified characters must NOT be rewritten.
 const twSpace = withLocale('zh-TW', () => localizeError('空间不存在：软件项目空间', 404));
 assert.equal(twSpace.code, 'SPACE_NOT_FOUND');
 assert.equal(twSpace.params?.spaceId, '软件项目空间');
 assert.equal(twSpace.error, '空間不存在：软件项目空间');

 // Fixed and templated access errors.
 const hkGitlab = accessError('该空间尚未在看板配置 GitLab（地址、个人访问令牌和可选代理）', 'zh-HK');
 const twGitlab = accessError('该空间尚未在看板配置 GitLab（地址、个人访问令牌和可选代理）', 'zh-TW');
 assert.equal(hkGitlab?.code, 'GITLAB_NOT_CONFIGURED');
 assert.equal(twGitlab?.code, 'GITLAB_NOT_CONFIGURED');
 assert.match(hkGitlab.error, /看板.*個人存取權杖.*可選代理/);
 assert.match(twGitlab.error, /儀表板.*個人存取權杖.*可選代理/);

 const twMember = accessError('主工作区成员只能改设置数值（并发）；规则、批准、账号、凭据只有软件用户本人能改', 'zh-TW');
 assert.equal(twMember?.code, 'ACCESS_CONFIG_MEMBER');
 assert.equal(twMember?.params?.owner, '软件用户');
 assert.ok(twMember.error.includes('软件用户本人能改'));
 assert.ok(twMember.error.includes('帳號、憑證'));

 const hkProxy = accessError('GitLab 网络不可达（经代理）：网络软件错误', 'zh-HK');
 const twProxy = accessError('GitLab 网络不可达（经代理）：网络软件错误', 'zh-TW');
 assert.equal(hkProxy?.error, 'GitLab 網絡不可達（經代理）：网络软件错误');
 assert.equal(twProxy?.error, 'GitLab 網路不可達（經代理）：网络软件错误');

 // Unrecognized system/provider text stays untouched.
 assert.equal(withLocale('zh-TW', () => systemMessage('自定义软件消息')), '自定义软件消息');

 // Zod validation uses zhTW for zh-TW and HK-adjusted zhTW for zh-HK.
 const parsed = z.object({count: z.number()}).safeParse({count: 'nope'});
 assert.equal(parsed.success, false);
 const twVal = withLocale('zh-TW', () => localizeValidationError(parsed.error.issues));
 const hkVal = withLocale('zh-HK', () => localizeValidationError(parsed.error.issues));
 assert.equal(twVal.code, 'VALIDATION_ERROR');
 assert.equal(hkVal.code, 'VALIDATION_ERROR');
 assert.match(twVal.error, /無效|預期/);
 assert.match(hkVal.error, /無效|預期/);
});

test('web_threads reply_locale migration upgrades legacy CHECK constraint idempotently', () => {
 const ts = now();
 db.exec('DROP TABLE web_threads');
 db.exec(`CREATE TABLE web_threads(
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL, user_id TEXT NOT NULL, title TEXT NOT NULL,
  session_key TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL,
  title_kind TEXT,
  reply_locale TEXT CHECK(reply_locale IN ('en','zh-CN')),
  shared INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0
 )`);
 db.prepare(`INSERT INTO web_threads(id, space_id, user_id, title, session_key, created, updated, title_kind, reply_locale, shared, pinned)
  VALUES('legacy-1', 'private', 'owner', 'Legacy Thread', 'web-legacy-1', ?, ?, 'custom', 'zh-CN', 0, 1)`).run(ts, ts);
 db.prepare(`INSERT INTO web_threads(id, space_id, user_id, title, session_key, created, updated, title_kind, reply_locale, shared, pinned)
  VALUES('legacy-2', 'private', 'owner', 'English Thread', 'web-legacy-2', ?, ?, 'custom', 'en', 0, 0)`).run(ts, ts);

 assert.throws(() => {
  db.prepare(`INSERT INTO web_threads(id, space_id, user_id, title, session_key, created, updated, reply_locale)
   VALUES('fail-tw', 'private', 'owner', 'TW', 'web-tw', ?, ?, 'zh-TW')`).run(ts, ts);
 }, /CHECK constraint/);

 assert.equal(migrateWebThreadsReplyLocale(), true);
 assert.equal(migrateWebThreadsReplyLocale(), false);

 const rows = db.prepare('SELECT id, reply_locale, pinned FROM web_threads ORDER BY id').all();
 assert.deepEqual(rows.map(r => ({id: r.id, reply_locale: r.reply_locale, pinned: r.pinned})), [
  {id: 'legacy-1', reply_locale: 'zh-CN', pinned: 1},
  {id: 'legacy-2', reply_locale: 'en', pinned: 0},
 ]);
 const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='web_threads' AND name='web_threads_space_user'").get();
 assert.ok(idx);

 db.prepare(`INSERT INTO web_threads(id, space_id, user_id, title, session_key, created, updated, reply_locale)
  VALUES('t-hk', 'private', 'owner', 'HK', 'web-hk', ?, ?, 'zh-HK')`).run(ts, ts);
 db.prepare(`INSERT INTO web_threads(id, space_id, user_id, title, session_key, created, updated, reply_locale)
  VALUES('t-tw', 'private', 'owner', 'TW', 'web-tw', ?, ?, 'zh-TW')`).run(ts, ts);
 assert.equal(db.prepare("SELECT reply_locale FROM web_threads WHERE id='t-hk'").get().reply_locale, 'zh-HK');
 assert.equal(db.prepare("SELECT reply_locale FROM web_threads WHERE id='t-tw'").get().reply_locale, 'zh-TW');
});

test('API routes, thread updates, harnesses, usage scenes, version and pdf-check support zh-HK and zh-TW', async t => {
 const ts = now();
 db.prepare("INSERT OR IGNORE INTO users(id,display_name,role,created,updated) VALUES('owner','Owner','owner',?,?)").run(ts, ts);
 db.prepare("INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES('team1','Team 1','company',?)").run(ts);

 const app = Fastify();
 t.after(() => app.close());
 await app.register(cookie);
 languageHooks(app);
 app.addHook('onRequest', async (req, reply) => {
  if (!authenticated(req)) return reply.code(401).send({error: '请先登录'});
 });
 languageRoutes(app);
 await app.ready();

 const cookies = {};
 startSession({setCookie: (name, value) => { cookies[name] = value; }}, 'owner');

 const putHK = await app.inject({method: 'PUT', url: '/api/me/locale', cookies, payload: {locale: 'zh-HK', replyLocale: 'zh-TW'}});
 assert.equal(putHK.statusCode, 200);
 assert.equal(putHK.headers['content-language'], 'zh-HK');
 assert.equal(putHK.json().preference, 'zh-HK');
 assert.equal(putHK.json().replyLocale, 'zh-TW');

 const patchSpace = await app.inject({method: 'PATCH', url: '/api/spaces/team1/locale', cookies, payload: {locale: 'zh-TW'}});
 assert.equal(patchSpace.statusCode, 200);
 assert.equal(workspaceLanguages().get('team1'), 'zh-TW');

 const actor = {userId: 'owner', displayName: 'Owner', role: 'owner', isOwner: true, spaces: ['private', 'shared', 'team1'], writableSpaces: ['private', 'team1']};
 const created = createThread(actor, {spaceId: 'private'});
 assert.equal(updateThread(actor, created.id, {replyLocale: 'zh-HK'}).replyLocale, 'zh-HK');
 assert.equal(updateThread(actor, created.id, {replyLocale: 'zh-TW'}).replyLocale, 'zh-TW');

 const hkRoles = withLocale('zh-HK', () => harnessesView().roles);
 const twRoles = withLocale('zh-TW', () => harnessesView().roles);
 assert.equal(hkRoles.find(r => r.id === 'cli')?.label, '成員命令行');
 assert.equal(twRoles.find(r => r.id === 'cli')?.label, '成員命令列');

 const hkUsage = withLocale('zh-HK', () => usageByScene(7, [], actor));
 const twUsage = withLocale('zh-TW', () => usageByScene(7, [], actor));
 assert.equal(hkUsage.labels.dashboard, '看板');
 assert.equal(twUsage.labels.dashboard, '儀表板');
 assert.equal(hkUsage.labels.cli, '成員命令行');
 assert.equal(twUsage.labels.cli, '成員命令列');

 assert.match(heraldRange({herald: '>=99.0.0'}, '0.2.3', 'zh-TW').error || '', /核心/);
 assert.match(heraldRange({requiresSdk: ['nope']}, '0.2.3', 'zh-HK').error || '', /介面/);

 const pdfBad = withLocale('zh-TW', () => inspectPdfBuffer(Buffer.from('bad'), '软件报告.pdf'));
 assert.equal(pdfBad.ok, false);
 if (!pdfBad.ok) {
  assert.ok(pdfBad.error.includes('软件报告.pdf'));
  assert.ok(pdfBad.error.includes('檔案標頭'));
 }
});

test('prompts/locale.mjs emits distinct HK and TW reply instructions', () => {
 assert.equal(promptLocale('zh-HK'), 'zh-HK');
 assert.equal(promptLocale('zh-TW'), 'zh-TW');

 const hkZh = replyInstruction({mode: 'work', locale: 'zh-HK', replyLocale: 'zh-HK'});
 assert.match(hkZh, /繁體中文（香港）/);
 assert.match(hkZh, /軟件/);
 assert.match(hkZh, /網絡/);
 assert.match(hkZh, /用戶/);

 const twZh = replyInstruction({mode: 'work', locale: 'zh-TW', replyLocale: 'zh-TW'});
 assert.match(twZh, /正體中文（台灣）/);
 assert.match(twZh, /軟體/);
 assert.match(twZh, /網路/);
 assert.match(twZh, /使用者/);

 const hkEn = replyInstruction({mode: 'work', locale: 'en', replyLocale: 'zh-HK'});
 assert.match(hkEn, /Hong Kong, zh-HK/);
 const twEn = replyInstruction({mode: 'work', locale: 'en', replyLocale: 'zh-TW'});
 assert.match(twEn, /Taiwan, zh-TW/);
});

test('packText falls back from zh-HK/zh-TW to converted zh-CN and then en', () => {
 const pack = {
  en: {title: 'Software {name}', explicit: 'Explicit', enOnly: 'English only'},
  'zh-CN': {title: '软件 {name}', explicit: '默认'},
  'zh-HK': {explicit: '香港專用'},
 };
 validateLocalePack(pack);
 assert.equal(packText(pack, 'zh-HK', 'explicit'), '香港專用');
 assert.equal(packText(pack, 'zh-HK', 'title', {name: '软件A'}), '軟件 软件A');
 assert.equal(packText(pack, 'zh-TW', 'title', {name: '软件A'}), '軟體 软件A');
 assert.equal(packText(pack, 'zh-TW', 'explicit'), '預設');
 assert.equal(packText(pack, 'zh-TW', 'enOnly'), 'English only');
});

test('web scenes and model-text localize connection details and harness text in zh-HK and zh-TW', () => {
 setLanguage({locale: 'zh-TW', defaultLocale: 'zh-CN', preference: 'zh-TW', replyLocale: null});
 const conns = connectionSummary({
  spaces: [{id: 's1', name: 'S1', kind: 'company', created: ''}],
  connections: {s1: {feishu: {configured: true, enabled: true, detail: '连接启动失败'}, gitlab: {configured: true, enabled: true, detail: 'https://git.local（经代理）'}}},
 }, [{id: 's1', name: 'S1', kind: 'company', platform: 'feishu', position: 1, connectors: ['feishu', 'gitlab'], created: ''}]);
 assert.equal(conns.s1?.feishu?.detail, '連線啟動失敗');
 assert.equal(conns.s1?.gitlab?.detail, 'https://git.local（經代理）');
 assert.equal(connectorHealth('feishu', conns.s1?.feishu).tone, 'bad');

 assert.equal(modelText('没有配置 codex 模型连接'), '沒有配置 codex 模型連線');
 const summary = summarizeChange('执行器顺序 → claude-code → codex', [{id: 'work', label: '工作任务'}]);
 assert.equal(summary, '執行器順序 → claude-code → codex');

 setLanguage({locale: 'zh-HK', defaultLocale: 'zh-CN', preference: 'zh-HK', replyLocale: null});
 assert.equal(modelText('没有配置 codex 模型连接'), '沒有配置 codex 模型連接');
 const hkConns = connectionSummary({
  spaces: [{id: 's1', name: 'S1', kind: 'company', created: ''}],
  connections: {s1: {feishu: {configured: true, enabled: true, detail: '连接启动失败'}}},
 }, [{id: 's1', name: 'S1', kind: 'company', platform: 'feishu', position: 1, connectors: ['feishu'], created: ''}]);
 assert.equal(hkConns.s1?.feishu?.detail, '連接啟動失敗');
 assert.equal(connectorHealth('feishu', hkConns.s1?.feishu).tone, 'bad');
});
