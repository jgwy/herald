#!/usr/bin/env node
// Herald CLI: send short requests to Herald, fetch results and load this account's extension commands;
// and admin commands. Needs Node.js 26.15.1+, no dependencies. Config lives in ~/.config/herald/config.json (mode 600).
// Versioning: bump the last number by one for every release (0.0.1, 0.0.2, ...) and set RELEASED to the release
// date in the deployment's time zone (VERSION_LABEL names its offset); every place that shows the version shows the date with it.
import {readFileSync, writeFileSync, mkdirSync, existsSync, statSync, lstatSync, fstatSync, createWriteStream, createReadStream, realpathSync, renameSync, chmodSync, unlinkSync, openSync, readSync, closeSync, readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {homedir} from 'node:os';
import {join, basename, relative, resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';

const VERSION = '0.2.4', RELEASED = '2027-01-02';
// The release date's time zone: the server writes its own offset here when it serves this file (cliText).
const RELEASE_ZONE = 'UTC+8';
const defaultLocale = /* default-locale */ 'en';
function localeOf(input) {
 const raw = String(input || '').trim().split(/[.@]/)[0];
 if (!raw) return undefined;
 const parts = raw.toLowerCase().split(/[-_]/).filter(Boolean);
 if (parts[0] === 'en') return 'en';
 if (parts[0] !== 'zh') return undefined;
 if (parts.includes('hans')) return 'zh-CN';
 if (parts.includes('hk') || parts.includes('mo')) return 'zh-HK';
 if (parts.includes('tw') || parts.includes('hant')) return 'zh-TW';
 return 'zh-CN';
}
const argv = [];
let override;
for (let i = 2; i < process.argv.length; i++) {
 const arg = process.argv[i];
 if (arg === '--') { argv.push(...process.argv.slice(i)); break; }
 if (arg === '--lang' || arg.startsWith('--lang=')) {
  const value = arg === '--lang' ? process.argv[++i] : arg.slice('--lang='.length);
  override = localeOf(value);
  if (!override) {
   console.error('Invalid --lang. Use en, zh-CN, zh-HK or zh-TW. / 语言选项请使用 en、zh-CN、zh-HK 或 zh-TW。');
   process.exit(2);
  }
 } else argv.push(arg);
}
const locale = override || localeOf(process.env.HERALD_LANG)
 || localeOf(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG) || defaultLocale;
// Compact S->T and HK/TW regional terminology converter (zero-dependency, initialized only for zh-HK/zh-TW).
const S2T_S = '与专业丢两临为么习书于仅从仓优会传体余储关册写况几凭创删别务动区单占压参发变号后吗启员响围图处备复头学实审对导将层属带帮并库应废开张归当录径态总执扩扫报择挂换据损数断无时显暂机权条来标样档检气汉没测浏满点独环盘码础确积称稳签简结给络绝统继绪续缀编缩网联节范荐获补装见览计认让训议记论设访证评识诉词试话询该详语误说请读调败账费资赖赛跃踪轮载较输达过运还这进适选释钟钥链销错键镜长门闭问闲间阅队阶际随页顶项顺须预题额飞验齐个内户敛渐状种约级练细终经软线连辑诊构译洁杂栏视频声画静历监迁滚贴筛组叠滤拦异团织场电脑缓栈协负驱离冲远云卫';
const S2T_T = '與專業丟兩臨為麼習書於僅從倉優會傳體餘儲關冊寫況幾憑創刪別務動區單佔壓參發變號後嗎啟員響圍圖處備復頭學實審對導將層屬帶幫並庫應廢開張歸當錄徑態總執擴掃報擇掛換據損數斷無時顯暫機權條來標樣檔檢氣漢沒測瀏滿點獨環盤碼礎確積稱穩簽簡結給絡絕統繼緒續綴編縮網聯節範薦獲補裝見覽計認讓訓議記論設訪證評識訴詞試話詢該詳語誤說請讀調敗賬費資賴賽躍蹤輪載較輸達過運還這進適選釋鐘鑰鏈銷錯鍵鏡長門閉問閒間閱隊階際隨頁頂項順須預題額飛驗齊個內戶斂漸狀種約級練細終經軟線連輯診構譯潔雜欄視頻聲畫靜歷監遷滾貼篩組疊濾攔異團織場電腦緩棧協負驅離衝遠雲衛';
const ZH_BASE_PHRASES = {
 文件夹:'資料夾', 退出登录:'登出', 本地文件:'本機檔案', 服务器:'伺服器', 凭据:'憑證', 凭证:'憑證',
 默认:'預設', 链接:'連結', 登录:'登入', 文件:'檔案', 存储:'儲存', 支持:'支援', 信息:'資訊', 下载:'下載',
 标准:'標準', 准备:'準備', 为准:'為準', 基准:'基準', 准确:'準確', 注册:'註冊', 注明:'註明', 注释:'註釋',
 备注:'備註', 系统:'系統', 联系:'聯絡', 关系:'關係', 回复:'回覆', 答复:'答覆', 重复:'重複', 复制:'複製',
 复用:'複用', 复杂:'複雜', 合并:'合併', 标签:'標籤', 计划:'計劃', 特征:'特徵', 这里:'這裡', 那里:'那裡',
 哪里:'哪裡', 里面:'裡面', 内存:'記憶體', 打印:'列印', 在线:'線上', 配置:'設定', 设置:'設定', 加载:'載入',
 创建:'建立', 重命名:'重新命名', 字段:'欄位', 日志:'日誌', 只读:'唯讀', 自定义:'自訂', 当前:'目前',
 示例:'範例', 镜像:'映像檔', 缓存:'快取', 程序:'程式', 交互:'互動', 带宽:'頻寬', 激活:'啟用',
 粘贴:'貼上', 拷贝:'複製', 字节:'位元組', 字符:'字元', 字符串:'字串', 数组:'陣列', 对象:'物件',
 函数:'函式', 变量:'變數', 常量:'常數', 接口:'介面', 菜单:'選單', 窗口:'視窗', 屏幕:'螢幕',
 视频:'影片', 音频:'音訊', 鼠标:'滑鼠', 跟踪:'追蹤',
};
const ZH_REGION_PHRASES = {
 'zh-HK': {
  退出本机账号:'登出本機帳戶', 扩展命令:'擴展命令', 软件:'軟件', 硬件:'硬件', 用户:'用戶', 账号:'帳戶',
  账户:'帳戶', 网络:'網絡', 命令行:'命令行', 密钥:'密鑰', 项目:'項目', 数据:'數據', 集群:'集群',
  发布:'發佈', 审批:'審批', 调度:'調度', 运行:'運行', 报错:'報錯', 智能体:'智能體', 代码:'代碼',
  插件:'插件', 客户端:'客戶端', 终端:'終端',
 },
 'zh-TW': {
  退出本机账号:'登出本機帳號', 扩展命令:'擴充命令', 无法撤销:'無法復原', 软件:'軟體', 硬件:'硬體',
  用户:'使用者', 账号:'帳號', 账户:'帳號', 网络:'網路', 命令行:'命令列', 密钥:'金鑰', 项目:'專案',
  数据:'資料', 集群:'叢集', 发布:'發布', 审批:'審核', 调度:'排程', 运行:'執行', 报错:'錯誤',
  本地:'本機', 智能体:'代理程式', 消息:'訊息', 代码:'程式碼', 插件:'外掛', 客户端:'用戶端',
  终端:'終端機', 异步:'非同步', 扩展:'擴充功能', 超时:'逾時',
 },
};
const CODE_TOKEN_RE = /`[^`]+`|https?:\/\/[^\s)）"'<>]+|(?:~|\b|(?<=\s))\/[A-Za-z0-9._\/-]+|--[A-Za-z0-9-]+/g;
const zhConv = (locale === 'zh-HK' || locale === 'zh-TW') ? (() => {
 const phrases = {...ZH_BASE_PHRASES, ...ZH_REGION_PHRASES[locale]};
 const keys = Object.keys(phrases).sort((a, b) => b.length - a.length);
 const phraseRe = new RegExp(keys.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
 const charMap = new Map();
 for (let i = 0; i < S2T_S.length; i++) charMap.set(S2T_S[i], S2T_T[i]);
 if (locale === 'zh-TW') charMap.set('账', '帳');
 return text => {
  const saved = [];
  const masked = text.replace(CODE_TOKEN_RE, m => `\x00${saved.push(m) - 1}\x00`);
  let out = masked.replace(phraseRe, m => phrases[m]);
  let res = '';
  for (const ch of out) res += charMap.get(ch) || ch;
  return saved.length ? res.replace(/\x00(\d+)\x00/g, (_, i) => saved[Number(i)]) : res;
 };
})() : null;
function toZh(val) {
 if (!zhConv) return val;
 if (typeof val === 'string') return zhConv(val);
 if (Array.isArray(val)) return val.map(toZh);
 if (val && typeof val === 'object') return Object.fromEntries(Object.entries(val).map(([k, v]) => [k, toZh(v)]));
 return val;
}
// Translate the template before inserting user data. A displayed path or
// account name must remain usable verbatim in the next command.
function cliT(en, zh, params) {
 const text = locale === 'en' ? en : toZh(zh);
 if (!params || typeof text !== 'string') return text;
 return text.replace(/\{(\w+)\}/g, (raw, name) => Object.hasOwn(params, name) ? params[name] : raw);
}
const versionLabel = (number, date) => cliT(`${number} (released ${date}, ${RELEASE_ZONE})`, `${number} （发布于 ${date}，${RELEASE_ZONE}）`);
const VERSION_LABEL = versionLabel(VERSION, RELEASED);
const CONFIG_DIR = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'herald');
const CONFIG = join(CONFIG_DIR, 'config.json');
const CLIENT_CACHE = join(CONFIG_DIR, 'client-cache.json');
const load = () => { try { return JSON.parse(readFileSync(CONFIG, 'utf8')); } catch { return {}; } };
const save = c => { mkdirSync(CONFIG_DIR, {recursive: true, mode: 0o700}); writeFileSync(CONFIG, JSON.stringify(c, null, 2), {mode: 0o600}); };
const cfg = load();
// The installer fixes the source of executable updates and extension code. --server selects an API.
const RELEASE_SERVER = 'http://127.0.0.1:18760';
function baseUrl(value) {
 const u = new URL(value);
 const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
 if (u.username || u.password || u.search || u.hash || (u.protocol !== 'https:' && !(loopback && u.protocol === 'http:'))) {
  throw new Error(cliT('A Herald server needs HTTPS (or HTTP on localhost) and no embedded credentials, query or fragment.', "服务地址须使用 HTTPS（本机可用 HTTP），不能包含凭据、查询参数或片段。"));
 }
 return u.href.replace(/\/+$/, '');
}
const releaseServer = baseUrl(RELEASE_SERVER);
const [cmd, ...rest] = argv;
const serverArg = cmd === 'login' ? rest.indexOf('--server') : -1;
const selected = baseUrl((serverArg >= 0 && rest[serverArg + 1]) || process.env.HERALD_SERVER || cfg.server || releaseServer);
const server = () => selected;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const die = (msg, code = 1) => { console.error(msg); process.exit(code); };
function forgetAccount() {
 for (const field of ['key', 'keyServer', 'id', 'name', 'role', 'lastTask', 'cursors']) delete cfg[field];
 try { unlinkSync(CLIENT_CACHE); } catch {}
}
// Older configs wrote the API URL alongside their key. Overrides must never inherit that credential.
if (cfg.key && baseUrl(cfg.keyServer || cfg.server || releaseServer) !== selected) forgetAccount();

// ---------------------------------------------------------------------------------------------
// Tiers and help
// ---------------------------------------------------------------------------------------------
// Accounts come in three tiers: owner (everything), friend (asks, files and what extensions offer), visitor (asks
// only). Help shows each person what their tier can use; the server enforces the same rules.
const TIERS = ['visitor', 'friend', 'owner'];
const tierOf = role => role === 'owner' ? 'owner' : role === 'friend' || role === 'guest' ? 'friend' : role === 'visitor' ? 'visitor' : null;
const rank = t => TIERS.indexOf(t || 'visitor');
const ACCOUNT_STATUS = cliT({pending: 'pending', revoked: 'revoked', active: 'active'}, {pending: '待审批', revoked: '已停用', active: '已启用'});
const accountStatus = value => ACCOUNT_STATUS[value] || value;
const TIER_NAME = cliT({owner: 'owner', friend: 'member', visitor: 'visitor'}, {owner: '所有者', friend: '成员', visitor: '访客'});
const tierCan = (tier, ask = 'questions') => tier === 'owner' ? cliT('everything', '全部权限') : tier === 'friend'
 ? [cliT(ask,'提问'), ...cliExtras.friendCan, cliT('files','文件管理')].join(cliT(', ', '、')) : cliT('questions only','仅限提问');
/** Help for the capabilities available after a visitor is upgraded. */
const visitorNote = () => {
 if (locale !== 'en') return toZh('如需') + [...cliExtras.friendCan, toZh('文件存储')].join('、') + toZh('，请联系所有者升级为成员账号。');
 const l = [...cliExtras.friendCan, 'file storage']; return `${l.length > 1 ? l.slice(0, -1).join(', ') + ' and ' + l.at(-1) : l[0]} need a member account: ask the owner.`; };
const commandTier = c => c.tier || (c.owner ? 'owner' : 'friend');

// Help works like a command index: herald help lists every command this account may use, one line
// each, grouped; herald help <command> (or herald <command> --help) has the details and examples. Each command
// carries {group, summary, detail?(tier)}; detail returns lines and may hide lines with at(tier, minTier, line).
// Topics (helpTopics) are extra pages such as "results"; extensions add commands and topics the same way.
const CORE_GROUPS = [['ask', cliT('Ask Herald', "向 Herald 提问")], ['files', cliT('Results and files', "结果和文件")], ['account', cliT('Account', "账号")], ['more', cliT('More', "更多")]];
// Authenticated extensions add to the core commands: help groups placed after a
// core one, what a member account can do, help examples and tagline, extra lines in the help of ask / cancel / files,
// upload targets for herald put ({key, names, usage, help, defaultDir}), and admin options ({key, names, usage, help,
// column(user)}) for herald admin.
const cliExtras = {groups: [], friendCan: [], examples: [], taglines: [], askHelp: [], cancelHelp: [], filesHelp: [], putTargets: [], adminOptions: []};
/** The core groups with each extension group right after the one it names (else before "more"). */
function groupList() {
 const out = [...CORE_GROUPS];
 for (const g of cliExtras.groups) {
  const i = out.findIndex(([id]) => id === g.after);
  out.splice(i >= 0 ? i + 1 : out.length - 1, 0, [g.id, g.title]);
 }
 return out;
}
const helpTopics = {};
const at = (tier, min, ...lines) => rank(tier) >= rank(min) ? lines : [];
const only = (tier, t, ...lines) => tier === t ? lines : [];
const summaryOf = c => c.summary || String(c.help || '').split('\n')[0].replace(/^\S+(\s\S+)*?\s{2,}/, '').trim();
const visible = (c, tier) => rank(tier) >= rank(commandTier(c));
function helpText(role) {
 const tier = tierOf(role) || 'visitor', signedIn = !!tierOf(role);
 const list = Object.entries(commands).filter(([k, c]) => !c.hidden && visible(c, tier) && (c.group || c.help || c.summary));
 const w = Math.max(...list.map(([k]) => k.length)) + 3;
 const groups = groupList().map(([g, title]) => [title, list.filter(([, c]) => (c.group || 'more') === g).sort(([, x], [, y]) => (x.order || 0) - (y.order || 0))]).filter(([, l]) => l.length)
  .map(([title, l]) => `${title.toUpperCase()}\n${l.map(([k, c]) => `  ${k.padEnd(w)}${summaryOf(c)}`).join('\n')}`).join('\n\n');
 const topics = Object.entries(helpTopics).filter(([, t]) => rank(tier) >= rank(t.tier || 'visitor'));
 const ex = rank(tier) >= 1 ? [
  cliT('herald ask "Explain this error and suggest a fix" -f error.log', "herald ask \"解释这个报错并给出修复建议\" -f error.log"),
  ...cliExtras.examples] : [cliT('herald ask "Explain this error and suggest a fix" -f error.log', "herald ask \"解释这个报错并给出修复建议\" -f error.log"), cliT('herald ask -c "Go into more detail"', "herald ask -c \"详细说明一下\""), 'herald status'];
 return [
  cliT(`herald ${VERSION_LABEL} — ask Herald${rank(tier) >= 1 ? cliExtras.taglines.map(x => ', ' + x).join('') : ' questions'}`, `herald ${VERSION_LABEL} — 向 Herald 提问${rank(tier)>=1 ? cliExtras.taglines.map(x=>'，'+x).join('') : ''}`),
  signedIn ? cliT(`Account: {account}${TIER_NAME[tier]} (${tierCan(tier)}) — details: herald whoami`, `当前账号  {account}${TIER_NAME[tier]}（${tierCan(tier)}） — 详情见 herald whoami`, {account: cfg.name ? cfg.name + ' · ' : ''}) : cliT('Not signed in: run herald login. Signed-in accounts see every command they can use.', "尚未登录。运行 herald login 后可以看到当前账号可用的全部命令。"),
  '', cliT('Usage:', '用法'), cliT('  herald [--lang en|zh-CN|zh-HK|zh-TW] <command> [arguments]', '  herald [--lang en|zh-CN|zh-HK|zh-TW] <命令> [参数]'),
  cliT('  --lang en|zh-CN|zh-HK|zh-TW  set language for this command (or set HERALD_LANG)', '  --lang en|zh-CN|zh-HK|zh-TW  设置本次命令的语言，也可设置 HERALD_LANG'), cliT('  herald help <command>        details and examples (same as herald <command> --help)', "  herald help <命令>           查看用法与示例，也可以用 herald <命令> --help"),
  '', cliT('Examples:', "示例"), ...ex.map(x => '  ' + x), '', groups, '',
  // One topic a line, aligned like the command groups (a single long line wraps badly).
  ...(topics.length ? [cliT('GUIDES', "使用指南"), ...topics.map(([k, t]) => `  ${('help ' + k).padEnd(14)}${t.summary}`), ''] : []),
  ...(tier === 'visitor' && signedIn ? [visitorNote()] : []),
  cliT('The CLI checks for updates automatically.', "CLI 会自动检查更新。"), ''].join('\n');
}
function commandHelp(name, role) {
 const tier = tierOf(role) || 'visitor';
 const topic = helpTopics[name];
 if (topic && rank(tier) >= rank(topic.tier || 'visitor')) return topic.detail(tier).join('\n') + '\n';
 const c = Object.hasOwn(commands, name) && commands[name];
 if (!c) return null;
 if (!visible(c, tier)) return cliT(`herald ${name}: ${summaryOf(c)}\nNeeds a${commandTier(c) === 'owner' ? 'n owner' : ' member'} account; yours is ${tierOf(role) ? TIER_NAME[tier] : 'not signed in'}.\n`, `herald ${name} — ${summaryOf(c)}\n需要${TIER_NAME[commandTier(c)]}账号，当前${tierOf(role) ? '为'+TIER_NAME[tier] : '未登录'}。\n`);
 if (c.see && c.see !== name) return commandHelp(c.see, role);
 const [h0, ...hr] = String(c.help || name).split('\n'), [, use, note] = h0.match(/^(.*?)(?:\s{2,}(.*))?$/);
 const lines = c.detail ? c.detail(tier) : [cliT(`Usage: herald ${use}`, `用法  herald ${use}`), '', summaryOf(c), ...(note && note !== summaryOf(c) ? [note] : []), ...hr.map(x => x.trim())];
 return lines.join('\n') + '\n';
}
function suggest(word) {
 const d = (a, b) => { const m = Array.from({length: a.length + 1}, (_, i) => [i]); for (let j = 1; j <= b.length; j++) m[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) m[i][j] = Math.min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return m[a.length][b.length]; };
 const best = [...Object.keys(commands), ...Object.keys(helpTopics)].map(k => [k, d(String(word), k)]).sort((x, y) => x[1] - y[1])[0];
 return best && best[1] <= 2 ? best[0] : null;
}

// ---------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------

async function api(path, {method = 'GET', body, raw = false, auth = true, tries: retries, throws = false, headers: extraHeaders, allow304 = false, returnMeta = false, timeoutMs, deadline = Infinity} = {}) {
 const bail = throws ? (m, code, fromHerald = false) => { throw Object.assign(new Error(m), {code, fromHerald}); } : die;
 const headers = {'accept-language': locale, ...extraHeaders};
 if (auth) { if (!cfg.key) die(cliT('Not signed in: run herald login', "尚未登录，请运行 herald login")); headers.authorization = `Bearer ${cfg.key}`; }
 if (body !== undefined) headers['content-type'] = 'application/json';
 const defaultTimeout = raw ? 0 : /^\/api\/cli\/ask(?:[/?]|$)/.test(path) ? 180000 : 60000;
 const effectiveTimeout = timeoutMs ?? defaultTimeout;
 const expired = () => { throw Object.assign(new Error(cliT('Request timed out', "请求超时")), {code: 124}); };
 let r, signal;
 // Brief network hiccups (and service restarts) are retried; POSTs (ask) are tried once unless caller passes tries.
 const tries = retries || (method === 'POST' ? 1 : 5);
 for (let i = 1; ; i++) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) expired();
  let retryWait = 2000 * i;
  try {
   const wait = Math.ceil(Math.min(remaining, effectiveTimeout || Infinity));
   signal = Number.isFinite(wait) ? AbortSignal.timeout(wait) : undefined;
   r = await fetch(server() + path, {method, headers, redirect: 'error', signal, body: body === undefined ? undefined : JSON.stringify(body)});
   if (![429, 502, 503, 504].includes(r.status) || i >= tries) break;
   if (r.status === 429) {
    const ra = Number(r.headers?.get?.('retry-after'));
    if (Number.isFinite(ra) && ra > 0) retryWait = Math.min(30000, Math.round(ra * 1000));
   }
  } catch (e) {
   if (deadline !== Infinity && (Date.now() >= deadline || (signal?.aborted && remaining <= effectiveTimeout))) expired();
   if (i >= tries) bail(cliT(`Cannot reach Herald (${server()}): ${e.cause?.code || e.name || e.message}`, `无法访问 Herald（${server()}），${e.cause?.code || e.name || e.message}`));
  }
  await sleep(Math.max(0, Math.min(retryWait, deadline - Date.now())));
 }
 if (allow304 && r.status === 304) return returnMeta ? {status: 304, data: null, etag: r.headers?.get?.('etag') || null} : null;
 if (raw && r.ok) return r;
 const text = await r.text().catch(e => {
  if (deadline !== Infinity && signal?.aborted) expired();
  bail(cliT('Could not read the response: ', "无法读取响应：") + e.message);
 });
 // A non-JSON body is a page from the gateway in front of Herald (e.g. a reverse proxy or CDN), not Herald's answer: say so instead of
 // printing HTML, and warn that a POST request may still have gone through.
 let data, json = true; try { data = JSON.parse(text); } catch { json = false; data = {error: /^\s*</.test(text) ? cliT(`HTTP ${r.status} from the gateway in front of Herald (no answer from Herald itself)${method === 'POST' ? '. The request may still have gone through: check herald status before sending it again' : ''}`, `网关返回 HTTP ${r.status}，Herald 尚未答复。${method === 'POST' ? '请求可能已送达，请先运行 herald status 检查。' : ''}`) : text.slice(0, 300)}; }
 if (!r.ok) bail(`Herald: ${data.error || r.status}`, throws ? r.status : r.status === 401 ? 3 : 1, json);
 return returnMeta ? {status: r.status, data, etag: r.headers?.get?.('etag') || null} : data;
}

function parse(argv, flags = {}, opts = {}) {
 const out = {_: []};
 let endOpts = false;
 for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (endOpts) { out._.push(a); continue; }
  if (a === '--') { endOpts = true; continue; }
  const eq = a.startsWith('--') ? a.indexOf('=') : -1;
  const key = eq > 0 ? a.slice(0, eq) : a;
  const name = Object.keys(flags).find(k => flags[k].names.includes(key));
  if (!name) {
   if (opts.strict && a.startsWith('-') && a !== '-') {
    die(cliT(`Unknown option: ${key}${opts.hint ? `. Run herald help ${opts.hint} for valid options.` : ''}`, `未知选项 ${key}${opts.hint ? '。运行 herald help '+opts.hint+' 查看可用选项。' : ''}`), 2);
   }
   out._.push(a); continue;
  }
  const f = flags[name];
  if (f.bool) out[name] = true;
  else if (f.optional) {
   if (eq > 0) out[name] = a.slice(eq + 1);
   else if (i + 1 < argv.length && !argv[i + 1].startsWith('-') && (!f.match || f.match(argv[i + 1]))) out[name] = argv[++i];
   else out[name] = true;
  } else {
   const val = eq > 0 ? a.slice(eq + 1) : argv[++i];
   if (val === undefined) die(cliT(`Missing value for ${key}`, `请为 ${key} 提供参数`), 2);
   if (f.multi) (out[name] ||= []).push(val);
   else out[name] = val;
  }
 }
 return out;
}

const readStdin = async () => { if (process.stdin.isTTY) return ''; let s = ''; for await (const c of process.stdin) s += c; return s; };
const human = n => n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(2) + ' GB' : n >= 1024 ** 2 ? (n / 1024 ** 2).toFixed(1) + ' MB' : n >= 1024 ? (n / 1024).toFixed(0) + ' KB' : n + ' B';
const sha256Of = p => new Promise((res, rej) => { const h = createHash('sha256'); createReadStream(p).on('data', d => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); });
const CHUNK = 8 * 1024 * 1024;
async function runPool(items, concurrency, fn) {
 const results = new Array(items.length);
 let next = 0;
 await Promise.all(Array.from({length: Math.min(Math.max(1, concurrency), items.length)}, async () => {
  while (next < items.length) {
   const idx = next++;
   results[idx] = await fn(items[idx], idx);
  }
 }));
 return results;
}
/** Resumable upload of one local file to a workspace path; verified end to end by SHA-256. No Herald run is involved. */
async function upload(local, remote, target, {quiet = false, space} = {}) {
 const size = statSync(local).size, q = `path=${encodeURIComponent(remote)}${space ? `&space=${encodeURIComponent(space)}` : ''}${target ? `&${target.key}=${encodeURIComponent(target.id)}` : ''}`, tty = !quiet && process.stderr.isTTY;
 // Small single-chunk files skip the preflight GET and fall back to partial lookup only on 409.
 const resumeOffset = async () => {
  const {partial} = await api(`/api/cli/upload?${q}`);
  if (!Number.isSafeInteger(partial) || partial < 0) die(cliT('Invalid resume offset from the server', "服务器返回的续传偏移量无效"));
  if (partial > size) die(cliT(`The unfinished upload for {path} is larger than the local file. Choose a new destination or remove the stale partial file first.`, `服务器上 {path} 的未完成文件大于本地文件，请更换目标路径或先删除未完成的文件。`, {path: remote}));
  return partial;
 };
 let partial = size > CHUNK ? await resumeOffset() : 0;
 const fd = openSync(local, 'r'), buf = Buffer.alloc(Math.min(CHUNK, Math.max(1, size))), started = Date.now();
 let offset = partial, result = null, hash = partial === 0 ? createHash('sha256') : null;
 let highWater = offset, conflicts = 0;
 try {
  do {
   const n = readSync(fd, buf, 0, Math.min(CHUNK, size - offset), offset);
   if (!n && offset < size) die(cliT(`File changed while uploading: {path}. Retry with a stable file.`, `上传期间文件 {path} 有变化，请等待文件稳定后重试。`, {path: local}));
   const slice = buf.subarray(0, n);
   let fellBack = false;
   for (let i = 1; ; i++) {
    let r, d;
    try { r = await fetch(`${server()}/api/cli/upload?${q}&offset=${offset}&total=${size}`, {method: 'PUT', redirect: 'error', headers: {'accept-language': locale, authorization: `Bearer ${cfg.key}`, 'content-type': 'application/octet-stream'}, body: slice}); d = await r.json().catch(() => ({})); }
    catch (e) { if (i >= 6) die(cliT(`Upload interrupted (${e.cause?.code || e.message}); run the same command again to resume`, `上传中断（${e.cause?.code || e.message}），重新运行相同命令即可续传`)); await sleep(2000 * i); continue; }
    if (r.ok) { result = d; break; }
    if (r.status === 409) {
     offset = await resumeOffset();
     if (offset > highWater) { highWater = offset; conflicts = 0; }
     else if (++conflicts >= 3) die(cliT(`Upload made no progress for {path}. Stop other uploads to this path and retry.`, `上传 {path} 时没有进展，请停止向同一路径上传的其他任务后重试。`, {path: remote}));
     partial = offset;
     hash = null;
     fellBack = true;
     break;
    }
    if (r.status >= 500 && r.status !== 507 && i < 6) { await sleep(2000 * i); continue; }
    die(`Herald: ${d.error || r.status}`);
   }
   if (fellBack) continue;
   if (hash) hash.update(slice);
   if (result?.sha256) offset = size;
   else {
    if (!n || result?.partial !== offset + n) die(cliT(`Invalid upload acknowledgement for {path}. Retry to resume.`, `服务器对 {path} 的上传确认无效，请重试续传。`, {path: remote}));
    offset = result.partial;
    if (offset > highWater) { highWater = offset; conflicts = 0; }
   }
   if (tty) process.stderr.write(`\r\x1b[K${basename(local)}  ${human(offset)} / ${human(size)}  ${Math.round(offset / Math.max(1, size) * 100)}%  ${human((offset - partial) / Math.max(1, (Date.now() - started) / 1000))}/s`);
   // An equal-length .part still needs an empty PUT to publish it and return the digest.
  } while (!result?.sha256);
 } finally { closeSync(fd); if (tty) process.stderr.write('\r\x1b[K'); }
 const local256 = hash ? hash.digest('hex') : await sha256Of(local);
 if (result?.sha256 !== local256) die(cliT(`Checksum mismatch for {path} (local ${local256}, server ${result?.sha256}); run again to re-upload`, `文件 {path} 校验不一致（本地 ${local256}，服务器 ${result?.sha256}），请重新上传`, {path: local}));
 return {path: result.path, size, sha256: local256, resumed: partial > 0};
}
/** Local files and folders → [local, remote] pairs (folders recursively, hidden entries skipped). */
function expand(list, dir, limit = Infinity) {
 const out = [], destinations = new Set();
 const walk = (p, rel) => {
  const st = statSync(p);
  if (st.isDirectory()) {
   for (const e of readdirSync(p)) if (!e.startsWith('.')) walk(join(p, e), `${rel}/${e}`);
  } else if (st.isFile()) {
   if (out.length >= limit) die(cliT(`At most ${limit} attachments per request. Split them or send an archive.`, `每条请求最多 ${limit} 个附件，请分批上传或打包。`));
   const dest = `${dir}/${rel}`.replace(/\/+/g, '/');
   if (destinations.has(dest)) die(cliT(`Duplicate upload destination: {path}. Rename one file or attach its parent folder.`, `目标路径 {path} 重复，请先重命名文件或上传其上级目录。`, {path: rel}));
   destinations.add(dest);
   out.push([p, dest]);
  }
 };
 for (const p of list) {
  if (!existsSync(p)) die(cliT('Not found: {path}', '找不到 {path}', {path: p}));
  const before = out.length;
  walk(p, basename(realpathSync(p)));
  if (out.length === before) die(cliT(`No uploadable files in {path}`, `在 {path} 中没有找到可以上传的文件`, {path: p}));
 }
 return out;
}
const open = url => { const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
 try { spawn(cmd, process.platform === 'win32' ? ['/c', 'start', '', url] : [url], {stdio: 'ignore', detached: true}).unref(); } catch {} };
const short = id => String(id).slice(0, 8);
const when = iso => { const d = new Date(iso), p = n => String(n).padStart(2, '0'); return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const STATUS = cliT({queued: 'queued', scheduled: 'scheduled', running: 'running', complete: 'done', blocked: 'failed', cancelled: 'cancelled', awaiting_approval: 'awaiting approval', paused: 'paused'}, {queued:'排队中',scheduled:'已调度',running:'运行中',complete:'已完成',blocked:'受阻',cancelled:'已取消',awaiting_approval:'待审批',paused:'已暂停'});

const FOLLOW_STEPS = [1500, 2500, 4000, 6000];
async function follow(id, {quiet = false, timeoutMs = 0, json = false} = {}) {
 const started = Date.now();
 let last = '', dots = 0, step = 0;
 const tty = process.stderr.isTTY;
 process.on('SIGINT', () => { if (tty) process.stderr.write('\n'); console.error(cliT(`Request ${short(id)} is still running on the server. Check later with herald status ${short(id)}, or stop it with herald cancel ${short(id)}`, `请求 ${short(id)} 仍在运行，稍后用 herald status ${short(id)} 查看，或用 herald cancel ${short(id)} 停止`)); process.exit(130); });
 const deadline = timeoutMs > 0 ? started + timeoutMs : Infinity;
 let seen = 0, t;
 for (;;) {
  try {
   t = await api(`/api/cli/tasks/${encodeURIComponent(id)}`, {deadline});
  } catch (err) {
   if (err.code !== 124) throw err;
   if (json) console.log(JSON.stringify({...(t || {id, status: 'unknown'}), timedOut: true}, null, 2));
   else console.error(cliT(`Timed out waiting for ${id}. Check later: herald status ${id}`, `等待 ${id} 超时，请稍后运行 herald status ${id} 查看`));
   return 124;
  }
  const finished = ['complete', 'blocked', 'cancelled', 'paused'].includes(t.status);
  if (json && (!timeoutMs || finished)) {
   console.log(JSON.stringify(t, null, 2));
   return !timeoutMs || t.status === 'complete' ? 0 : 1;
  }
  // Progress Herald sent while working (and what it said before waiting for background work), each printed once.
  let gotMessage = false;
  for (const m of t.messages || []) if (m.id > seen) {
   seen = m.id;
   gotMessage = true;
   if (json) continue;
   if (tty) process.stderr.write('\r\x1b[K');
   console.log(`[${when(m.at)}] ${m.text}\n`);
   last = '';
  }
  if (finished) {
   if (tty && !quiet) process.stderr.write('\r\x1b[K');
   if (t.status === 'complete') console.log(t.result || cliT('(Herald returned no content)', "（Herald 未返回内容）"));
   else if (t.status === 'paused') console.log(cliT(`[paused] Check later: herald status ${t.id} or stop it: herald cancel ${t.id}`, `[已暂停] 稍后用 herald status ${t.id} 查看，或用 herald cancel ${t.id} 停止`));
   else console.log(`[${STATUS[t.status]}] ${t.error || ''}`.trim() + (t.status === 'blocked' ? cliT(`\nTo try again with the same context: herald ask -c ${t.id} "<what to do>"`, `\n沿用原上下文重试：herald ask -c ${t.id} "<请求>"`) : ''));
   return t.status === 'complete' ? 0 : 1;
  }
  const remaining = Math.max(0, deadline - Date.now());
  if (tty && !quiet) {
   const s = `${STATUS[t.status] || t.status}${t.nextWake ? cliT(` (next check by ${when(t.nextWake)})`, `（最晚 ${when(t.nextWake)} 再次检查）`) : ''} ${Math.round((Date.now() - started) / 1000)}s ${'.'.repeat(dots++ % 4)}`;
   if (s !== last) process.stderr.write('\r\x1b[K' + s); last = s;
  }
  if (gotMessage) step = 0;
  const delay = t.status === 'scheduled' ? 10000 : FOLLOW_STEPS[Math.min(step++, FOLLOW_STEPS.length - 1)];
  await sleep(Math.min(delay, remaining));
 }
}

// ---------------------------------------------------------------------------------------------
// Automatic update (always on, cannot be turned off). Every run needs a local stamp saying "update check done,
// this CLI is the latest", which the server hands out only when this exact file (by sha256) is the latest; it
// expires after an hour (the server decides). Without a valid stamp the CLI checks, installs the new version and re-runs itself.
// ---------------------------------------------------------------------------------------------

const STAMP = join(CONFIG_DIR, 'update-stamp.json');
/** The changelog as text: since a version, 'latest' (the last few), or everything (''). */
async function changelogText(since) {
 const q = since === 'latest' ? '?latest=5' : since ? `?since=${encodeURIComponent(since)}` : '';
 const r = await fetch(`${releaseServer}/cli/changelog${q}`, {headers: {accept: 'text/plain', 'accept-language': locale}, redirect: 'error'});
 if (!r.ok) throw new Error(cliT(`changelog: HTTP ${r.status}`,`无法读取更新记录，HTTP ${r.status}`));
 return await r.text();
}
async function ensureLatest() {
 const self = realpathSync(process.argv[1]);
 const sha = createHash('sha256').update(readFileSync(self)).digest('hex');
 let stamp = null; try { stamp = JSON.parse(readFileSync(STAMP, 'utf8')); } catch {}
 if (stamp?.source === releaseServer && stamp.sha === sha && Date.parse(stamp.expires) > Date.now()) return;
 let info;
 try { const r = await fetch(`${releaseServer}/cli/version?sha=${sha}`, {redirect: 'error'}); if (!r.ok) throw new Error(`HTTP ${r.status}`); info = await r.json(); }
 catch (e) { die(cliT(`Herald CLI update check failed (${e.cause?.code || e.message}); check your network and try again.`, `Herald CLI 更新检查失败（${e.cause?.code || e.message}），请检查网络后重试。`)); }
 if (info.latest) {
  mkdirSync(CONFIG_DIR, {recursive: true, mode: 0o700});
  writeFileSync(STAMP, JSON.stringify({...info.stamp, source: releaseServer}, null, 2), {mode: 0o600});
  return;
 }
 if (process.env.HERALD_JUST_UPDATED === sha) die(cliT(`Herald CLI still differs from the latest after updating; reinstall: curl -fsSL ${releaseServer}/cli/install.sh | sh`, `Herald CLI 更新后仍然版本不符，请重新安装：curl -fsSL ${releaseServer}/cli/install.sh | sh`));
 const nextVersion = info.version && info.released ? versionLabel(info.version, info.released) : info.version || cliT('the latest version','最新版本');
 console.error(cliT(`Updating Herald CLI to ${nextVersion}…`,`正在更新 Herald CLI 至 ${nextVersion}…`));
 const r = await fetch(`${releaseServer}/cli/herald`, {redirect: 'error'});
 const code = Buffer.from(await r.arrayBuffer());
 if (!r.ok || createHash('sha256').update(code).digest('hex') !== info.sha) die(cliT('The downloaded update failed verification; try again later', "下载的更新未通过校验，请稍后重试"));
 const tmp = `${self}.new-${process.pid}`;
 try { writeFileSync(tmp, code, {flag: 'wx', mode: 0o755}); chmodSync(tmp, 0o755); renameSync(tmp, self); }
 catch (e) { try { unlinkSync(tmp); } catch {} die(cliT(`Cannot write {path} ({error}); reinstall: curl -fsSL ${releaseServer}/cli/install.sh | sh`, `无法写入 {path}（{error}），请重新安装：curl -fsSL ${releaseServer}/cli/install.sh | sh`, {path: self, error: e.code || e.message})); }
 // Re-run the same command with the new version (which fetches its own stamp).
 const child = spawn(process.execPath, [self, ...process.argv.slice(2)], {stdio: 'inherit', env: {...process.env, HERALD_JUST_UPDATED: info.sha}});
 child.on('exit', (c, sig) => process.exit(sig ? 1 : c ?? 1));
 await new Promise(() => {});
}
// HERALD_HELP_DUMP=<file>: the server renders the public CLI page from the help itself (channels/cli/site.ts): no update
// check, no network; <file> holds the extension scripts of the tier to show.
const HELP_DUMP = process.env.HERALD_HELP_DUMP || '';
if (cmd !== 'logout' && !HELP_DUMP) await ensureLatest();

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------


// Every command, core and extension: commands.<name> = {help?, tier?, run(args)}; tier is the lowest account tier that
// may use it ('visitor' | 'friend' | 'owner'; default friend, owner: true = 'owner').
const commands = {};

commands.login = {tier: 'visitor', group: 'account', summary: cliT('Sign in with Feishu, or with a key the owner gave you', "使用飞书或所有者提供的密钥登录"), detail: () => [
 cliT('Usage: herald login [--key <key>]', "用法  herald login [--key <密钥>]"), '',
 cliT('  herald login                 sign in with Feishu in your browser (a new account waits for the owner\'s approval)', "  herald login                 在浏览器中使用飞书登录，新账号需等待所有者批准"),
 cliT('  herald login --key <key>     sign in with a key the owner gave you', "  herald login --key <密钥>    使用所有者提供的密钥登录")], run: async rest => {
 const o = parse(rest, {key: {names: ['--key', '-k']}, server: {names: ['--server']}});
 async function signIn(key) {
  forgetAccount();
  cfg.key = key.trim();
  const me = await api('/api/cli/me');
  Object.assign(cfg, {server: selected, keyServer: selected, id: me.id, name: me.name, role: me.role});
  save(cfg);
  console.log(cliT('Signed in as {name}', '已登录为 {name}', {name: me.name}));
 }
 if (o.key) return signIn(o.key);
 const s = await api('/api/cli/login/start', {method: 'POST', auth: false, body: {}});
 console.log(cliT(`Sign in with Feishu in your browser (opening it now):\n${s.url}\n`, `正在打开浏览器，请用飞书登录。\n${s.url}\n`));
 open(s.url);
 for (let i = 0; i < 200; i++) {
  await sleep(3000);
  const p = await api(`/api/cli/login/poll?code=${encodeURIComponent(s.code)}${s.pollSecret ? `&poll=${encodeURIComponent(s.pollSecret)}` : ''}`, {auth: false});
  if (p.status === 'done') return signIn(p.key);
  if (p.status === 'waiting') die(`${p.name}: ${p.message}`, 2);
  if (p.status === 'denied' || p.status === 'expired') die(p.message || cliT('Sign-in expired; try again', "登录已过期，请重试"));
 }
 die(cliT('Timed out waiting for sign-in; try again', "等待登录超时，请重试"));
}};
commands.logout = {tier: 'visitor', group: 'account', summary: cliT('Sign out on this computer', "退出本机账号"), run: async () => { forgetAccount(); save(cfg); console.log(cliT('Signed out', "已退出登录")); }};
// Extensions add whoami lines: whoamiParts.push(async (me, tier) => [[label, value], ...]); they may also add fields to
// the --json output by returning [[null, {field: value}]].
const whoamiParts = [];
commands.whoami = {tier: 'visitor', group: 'account', summary: cliT('Your account: tier, limits, usage today', "查看账号级别、额度与今日用量"), detail: () => [
 cliT('Usage: herald whoami [--json]', "用法  herald whoami [--json]"), '', cliT('Who you are signed in as, what your tier can use, and how much of your limits is used.', "显示当前账号、可用功能和额度使用情况。"),
 cliT('  --json   the same as JSON (for scripts and agents)', "  --json   输出 JSON，供脚本和智能体读取")], run: async rest => {
 const json = rest.includes('--json') || rest.includes('-j');
 const me = await api('/api/cli/me');
 if (me.role !== cfg.role || me.name !== cfg.name) { cfg.role = me.role; cfg.name = me.name; save(cfg); }
 const tier = tierOf(me.role) || 'visitor';
 const rows = [
  [cliT('Tier', "账号级别"), `${TIER_NAME[tier]} — ${tierCan(tier)}`],
  [cliT('Sign-in', "登录方式"), [me.feishu ? cliT('Feishu', "飞书") : null, me.keyPrefix ? cliT(`key ${me.keyPrefix}…`, `密钥 ${me.keyPrefix}…`) : null].filter(Boolean).join(' · ') || '-'],
  [cliT('Requests', "请求"), cliT(`${me.usedToday} of ${me.daily} today${me.active != null ? ` · ${me.active}${me.maxActive ? ` of ${me.maxActive}` : ''} in progress` : ''}`, `今日 ${me.usedToday} / ${me.daily} 次${me.active != null ? ' · 运行中 '+me.active+(me.maxActive?' / '+me.maxActive:'') : ''}`)]];
 const extra = {};
 const partResults = await Promise.all(whoamiParts.map(async f => { try { return await f(me, tier); } catch { return []; } }));
 for (const list of partResults) for (const [k, v] of list) { if (k === null) Object.assign(extra, v); else rows.push([k, v]); }
 if (me.workspace) rows.push([tier === 'visitor' ? cliT('Attachments', "附件") : cliT('Workspace', "工作区"), cliT(`${human(me.workspace.used)} of ${human(me.workspace.cap)}${me.workspace.fileCap ? ` (up to ${human(me.workspace.fileCap)} per file)` : ''}`, `已用 ${human(me.workspace.used)} / ${human(me.workspace.cap)}${me.workspace.fileCap ? '（单文件最多 '+human(me.workspace.fileCap)+'）' : ''}`)]);
 rows.push([cliT('Server', "服务器"), server()], ['CLI', VERSION_LABEL]);
 if (json) { console.log(JSON.stringify({...me, tier, ...extra, server: server(), cli: VERSION, cliReleased: RELEASED}, null, 2)); return; }
 console.log(`${me.name} (${me.id})`);
 for (const [k, v] of rows) console.log(`  ${k.padEnd(13)}${v}`);
 if (tier === 'visitor') console.log('\n' + visitorNote());
}};

commands.ask = {tier: 'visitor', group: 'ask', summary: cliT('Send a request and wait for the answer', "提交请求并等待答复"), detail: t => [
 cliT('Usage: herald ask "<request>" [-f file|folder]... [options]', "用法  herald ask \"<请求>\" [-f 文件|目录]... [选项]"), '',
 cliT('Sends one request and waits for the answer. Herald answers it once and does not keep tracking it.', "提交一条请求并等待答复。Herald 会在本轮处理，不会持续跟踪。"),
 cliT('The request can also come from stdin, or add - to append stdin to it.', "可从标准输入读取请求，也可用 - 将标准输入追加到请求末尾。"), '',
 cliT('Options:', "选项"),
 cliT('  -f, --file <path>       attach files or folders (50 files total, unique destination paths)', "  -f, --file <路径>       添加文件或目录，最多 50 个文件，目标路径不能重复"),
 ...only(t, 'visitor', cliT('                          up to 50 MB per file and 1 GB in total', "                          每个文件最多 50 MB，合计最多 1 GB")),
 ...at(t, 'friend', cliT('                          small files only; for large files provide an accessible download link', "                          仅限小文件，大文件请提供可直接访问的下载链接")),
 cliT('  -c, --continue [id]     continue your previous request (or the given task id)', "  -c, --continue [编号]   继续上一次请求或指定编号的任务"),
 cliT('  -t, --timeout <sec>     stop waiting after <sec> seconds and print the task id (exit 124; task keeps running)', "  -t, --timeout <秒>      超时后显示任务编号，退出码为 124，任务继续运行"),
 cliT('  --no-wait               return at once; read the answer later with herald status <id>', "  --no-wait               提交后立即返回，稍后用 herald status <编号> 查看答复"),
 // --note: kept with the request; an extension that reads it says when to give one.
 ...(cliExtras.askHelp.length ? cliExtras.askHelp.flatMap(f => f(t)) : at(t, 'friend', cliT('  --note "<task note>"    a short note describing the task (kept with the request)', "  --note \"<任务说明>\"     随请求保存一条简短说明"))),
 ...at(t, 'owner', cliT('  --space <scene>         run it in another scene (default: private)', "  --space <空间>          选择执行空间，默认为 private"),
  cliT('  --executor <name>       run it on that executor (its id, e.g. claude-code) instead of the main one', "  --executor <名称>       指定执行器 ID，例如 claude-code"),
  cliT('  --test                  a test: runs normally, but nothing from it goes into the knowledge library', "  --test                  作为测试任务执行，内容不会写入知识库")),
 '', cliT('Examples:', "示例"), cliT('  herald ask "Summarize the method in this paper" -f paper.pdf', "  herald ask \"总结这篇论文的方法\" -f paper.pdf"), cliT('  herald ask -c "Go into more detail"', "  herald ask -c \"再详细说明一下\""), cliT('  git diff | herald ask "Review this change" -', "  git diff | herald ask \"审查这次修改\" -")], run: async rest => {
 const isTaskId = v => (/^[0-9a-f]{6,36}$/i.test(v) && /[0-9]/.test(v)) || /^[0-9a-f]{8}$|^[0-9a-f]{8}-[0-9a-f-]{4,27}$/i.test(v);
 const o = parse(rest, {
  file: {names: ['-f', '--file'], multi: true},
  cont: {names: ['-c', '--continue'], optional: true, match: isTaskId},
  timeout: {names: ['-t', '--timeout']},
  nowait: {names: ['--no-wait'], bool: true},
  space: {names: ['--space']},
  executor: {names: ['--executor']},
  note: {names: ['--note', '-m']},
  test: {names: ['--test'], bool: true},
 }, {strict: true, hint: 'ask'});
 // stdin is read only when no question was given (or '-' asks for it): agents often leave stdin open.
 let prompt = o._.filter(x => x !== '-').join(' ').trim();
 if (!prompt || o._.includes('-')) { const stdin = await readStdin(); if (stdin.trim()) prompt = prompt ? `${prompt}\n\n${stdin}` : stdin; }
 if (!prompt) die(cliT('Usage: herald ask "<question>" [-f file]...', "用法  herald ask \"<问题>\" [-f 文件]..."));
 let timeoutMs = 0;
 if (o.timeout !== undefined) {
  const secs = Number(o.timeout);
  if (!Number.isFinite(secs) || secs <= 0) die(cliT('Invalid --timeout: give a positive number of seconds', "--timeout 需要填写大于零的秒数"), 2);
  timeoutMs = secs * 1000;
 }
 const contId = typeof o.cont === 'string' ? o.cont : o.cont ? cfg.lastTask : undefined;
 if (o.cont && !contId) die(cliT('No previous request to continue (or pass -c <task id>)', "没有可继续的请求，可用 -c <任务编号> 指定任务"));
 const tag = new Date().toISOString().replace(/\D/g, '').slice(2, 12) + '-' + Math.random().toString(16).slice(2, 6);
 const pairs = expand(o.file || [], `inbox/${tag}`, 50);
 let uploadSpace, previous = contId;
 if (pairs.length && (contId || o.space !== undefined || o.executor !== undefined)) {
  const plan = await api('/api/cli/ask/prepare', {method: 'POST', body: {continue: contId, space: o.space, executor: o.executor}});
  if (cfg.role === 'owner') uploadSpace = plan.space;
  previous = plan.previousId;
 }
 const uploaded = await runPool(pairs, 4, async ([local, remote]) => {
  const u = await upload(local, remote, null, {quiet: pairs.length > 1, space: uploadSpace});
  console.error(cliT(`Uploaded {path} (${human(u.size)}, sha256 ${u.sha256.slice(0, 12)}…)`, `已上传 {path}（${human(u.size)}，SHA-256 ${u.sha256.slice(0, 12)}…）`, {path: u.path}));
  return u.path;
 });
 const r = await api('/api/cli/ask', {method: 'POST', body: {prompt, uploaded, uploadSpace, continue: previous, space: o.space, executor: o.executor, note: o.note, test: o.test || undefined}});
 cfg.lastTask = r.id; save(cfg);
 if (o.nowait) { console.log(cliT(`Submitted: ${short(r.id)} (check with herald status ${short(r.id)})`, `已提交 ${short(r.id)}，用 herald status ${short(r.id)} 查看`)); return; }
 process.exitCode = await follow(r.id, {timeoutMs});
}};
commands.status = {tier: 'visitor', group: 'ask', summary: cliT('Your recent requests, or the answer to one', "查看最近请求或某项任务的答复"), detail: () => [
 cliT('Usage: herald status [id] [--json] [-t <sec>]', "用法  herald status [编号] [--json] [-t <秒>]"), '', cliT('  herald status        your recent requests with their state', "  herald status        查看最近的请求及状态"),
 cliT('  herald status <id>   wait for and print the answer to one request', "  herald status <编号> 等待并显示指定任务的答复"),
 cliT('  --json               print one JSON snapshot of the list or a single request, including its progress', "  --json               输出列表或单条请求的 JSON 快照，包含进度"),
 cliT('  --json -t <sec>      with an id, wait up to <sec> seconds for completion', "  --json -t <秒>       指定任务编号后，最多等待给定的秒数"),
 cliT('                       on timeout, print the latest snapshot with timedOut: true and exit 124', "                       超时后输出带 timedOut: true 的最新快照，退出码为 124"),
 cliT('                       the request keeps running on the server', "                       任务会在服务器上继续运行")], run: async rest => {
 const o = parse(rest, {timeout: {names: ['-t', '--timeout']}, json: {names: ['--json'], bool: true}}, {strict: true, hint: 'status'});
 let timeoutMs = 0;
 if (o.timeout !== undefined) {
  const secs = Number(o.timeout);
  if (!Number.isFinite(secs) || secs <= 0) die(cliT('Invalid --timeout: give a positive number of seconds', "--timeout 需要填写大于零的秒数"), 2);
  timeoutMs = secs * 1000;
 }
 if (o._[0]) {
  process.exitCode = await follow(o._[0], {quiet: true, timeoutMs, json: o.json});
  return;
 }
 const list = await api('/api/cli/tasks');
 if (o.json) { console.log(JSON.stringify(list, null, 2)); return; }
 if (!list.length) { console.log(cliT('No requests yet', "暂无请求")); return; }
 for (const t of list) console.log(`${short(t.id)}  ${when(t.created)}  ${(STATUS[t.status] || t.status).padEnd(9)}  ${t.title.replace(/^(?:命令行：|命令列：|CLI: )/, '').slice(0, 60)}`);
 return;
}};
commands.cancel = {tier: 'visitor', group: 'ask', summary: cliT('Stop a request you no longer need', "停止不再需要的任务"), detail: t => [
 cliT('Usage: herald cancel <id>', "用法  herald cancel <编号>"), '', cliT('Stops the request.', "停止指定请求。"), ...cliExtras.cancelHelp.flatMap(f => f(t))], run: async rest => { if (!rest[0]) die(cliT('Usage: herald cancel <id>', "用法  herald cancel <编号>")); const r = await api(`/api/cli/tasks/${encodeURIComponent(rest[0])}/cancel`, {method: 'POST', body: {}}); console.log(STATUS[r.status] || r.status); }};

const FILES_HELP = t => [
 cliT('Usage: herald files | put | get | rm ...', "用法  herald files | put | get | rm ..."), '',
 cliT('Your workspace on the Herald server: uploads, and results Herald left for you. For small files only.', "服务器工作区保存你上传的文件和 Herald 的结果，仅适合存放小文件。"), '',
 cliT('  herald files [dir] [--json]                  list (default: the top)', "  herald files [目录] [--json]                  列出文件，默认列出顶层目录"),
 cliT('  herald put <file|folder>... [-d dir] [-j N]  upload (default dir: uploads; up to 500 MB per file); resumable, SHA-256 checked', "  herald put <文件或目录>... [-d 目录] [-j N]  上传到 uploads 或指定目录，单文件最多 500 MB，可续传并校验 SHA-256"),
 ...cliExtras.putTargets.map(p => p.help),
 cliT('  herald get <path> [-o local-file] [--sha256] download (resumable: rerun to continue; --sha256 prints checksum)', "  herald get <路径> [-o 本地文件] [--sha256]   下载，重复运行可续传，加 --sha256 显示校验值"),
 cliT('  herald rm [-r] <path>...                     delete files or folders [destructive]', "  herald rm [-r] <路径>...                     删除文件或目录，无法撤销"), '',
 ...(cliExtras.filesHelp.length ? cliExtras.filesHelp : [cliT('For large files, provide an accessible download link.', "大文件可提供可访问的下载链接。")])];
commands.files = {group: 'files', summary: cliT('List your workspace (uploads, results from Herald)', "列出工作区中的上传文件和结果"), detail: FILES_HELP, run: async rest => {
 const o = parse(rest, {json: {names: ['--json'], bool: true}}, {strict: true, hint: 'files'});
 const list = await api(`/api/cli/files?path=${encodeURIComponent(o._[0] || '')}`);
 if (!Array.isArray(list)) die(cliT('That is a file; download it with herald get', "这是文件，请用 herald get 下载"));
 if (o.json) { console.log(JSON.stringify(list, null, 2)); return; }
 if (!list.length) console.log(cliT('(empty)', "（空）"));
 for (const f of list) console.log(`${when(f.modified)}  ${f.size == null ? '       -' : String(f.size).padStart(8)}  ${f.name}`);
 return;
}};
commands.put = {group: 'files', summary: cliT('Upload files to your workspace', "上传文件到工作区"), see: 'files', run: async rest => {
 const o = parse(rest, {dir: {names: ['-d', '--dir']}, jobs: {names: ['-j', '--jobs']}, ...Object.fromEntries(cliExtras.putTargets.map(p => [p.key, {names: p.names}]))}, {strict: true, hint: 'files'});
 if (!o._.length) die(cliT(`Usage: herald put <file-or-folder>... [-d dir] [-j N]${cliExtras.putTargets.map(p => ' ' + p.usage).join('')}`, `用法  herald put <文件或目录>... [-d 目录] [-j N]${cliExtras.putTargets.map(p=>' '+p.usage).join('')}`));
 // An extension's upload target: the destination is an absolute path there.
 const target = cliExtras.putTargets.find(p => o[p.key]);
 const dir = target ? '/' + (o.dir || target.defaultDir).replace(/^\/+|\/+$/g, '') : (o.dir || 'uploads').replace(/^\/?(workspace\/?)?/, '').replace(/\/+$/, '');
 const pairs = expand(o._, dir);
 const jobs = Math.max(1, Math.min(8, Number(o.jobs) || 4));
 const results = pairs.length > 1
  ? await runPool(pairs, jobs, ([local, remote]) => upload(local, remote, target ? {key: target.key, id: o[target.key]} : null, {quiet: true}))
  : await Promise.all(pairs.map(([local, remote]) => upload(local, remote, target ? {key: target.key, id: o[target.key]} : null)));
 for (const u of results) console.log(`${u.path}  ${human(u.size)}  sha256 ${u.sha256}${u.resumed ? cliT('  (resumed)', "  （已续传）") : ''}`);
 return;
}};
commands.rm = {group: 'files', summary: cliT('Delete workspace files [destructive]', "删除工作区文件，无法撤销"), see: 'files', run: async rest => {
 const o = parse(rest, {rec: {names: ['-r', '-rf', '--recursive'], bool: true}}, {strict: true, hint: 'files'});
 if (!o._.length) die(cliT('Usage: herald rm [-r] <path>...', "用法  herald rm [-r] <路径>..."));
 for (const p of o._) { const r = await api(`/api/cli/files?path=${encodeURIComponent(p)}${o.rec ? '&recursive=1' : ''}`, {method: 'DELETE'}); console.log(cliT('Removed {name}', '已删除 {name}', {name: r.removed})); }
 return;
}};
commands.get = {group: 'files', summary: cliT('Download a workspace file (resumable)', "下载工作区文件，支持续传"), see: 'files', run: async rest => {
 const o = parse(rest, {out: {names: ['-o', '--output']}, sha: {names: ['--sha256'], bool: true}}, {strict: true, hint: 'files'});
 if (!o._[0]) die(cliT('Usage: herald get <path> [-o local-file] [--sha256]', "用法  herald get <路径> [-o 本地文件] [--sha256]"));
 const out = o.out || basename(o._[0]), part = out + '.part';
 // Keep only opaque identifiers in the private config directory. A filename alone cannot identify a download.
 const hash = value => createHash('sha256').update(value).digest('hex');
 const meta = join(CONFIG_DIR, 'download-' + hash(resolve(part)) + '.json');
 const sourceOf = st => hash(JSON.stringify([server(), cfg.id, o._[0], String(st.dev), String(st.ino), String(st.birthtimeNs)]));
 const strongTag = tag => typeof tag === 'string' && /^"[a-f0-9]{64}"$/.test(tag);
 const local = lstatSync(part, {bigint:true, throwIfNoEntry:false});
 let saved;
 if (local?.isFile()) {
  try { saved = JSON.parse(readFileSync(meta, 'utf8')); } catch {}
 }
 const have = saved && saved.source === sourceOf(local) && strongTag(saved.etag)
  && Number.isSafeInteger(saved.total) && local.size < saved.total ? Number(local.size) : 0;
 const headers = {'accept-language': locale, 'accept-encoding':'identity', authorization: `Bearer ${cfg.key}`,
  ...(have ? {range: `bytes=${have}-`, 'if-range':saved.etag} : {})};
 let r; for (let i = 1; ; i++) { try { r = await fetch(`${server()}/api/cli/files?path=${encodeURIComponent(o._[0])}`, {headers, redirect: 'error'}); break; } catch (e) { if (i >= 5) die(cliT(`Cannot reach Herald: ${e.cause?.code || e.message}`, `无法访问 Herald，${e.cause?.code || e.message}`)); await sleep(2000 * i); } }
 if (!r.ok) { const d = await r.json().catch(() => ({})); die(`Herald: ${d.error || r.status}`); }
 if ((r.headers.get('content-type') || '').includes('json')) die(cliT('That is a directory; list it with herald files', "这是目录，请用 herald files 列出内容"));
 const resumed = r.status === 206, etag = r.headers.get('etag'), length = r.headers.get('content-length');
 const total = resumed ? saved?.total : length === null ? null : Number(length);
 const invalid = () => die(cliT('Invalid download response. The output file was left unchanged.', '下载响应无效，原目标文件未更改。'));
 const range = r.headers.get('content-range');
 if (resumed) {
  if (!have || etag !== saved.etag || range !== `bytes ${have}-${total-1}/${total}`) invalid();
  if (length !== null && Number(length) !== total - have) invalid();
 } else {
  if (r.status !== 200 || range || (total !== null && (!Number.isSafeInteger(total) || total < 0))) invalid();
  if (local) unlinkSync(part);
 }
 const fd = openSync(part, resumed ? 'a' : 'wx', 0o600);
 const st = fstatSync(fd, {bigint:true}), source = sourceOf(st);
 if (resumed && (source !== saved.source || Number(st.size) !== have)) invalid();
 if (!resumed && strongTag(etag) && total !== null) writeFileSync(meta, JSON.stringify({source,etag,total}), {mode:0o600});
 let got = resumed ? have : 0; const tty = process.stderr.isTTY, body = Readable.fromWeb(r.body);
 body.on('data', d => { got += d.length; if (tty) process.stderr.write(`\r\x1b[K${basename(out)}  ${human(got)} / ${human(total)}`); });
 try { await pipeline(body, createWriteStream(part, {fd})); }
 catch (e) { if (tty) process.stderr.write('\n'); die(cliT(`Download interrupted (${e.code || e.message}); run the same command again to resume`, `下载中断（${e.code || e.message}），重新运行相同命令即可续传`)); }
 if (tty) process.stderr.write('\r\x1b[K');
 const done = lstatSync(part, {bigint:true});
 if (sourceOf(done) !== source || Number(done.size) !== got || (total !== null && got !== total)) invalid();
 renameSync(part, out);
 try { unlinkSync(meta); } catch {}
 const digest = o.sha ? `  sha256 ${await sha256Of(out)}` : '';
 console.log(cliT(`Saved: {path} (${human(statSync(out).size)}${resumed ? ', resumed' : ''})${digest}`, `已保存 {path}（${human(statSync(out).size)}${resumed?'，已续传':''}）${digest}`, {path: out}));
 return;
}};

/** Usage flags contributed by account-management extensions. */
const adminUsage = () => cliExtras.adminOptions.map(a => ' ' + a.usage).join('');
commands.admin = {owner: true, group: 'account', summary: cliT('Accounts, tiers and keys', "管理账号、级别和密钥"), detail: () => [
 cliT('Usage: herald admin <users|add|approve|set|revoke|key|unkey> ...', '用法  herald admin <users|add|approve|set|revoke|key|unkey> ...'), '',
 cliT(`Tiers: owner (everything) · friend (${tierCan('friend', 'asks')}) · visitor (asks only, small attachments)`, `级别  所有者（全部权限） · 成员（${tierCan('friend')}） · 访客（仅限提问和小文件附件）`), '',
 cliT('  herald admin users                                   every account with its tier, status and limits', "  herald admin users                                   查看账号、级别、状态与额度"),
 cliT(`  herald admin add <name> [--role friend|visitor]${adminUsage()} [--daily N]   new account and key (default: friend)`, `  herald admin add <名称> [--role friend|visitor]${adminUsage()} [--daily N]   创建账号和密钥，默认为成员`),
 cliT(`  herald admin approve <user> [--role ...]${adminUsage()} [--daily N]           Feishu sign-ups wait as visitors`, `  herald admin approve <用户> [--role ...]${adminUsage()} [--daily N]           批准飞书注册申请，默认为访客`),
 cliT(`  herald admin set <user> [--role ...]${adminUsage()} [--daily N] [--note text]`,`  herald admin set <用户> [--role ...]${adminUsage()} [--daily N] [--note 说明]`),
 cliT('  herald admin revoke <user>                           disable the account and all its keys [destructive]', "  herald admin revoke <用户>                           停用账号及全部密钥，无法撤销"),
 cliT('  herald admin key <user> [--label label]  |  herald admin unkey <key-prefix>', '  herald admin key <用户> [--label 标签]  |  herald admin unkey <密钥前缀>'), '',
 ...cliExtras.adminOptions.map(a => a.help),
 cliT('  --daily N   requests per day (default 100 for members, 20 for visitors)', "  --daily N   每日请求上限，成员默认 100 次，访客默认 20 次")], run: async rest => {
 const [sub, ...args] = rest;
 const num = v => v === undefined ? undefined : Number(v);
 const o = parse(args, {...Object.fromEntries(cliExtras.adminOptions.map(a => [a.key, {names: a.names}])), daily: {names: ['--daily']}, note: {names: ['--note']}, label: {names: ['--label']}, role: {names: ['--role']}});
 const extra = () => Object.fromEntries(cliExtras.adminOptions.map(a => [a.key, num(o[a.key])]));
 if (o.role !== undefined && !['friend', 'visitor'].includes(o.role)) die(cliT('--role is friend or visitor', "--role 只能是 friend 或 visitor"));
 const user = o._[0];
 if (sub === 'users') {
  const list = await api('/api/cli/admin/users');
  for (const u of list) console.log(`${u.id.padEnd(10)} ${u.name.padEnd(12)} ${(TIER_NAME[tierOf(u.role)] || u.role).padEnd(7)} ${accountStatus(u.role === 'owner' ? 'active' : u.status).padEnd(7)}${cliExtras.adminOptions.map(a => '  ' + a.column(u)).join('')}  ${u.daily}${cliT('/day',' 次/天')}  ${u.feishu ? cliT('feishu','飞书') : cliT('key','密钥')}  ${cliT('keys','密钥前缀')}: ${u.keys.map(k => k.prefix).join(',') || '-'}${u.note ? '  ' + u.note : ''}`);
 } else if (sub === 'add') {
  if (!user) die(cliT(`Usage: herald admin add <name> [--role friend|visitor]${adminUsage()} [--daily requests/day]`, `用法  herald admin add <名称> [--role friend|visitor]${adminUsage()} [--daily 次数]`));
  const r = await api('/api/cli/admin/users', {method: 'POST', body: {name: user, role: o.role, ...extra(), daily: num(o.daily), note: o.note}});
  console.log(cliT(`Created {name} ({id}, ${o.role || 'friend'}). Send them these two lines (the key is shown only once):\n\ncurl -fsSL ${server()}/cli/install.sh | sh\nherald login --key {key}`, `已创建 {name}（{id}，${TIER_NAME[o.role || 'friend']}），请将下列两行发给对方，密钥仅显示一次。\n\ncurl -fsSL ${server()}/cli/install.sh | sh\nherald login --key {key}`, {name: r.name, id: r.id, key: r.key}));
 } else if (sub === 'approve' || sub === 'set') {
  if (!user) die(cliT(`Usage: herald admin ${sub} <user> [--role friend|visitor]${adminUsage()} [--daily N]`, `用法  herald admin ${sub} <用户> [--role friend|visitor]${adminUsage()} [--daily N]`));
  const r = await api(`/api/cli/admin/users/${encodeURIComponent(user)}`, {method: 'PATCH', body: {status: sub === 'approve' ? 'active' : undefined, role: o.role, ...extra(), daily: num(o.daily), note: o.note}});
  console.log(`${r.id}: ${accountStatus(r.status)}, ${TIER_NAME[tierOf(r.role)] || r.role}${sub === 'approve' ? cliT(' (they just run herald login again)','（请对方重新运行 herald login）') : ''}`);
 } else if (sub === 'revoke') {
  if (!user) die(cliT('Usage: herald admin revoke <user>', '用法  herald admin revoke <用户>'));
  const r = await api(`/api/cli/admin/users/${encodeURIComponent(user)}`, {method: 'PATCH', body: {status: 'revoked'}});
  console.log(cliT(`${r.id}: revoked, all keys invalidated`, `账号 ${r.id} 已停用，所有密钥已作废`));
 } else if (sub === 'key') {
  if (!user) die(cliT('Usage: herald admin key <user> [--label label]', '用法  herald admin key <用户> [--label 标签]'));
  const r = await api('/api/cli/admin/keys', {method: 'POST', body: {user, label: o.label}});
  console.log(cliT(`New key for {name} (shown only once): {key}`, `用户 {name} 的新密钥（仅显示一次） {key}`, {name: r.user, key: r.key}));
 } else if (sub === 'unkey') {
  if (!user) die(cliT('Usage: herald admin unkey <key-prefix>', '用法  herald admin unkey <密钥前缀>'));
  const r = await api(`/api/cli/admin/keys/${encodeURIComponent(user)}`, {method: 'DELETE'});
  console.log(r.deleted ? cliT('Key invalidated', "密钥已作废") : cliT('No such key', "找不到这把密钥"));
 } else die(cliT('Admin commands: users, add, approve, set, revoke, key, unkey', "管理命令包含 users、add、approve、set、revoke、key、unkey"));
 return;
}};

commands.secret = {owner: true, group: 'account', summary: cliT('API keys Herald keeps (sealed) for its extensions', "管理供扩展使用的加密 API 密钥"), detail: () => [
 cliT('Usage: pbpaste | herald secret set <name> [field]   store or replace (value from stdin)', "用法  pbpaste | herald secret set <名称> [字段]  从标准输入保存或替换密钥"), cliT('       herald secret list                   names and fields', "      herald secret list                   查看密钥名称和字段"), cliT('       herald secret rm <name>', '      herald secret rm <名称>')], run: async rest => {
 const [sub = 'list', name, field] = rest;
 if (sub === 'list') { const l = await api('/api/cli/secrets'); for (const s of l) console.log(`${s.name.padEnd(20)} ${s.fields.map(f => `${f.key}${f.saved ? '' : cliT(' (empty)', " （空）")}`).join(', ')}`); if (!l.length) console.log(cliT('No secrets stored', "尚未保存密钥")); return; }
 if (!name || !['set', 'rm'].includes(sub)) die(cliT('Usage: pbpaste | herald secret set <name>  |  herald secret list  |  herald secret rm <name>', '用法  pbpaste | herald secret set <名称>  |  herald secret list  |  herald secret rm <名称>'));
 if (sub === 'rm') { await api(`/api/cli/secrets/${encodeURIComponent(name)}`, {method: 'DELETE'}); console.log(cliT('Removed {name}', '已删除 {name}', {name})); return; }
 const value = (await readStdin()).trim();
 if (!value) die(cliT('Nothing on stdin. Copy the key, then: pbpaste | herald secret set ', "标准输入为空。复制密钥后运行 pbpaste | herald secret set ") + name);
 const r = await api('/api/cli/secrets', {method: 'POST', body: {name, field, value}});
 console.log(cliT(`Stored {name}${r.missing.length ? ` (still empty: {missing})` : ''}`, `已保存 {name}${r.missing.length?'（尚未填写 {missing}）':''}`, {name: r.name, missing: r.missing.join(cliT(', ', '、'))}));
}};
commands.version = {tier: 'visitor', group: 'account', summary: cliT('CLI version and release date', "查看 CLI 版本与发布日期"), run: async () => console.log(VERSION_LABEL)};
commands.changelog = {tier: 'visitor', group: 'account', summary: cliT('What changed in each CLI release', "查看各版本更新内容"), detail: () => [
 cliT('Usage: herald changelog [--all]', "用法  herald changelog [--all]"), '', cliT('The latest releases (all of them with --all). Also on the web: ', "默认显示最近的版本，加 --all 查看完整记录。也可访问 ") + releaseServer + '/cli'],
 run: async rest => { console.log(await changelogText(rest.includes('--all') ? '' : 'latest')); }};
commands.help = {tier: 'visitor', group: 'account', summary: cliT('This index; herald help <command> for one command', "显示帮助目录，用 herald help <命令> 查看详情"), run: async rest => {
 // Help shows what this account's tier can use; the owner may have changed the tier since sign-in, so ask again.
 if (!rest[0]) { console.log(helpText(cfg.role)); return; }
 const h = commandHelp(rest[0], cfg.role);
 if (h) { console.log(h); return; }
 const s = suggest(rest[0]); die(cliT(`No help for {cmd}.${s ? ` Did you mean ${s}?` : ''} Run herald help for every command.`, `没有 {cmd} 的帮助。${s ? '你要查的是 '+s+' 吗？' : ''}用 herald help 查看全部命令。`, {cmd: rest[0]}), 2);
}};

const ALIASES = {'--version': 'version', '-v': 'version', '--help': 'help', '-h': 'help'};
const chosen = cmd === undefined ? 'help' : ALIASES[cmd] || cmd;

async function loadClient() {
 // Login, logout, version and changelog must work without fetching extension scripts.
 if (!cfg.key || ['login', 'logout', 'version', 'changelog'].includes(chosen)) return;
 const trusted = selected === releaseServer;
 let me;
 let cached = null;
 const keyHash = trusted ? createHash('sha256').update(cfg.key).digest('hex') : '';
 if (trusted) {
  try {
   const c = JSON.parse(readFileSync(CLIENT_CACHE, 'utf8'));
   if (c?.keyHash === keyHash && c?.server === selected && c?.etag && c?.me) cached = c;
  } catch {}
 }
 try {
  if (trusted) {
   const res = await api('/api/cli/client', {
    throws: true,
    allow304: !!cached,
    returnMeta: true,
    headers: cached ? {'if-none-match': cached.etag} : undefined,
   });
   if (res.status === 304 && cached) {
    me = cached.me;
   } else {
    me = res.data;
    if (res.etag) {
     try {
      mkdirSync(CONFIG_DIR, {recursive: true, mode: 0o700});
      writeFileSync(CLIENT_CACHE, JSON.stringify({keyHash, server: selected, etag: res.etag, me}), {mode: 0o600});
     } catch {}
    }
   }
  } else {
   me = await api('/api/cli/me', {throws: true});
  }
 } catch (error) {
  // Forget the key only when Herald itself says it is gone (a gateway page or a pending account keeps it).
  if (error.fromHerald && (error.code === 401 || error.code === 403 && /disabled|已停用/i.test(error.message))) {
   forgetAccount();
   save(cfg);
   if (chosen === 'help') return;
  }
  die(error.message, error.code === 401 ? 3 : 1);
 }
 if (cfg.id && cfg.id !== me.id) { delete cfg.lastTask; delete cfg.cursors; }
 if (cfg.id !== me.id || cfg.role !== me.role || cfg.name !== me.name || !cfg.keyServer) {
  Object.assign(cfg, {id: me.id, role: me.role, name: me.name, keyServer: selected});
  save(cfg);
 }
 if (!trusted || !me.scripts?.length) return;
 const context = {locale, cliT, commands, helpTopics, cliExtras, whoamiParts, api, die, parse, human, sha256Of, upload, follow, server, cfg, sleep,
  save, readStdin, short, when, at, only, join, basename, readFileSync, writeFileSync, existsSync, statSync, mkdirSync,
  createHash, spawn, unlinkSync, createWriteStream, renameSync, Readable, pipeline};
 // Approved deployment extensions run with the same local rights as the installed CLI, in memory for this command.
 const regs = await Promise.all(me.scripts.map(async script => {
  const module = 'export default function register({' + Object.keys(context).join(',') + '}) {\n' + script + '\n}';
  const {default: register} = await import('data:text/javascript;base64,' + Buffer.from(module).toString('base64'));
  return register;
 }));
 for (const register of regs) register(context);
}
if (HELP_DUMP) {
 // The page shows a CLI member's view: their extension scripts, registered as loadClient would, then every help text.
 const scripts = JSON.parse(readFileSync(HELP_DUMP, 'utf8'));
 const context = {locale, cliT, commands, helpTopics, cliExtras, whoamiParts, api, die, parse, human, sha256Of, upload, follow, server, cfg, sleep,
  save, readStdin, short, when, at, only, join, basename, readFileSync, writeFileSync, existsSync, statSync, mkdirSync,
  createHash, spawn, unlinkSync, createWriteStream, renameSync, Readable, pipeline};
 for (const script of scripts) {
  const module = 'export default function register({' + Object.keys(context).join(',') + '}) {\n' + script + '\n}';
  (await import('data:text/javascript;base64,' + Buffer.from(module).toString('base64'))).default(context);
 }
 const tier = 'friend', list = Object.entries(commands).filter(([, c]) => !c.hidden && visible(c, tier) && (c.group || c.help || c.summary));
 const groups = groupList().map(([g, title]) => ({title, commands: list.filter(([, c]) => (c.group || 'more') === g)
  .sort(([, x], [, y]) => (x.order || 0) - (y.order || 0)).map(([name, c]) => ({name, summary: summaryOf(c), help: commandHelp(name, tier)}))})).filter(g => g.commands.length);
 const topics = Object.entries(helpTopics).filter(([, t]) => rank(tier) >= rank(t.tier || 'visitor')).map(([name, t]) => ({name, summary: t.summary, help: commandHelp(name, tier)}));
 console.log(JSON.stringify({version: VERSION, released: RELEASED, zone: RELEASE_ZONE, tagline: cliExtras.taglines, examples: cliExtras.examples, groups, topics}));
 process.exit(0);
}
await loadClient();
// After an update: what changed since the version this computer last ran (nothing the first time; then once per update).
if (!['logout', 'changelog'].includes(chosen) && cfg.seenVersion !== VERSION) {
 const from = cfg.seenVersion;
 cfg.seenVersion = VERSION; save(cfg);
 if (from) { const t = await changelogText(from).catch(() => ''); if (t.trim()) console.error(t.trim() + '\n'); }
}
if (!Object.hasOwn(commands, chosen)) {
 if (cfg.key && selected !== releaseServer) die(cliT('Extension commands require a CLI installed from the selected server.', "要使用扩展命令，请从当前服务器安装 CLI。"), 2);
 const g = suggest(cmd); die(cliT(`Unknown command: {cmd}${g ? `. Did you mean herald ${g}?` : ''}\nRun herald help for every command.`, `未知命令 {cmd}。${g?'你要运行 herald '+g+' 吗？':''}\n用 herald help 查看全部命令。`, {cmd}), 2); }
// herald <command> --help: the command's help page. (An extension command may still pass --help on to its server.)
if (chosen !== 'help' && (rest[0] === '--help' || rest[0] === '-h')) { console.log(commandHelp(chosen, cfg.role)); process.exit(0); }
const need = commandTier(commands[chosen]);
if (cfg.key && rank(tierOf(cfg.role)) < rank(need)) {
 die(cliT(`herald ${chosen} needs a${need === 'owner' ? 'n owner' : ' member'} account; yours is ${TIER_NAME[tierOf(cfg.role)] || 'unknown'}${need === 'friend' ? ' (ask the owner to upgrade it)' : ''}. See herald help.`, `herald ${chosen} 需要${TIER_NAME[need]}账号，你当前的级别是${TIER_NAME[tierOf(cfg.role)] || '未知'}。详情见 herald help。`), 2);
}
await commands[chosen].run(rest);
