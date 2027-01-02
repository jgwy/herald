import {t as tr} from '../i18n/server.ts';
// Settings registry for owner_config action=settings. Each entry: description, validator, getter, setter.
// Credentials, connections, isolation and hard safety rules are deliberately not exposed here.
import {event, getSetting, setSetting, collabSettings} from '../store.ts';
import {saveCollabSettings} from '../conversation/collab.ts';
import {hasCollabSetting} from '../conversation/cache-ttl.ts';
import {harnessOf, harnessOrder, harnessSettings, mainHarness, setHarnessOrder} from '../harness.ts';
import {extensionSettings} from '../extensions.ts';
import {AGENT, TZ_LABEL} from '../profile.mjs';

const fail = (m: string, c = 400) => Object.assign(new Error(m), {statusCode: c});

export type Setting = {desc: string, check: (v: any) => any, get: () => any, set: (v: any) => void};
const int = (lo: number, hi: number) => (v: any) => {
 const n = Number(v);
 if (!Number.isInteger(n) || n < lo || n > hi) throw fail(tr("Enter an integer between {lo} and {hi}.", "要是 {lo}–{hi} 的整数", {lo, hi}));
 return n;
};
const oneOf = (...xs: string[]) => (v: any) => {
 if (!xs.includes(String(v))) throw fail(tr("Choose one of {first}.", "只能是 {first}", {first: xs.join(' / ')}));
 return String(v);
};
const bool = (v: any) => {
 if (v === true || v === 'true' || v === '开' || v === '開' || v === 'on') return true;
 if (v === false || v === 'false' || v === '关' || v === '關' || v === 'off') return false;
 throw fail(tr("Enter true or false.", "要是 true 或 false"));
};
const collab = (k: string, description: () => string, check: (v: any) => any): [string, Setting] => [
 `collab.${k}`,
 {get desc() { return description(); }, check, get: () => (collabSettings() as any)[k], set: v => saveCollabSettings({[k]: v})},
];
const effort = oneOf('low', 'medium', 'high', 'xhigh', 'max');
// A Feishu emoji code (GLANCE, OK, THUMBSUP…).
const emojiCode = (v: any) => {
 if (!/^[A-Za-z_]{2,40}$/.test(String(v))) throw fail(tr("Enter a Feishu emoji code such as GLANCE, OK or THUMBSUP.", "飞书表情代码，如 GLANCE、OK、THUMBSUP"));
 return String(v);
};
const aliasList = (v: any) => {
 const a = Array.isArray(v) ? v : String(v).split(/[,，、\s]+/);
 const x = a.map(String).map(s => s.trim()).filter(Boolean);
 if (!x.length || x.length > 20) throw fail(tr("Provide 1–20 aliases.", "1–20 个称呼"));
 return x;
};
const ownerAliasList = (v: any) => {
 const a = typeof v === 'string' ? JSON.parse(v) : v;
 if (!Array.isArray(a) || a.length > 10) throw fail(tr("Provide up to 10 {platform, senderId} entries.", "列表，最多 10 项；每项 {platform, senderId}"));
 return a.map((x: any) => {
  if (!x || typeof x !== 'object' || !String(x.senderId || '').trim()) throw fail(tr("Each entry needs a senderId.", "每项要有 senderId"));
  return {platform: String(x.platform || 'feishu'), ...(x.appId ? {appId: String(x.appId)} : {}), senderId: String(x.senderId).trim()};
 });
};
const briefTime = (v: any) => {
 if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v))) throw fail(tr("Use HH:MM.", "格式 HH:MM"));
 return String(v);
};
const mainExecutor = (v: any) => {
 const id = String(v);
 if (!harnessOf(id)) throw fail(tr("Choose one of {first}.", "只能是 {first}", {first: harnessOrder().join(' / ')}));
 if (!harnessOf(id)!.ready().ok) throw fail(tr("{first} is not ready.", "{first} 还不能用", {first: harnessOf(id)!.label}));
 return id;
};
const executorOrder = (v: any) => {
 const a = (Array.isArray(v) ? v : String(v).split(/[,，\s→>]+/)).map(String).filter(Boolean);
 if (!a.length || a.some(x => !harnessOf(x))) throw fail(tr("Choose values from {first}.", "列表里只能有 {first}", {first: harnessOrder().join(' / ')}));
 return a;
};

export const SETTINGS: Record<string, Setting> = Object.fromEntries([
 collab('workEffort', () => tr("Reasoning effort for work tasks", "工作任务的思考强度"), effort),
 collab('maxParallel', () => tr("Maximum concurrent tasks", "同时运行的任务数上限"), int(1, 6)),
 collab('maxOutputTokens', () => tr("Maximum output tokens per response", "单次答复的最大输出 token"), int(1000, 32000)),
 collab('botRepliesPerHour', () => tr("Hourly bot replies per group. Each full $2 of run cost counts as an extra reply.", "每个群每小时最多回复其他机器人几次（一次运行花费每满 2 美元多算一次）"), int(0, 60)),
 collab('contextMessages', () => tr("Recent chat messages included with each request", "每条消息带上的最近聊天条数"), int(5, 80)),
 collab('rotateTokens', () => tr("Rotate context above this token count and retain a handoff", "会话上下文超过多少 token 就换新会话（保留交接）"), int(40000, 900000)),
 collab('pollSeconds', () => tr("Group message check interval in seconds", "群消息巡检间隔（秒）"), int(30, 1800)),
 collab('compactMinutes', () => tr("Idle minutes before context compaction (0 to disable)", "会话闲置多少分钟后压缩（0 关闭）"), int(0, 58)),
 collab('compactMinTokens', () => tr("Minimum session tokens for compaction", "会话至少多少 token 才压缩"), int(5000, 500000)),
 collab('episodeMinutes', () => tr("Minimum minutes before rotating a large chat after its cache expires", "大对话缓存失效后，轮换前至少需闲置的分钟数"), int(1, 1440)),
 collab('implicitReplies', () => tr("Allow listening replies without a mention", "没被 @ 时是否也可以接话（旁听）"), bool),
 collab('ambientMinutes', () => tr("Minimum minutes between grouped listening turns per chat when {AGENT} is not mentioned (0 to disable)", "没人提到 {AGENT} 时，同一个群至少隔几分钟合并旁听一次（0 关闭）", {AGENT}), int(0, 240)),
 collab('ambientDailyMax', () => tr("Daily grouped listening limit per chat", "每个群每天最多合并旁听几次"), int(0, 200)),
 collab('ackEmoji', () => tr("Feishu emoji code for starting work", "接手任务时点的表情（飞书表情代码）"), emojiCode),
 collab('okEmoji', () => tr("Feishu emoji code for acknowledgements", "对「收到/好的」这类确认点的表情（飞书表情代码）"), emojiCode),
 collab('socialEmoji', () => tr("Feishu emoji code for greetings, thanks and praise", "对问候、感谢、夸奖点的表情（飞书表情代码）"), emojiCode),
 collab('aliases', () => tr("Aliases used to address {AGENT} in groups", "群里哪些称呼算在叫 {AGENT}（列表）", {AGENT}), aliasList),
 ['preferences.briefTime', {
  get desc() { return tr("Daily briefing time ({TZ_LABEL} HH:MM)", "每日简报时间（{TZ_LABEL} HH:MM）", {TZ_LABEL}); }, check: briefTime,
  get: () => getSetting('preferences', {})?.briefTime, set: v => setSetting('preferences', {...getSetting('preferences', {}), briefTime: v}),
 }],
 ['preferences.dashboardCompleteNotice', {
  get desc() { return tr("Send a private IM notice when a dashboard task completes", "网页看板/接口发起的任务完成后是否私聊提醒"); }, check: bool,
  get: () => getSetting('preferences', {})?.dashboardCompleteNotice !== false,
  set: v => setSetting('preferences', {...getSetting('preferences', {}), dashboardCompleteNotice: v}),
 }],
 ['ownerAliases', {
  get desc() { return tr("Accounts permitted to request personal details in groups ({platform, senderId}). Only the owner can edit this list.", "群里被当作本人一样放行个人资料查询的人（列表，{platform, senderId}）；只有本人能改"); },
  check: ownerAliasList, get: () => getSetting('ownerAliases', []), set: v => setSetting('ownerAliases', v),
 }],
 ['ownerDirectGithub', {
  get desc() { return tr("Allow direct GitHub merges, CI edits and default branch commits for owner requests. Invitations and publication still require approval. Only the owner can change this setting.", "本人发起的工作任务中，GitHub 合并 PR / 改 CI / 提交默认分支是否直接执行（默认开启；邀请协作者和公开仓库仍需逐项批准）；只有本人能改"); },
  check: bool, get: () => getSetting('ownerDirectGithub', true) !== false, set: v => setSetting('ownerDirectGithub', v),
 }],
 ['executor.main', {
  get desc() { return tr("Main harness for new tasks. Ongoing tasks keep their harness.", "主执行器：新任务由谁执行（执行器顺序里的第一个）；已开始的任务留在原执行器"); }, check: mainExecutor,
  get: () => mainHarness(), set: v => setHarnessOrder([v, ...harnessOrder().filter(x => x !== v)]),
 }],
 ['executor.order', {
  get desc() { return tr("Harness order for new tasks and automatic failover", "执行器顺序：第一个可用的执行新任务，它不可用（额度用完、模型服务故障、误拦）时依次由后面的接手（列表）"); }, check: executorOrder,
  get: () => harnessOrder(), set: v => setHarnessOrder(v),
 }],
] as [string, Setting][]);

const settingsHelp = () => tr("Use action=friend for CLI accounts, action=executor for harnesses, and rule_add for rules. Credentials, connections and access controls cannot be changed with these settings.", "成员账号（action=friend）、执行器（action=executor）、规则（rule_add）有各自的操作；凭据、连接和安全底线（不删东西、他人高危操作要批准、跨公司保密）不能通过对话修改");

export function settingsAction(_w: any, b: any, by = tr("Owner", "本人")) {
 // Extensions add their own keys (extensions.ts); a core key is never replaced.
 // Extension budget keys sit after the brief time, the others at the end (the order settings were always listed in).
 const ext = Object.entries({...harnessSettings(), ...extensionSettings()}).filter(([k]) => !SETTINGS[k]);
 const core = Object.entries(SETTINGS).filter(([key]) => !key.startsWith('collab.') || hasCollabSetting(key.slice(7)));
 const at = core.findIndex(([k]) => k === 'preferences.briefTime') + 1;
 const settings: Record<string, Setting> = Object.fromEntries([
  ...core.slice(0, at),
  ...ext.filter(([k]) => k.startsWith('budgets.')),
  ...core.slice(at),
  ...ext.filter(([k]) => !k.startsWith('budgets.')),
 ]);
 const all = () => Object.fromEntries(Object.entries(settings).map(([k, s]) => [k, {value: s.get(), desc: s.desc}]));
 if (!b.key) return {settings: all(), also: settingsHelp()};
 const key = String(b.key), s = settings[key];
 if (!s) throw fail(tr("Unknown setting {key}. Available settings: {second}", "没有这个设置：{key}。可改的有：{second}", {key, second: Object.keys(settings).join('、')}), 404);
 if (b.value === undefined) return {key, value: s.get(), desc: s.desc};
 const before = s.get(), value = s.check(b.value);
 s.set(value);
 event('config', tr("{by} changed {key} from {third} to {fourth}.", "{by}在对话里修改设置 {key}：{third} → {fourth}", {by, key, third: JSON.stringify(before), fourth: JSON.stringify(value)}));
 return {ok: true, key, before, after: s.get()};
}
