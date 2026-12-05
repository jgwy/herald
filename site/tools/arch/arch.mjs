// Generates architecture.svg (light), architecture-dark.svg and their Chinese variants (architecture-zh.svg,
// architecture-zh-dark.svg) from one layout. Every visible word is in LABELS below, one set per language.
import { writeFileSync } from 'node:fs';
const OUT = new URL('../../src/assets/', import.meta.url).pathname;

const themes = {
  light: {
    text: '#0b1020', muted: '#4b5468', subtle: '#636b7e', card: '#ffffff', cardStroke: '#e1e5ee',
    zone: '#f7f8fb', zoneStroke: '#cfd4df', kernel: '#f5f6ff', kernelStroke: 'url(#gb)',
    sandbox: 'rgba(34,211,238,.06)', sandboxStroke: 'rgba(6,182,212,.45)', icon: '#4f46e5', iconBg: '#eef2ff',
    cyan: '#0891b2', cyanBg: '#ecfeff', line: '#c7cbe0', flow: '#6366f1', chip: '#f0f2f7', chipStroke: '#e1e5ee',
    pill: '#ffffff', shadow: 'rgba(16,24,40,.08)', ok: '#0e7490', eyebrow: '#636b7e',
  },
  dark: {
    text: '#eef1f8', muted: '#a3acc2', subtle: '#7f89a3', card: '#141a31', cardStroke: 'rgba(255,255,255,.10)',
    zone: 'rgba(255,255,255,.015)', zoneStroke: 'rgba(255,255,255,.16)', kernel: 'rgba(99,102,241,.08)', kernelStroke: 'url(#gb)',
    sandbox: 'rgba(34,211,238,.05)', sandboxStroke: 'rgba(34,211,238,.38)', icon: '#a5b4fc', iconBg: 'rgba(129,140,248,.14)',
    cyan: '#67e8f9', cyanBg: 'rgba(34,211,238,.12)', line: 'rgba(165,180,252,.22)', flow: '#818cf8', chip: 'rgba(255,255,255,.05)', chipStroke: 'rgba(255,255,255,.12)',
    pill: '#0f1427', shadow: 'rgba(0,0,0,.35)', ok: '#67e8f9', eyebrow: '#7f89a3',
  },
};

// 20×20 stroke icons
const ICONS = {
  chat: '<path d="M4 4.5h12a2 2 0 0 1 2 2v6.5a2 2 0 0 1-2 2H9.5L5.5 18v-3H4a2 2 0 0 1-2-2V6.5a2 2 0 0 1 2-2z"/><path d="M6.5 9.75h7"/>',
  terminal: '<rect x="2" y="3.5" width="16" height="13" rx="2.5"/><path d="M5.5 8l2.75 2.25L5.5 12.5M10.5 12.5h4"/>',
  dash: '<rect x="2.5" y="3" width="15" height="14" rx="2.5"/><path d="M2.5 7.5h15M8 7.5V17"/>',
  person: '<circle cx="10" cy="6.5" r="3.25"/><path d="M3.5 17.5c.8-3.3 3.4-5 6.5-5s5.7 1.7 6.5 5"/>',
  clock: '<circle cx="10" cy="10" r="7.5"/><path d="M10 5.75V10l2.75 1.75"/>',
  book: '<path d="M3 4.5c2.5-1 4.9-.9 7 .6 2.1-1.5 4.5-1.6 7-.6v11c-2.5-1-4.9-.9-7 .6-2.1-1.5-4.5-1.6-7-.6z"/><path d="M10 5.1v11"/>',
  plug: '<path d="M7 2.5v4M13 2.5v4M5 6.5h10v3a5 5 0 0 1-10 0z"/><path d="M10 14.5v3"/>',
  key: '<circle cx="6.5" cy="13.5" r="3.5"/><path d="M9 11l7.5-7.5M13.5 6.5l2 2M15.5 4.5l1.75 1.75"/>',
  shield: '<path d="M10 2.5l6.5 2.5v4.75c0 4-2.75 6.75-6.5 8-3.75-1.25-6.5-4-6.5-8V5z"/><path d="M7 10l2.25 2.25L13.25 8"/>',
  globe: '<circle cx="10" cy="10" r="7.5"/><path d="M2.5 10h15M10 2.5c2.2 2.1 3.2 4.6 3.2 7.5s-1 5.4-3.2 7.5c-2.2-2.1-3.2-4.6-3.2-7.5s1-5.4 3.2-7.5z"/>',
  lock: '<rect x="4" y="9" width="12" height="8.5" rx="2"/><path d="M6.75 9V6.5a3.25 3.25 0 0 1 6.5 0V9"/>',
  filter: '<path d="M3 4h14l-5.5 6.5v5.5l-3 1.5v-7z"/>',
  box: '<path d="M10 2.5l7 3.75v7.5L10 17.5l-7-3.75v-7.5z"/><path d="M3 6.25L10 10l7-3.75M10 10v7.5"/>',
};
const icon = (n, x, y, c, s = 1) =>
  `<g transform="translate(${x} ${y})${s !== 1 ? ` scale(${s})` : ''}" fill="none" stroke="${c}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${ICONS[n]}</g>`;

// Every visible word, per language. Keep the Chinese short: it has to fit the same boxes.
const LABELS = {
  en: {
    title: 'How Herald works',
    desc: 'Chat channels, the CLI and the web dashboard send requests to the Herald kernel on your server: scheduler, knowledge and memory, extensions and sealed credentials. The kernel starts one isolated container per task, running a harness such as Claude Code, Codex or Antigravity with no credentials and no route to the internet. Every outside action goes back through the broker, which checks permissions, asks the owner in chat for risky steps, and runs allowed actions server-side. Web reads leave only through the read-only egress proxy.',
    people: 'PEOPLE', outside: 'OUTSIDE', server: 'YOUR SERVER', sandbox: 'ISOLATED TASK NETWORK',
    starts: 'starts', action1: 'every outside action', action2: 'with its task token', webReads: 'web reads',
    allowed: 'allowed? run server-side, with keys',
    inputs: [['Chat channels', 'Feishu/Lark · QQ · WeChat'], ['CLI', 'any terminal'], ['Web dashboard', 'tasks & approvals']],
    owner: 'Owner', ownerSub: 'approves risky steps', chip: 'approve ab12cd', chipW: 138,
    kernel: 'Herald kernel', kernelSub: 'control service',
    mods: [['Scheduler', 'queues & sessions'], ['Knowledge & memory', 'library + episodes'], ['Extensions', 'tools, routes, jobs'], ['Credentials', 'sealed on the host']],
    broker: 'Broker', broker1: 'permissions & approvals', broker2: 'checks every outside action', broker3: 'or refuses with a reason',
    container: 'Task container', containerSub: 'one per task', harness: 'HARNESS',
    tools: 'Herald MCP tools · shell', noCreds: 'No credentials inside', noRoute: 'No route to the internet',
    egress: 'Egress proxy', egressSub: 'read-only', web: 'Web & tools', web1: 'sites, Git, APIs,', web2: 'chats, extensions',
  },
  zh: {
    title: 'Herald 的工作方式',
    desc: '聊天渠道、命令行和网页看板把请求交给你服务器上的 Herald 内核：调度器、知识与记忆、扩展和加密保存的凭据。内核为每个任务启动一个隔离容器，里面运行 Claude Code、Codex 或 Antigravity 等执行器，容器里没有凭据，也连不到外网。任务对外的每个动作都回到 broker：它检查权限，遇到有风险的操作就在聊天里问主人，允许的动作在服务端执行。读网页只能经过只读的出口代理。',
    people: '使用者', outside: '外部', server: '你的服务器', sandbox: '隔离的任务网络',
    starts: '启动', action1: '每个对外动作', action2: '都带着任务令牌', webReads: '读网页',
    allowed: '允许的动作，在服务端带密钥执行',
    inputs: [['聊天渠道', '飞书 · QQ · 微信'], ['命令行', '任意终端'], ['网页看板', '任务与审批']],
    owner: '主人', ownerSub: '审批有风险的操作', chip: '批准 ab12cd', chipW: 120,
    kernel: 'Herald 内核', kernelSub: '控制服务',
    mods: [['调度器', '队列与会话'], ['知识与记忆', '资料库 + 对话记录'], ['扩展', '工具、路由、后台任务'], ['凭据', '在主机上加密保存']],
    broker: 'Broker', broker1: '权限与审批', broker2: '检查每一个对外动作', broker3: '不允许就说明理由拒绝',
    container: '任务容器', containerSub: '每个任务一个', harness: '执行器',
    tools: 'Herald MCP 工具 · shell', noCreds: '容器里没有凭据', noRoute: '没有通往外网的路由',
    egress: '出口代理', egressSub: '只读', web: '网页与工具', web1: '网站、Git、API、', web2: '聊天、扩展',
  },
};

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const t = (x, y, s, cls, extra = '') => `<text x="${x}" y="${y}" class="${cls}"${extra}>${esc(s)}</text>`;

function build(name, lang = 'en') {
  const T = themes[name];
  const L = LABELS[lang];
  const zh = lang === 'zh';
  const dark = name === 'dark';
  const o = [];
  o.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 640" width="1200" height="640" role="img" aria-labelledby="t d"${zh ? ' xml:lang="zh-CN"' : ''}>`);
  o.push(`<title id="t">${esc(L.title)}</title><desc id="d">${esc(L.desc)}</desc>`);
  o.push(`<defs>
<linearGradient id="gb" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6366f1"/><stop offset=".45" stop-color="#8b5cf6"/><stop offset="1" stop-color="#22d3ee"/></linearGradient>
<linearGradient id="gk" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4f46e5"/><stop offset=".55" stop-color="#7c3aed"/><stop offset="1" stop-color="#0891b2"/></linearGradient>
<linearGradient id="gh" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".22"/><stop offset=".6" stop-color="#fff" stop-opacity="0"/></linearGradient>
<linearGradient id="gm" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#4f46e5"/><stop offset=".52" stop-color="#7c3aed"/><stop offset="1" stop-color="#06b6d4"/></linearGradient>
<filter id="sh" x="-10%" y="-10%" width="120%" height="130%"><feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="${dark ? '#000' : '#101828'}" flood-opacity="${dark ? '.35' : '.07'}"/></filter>
<filter id="glow" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="10"/></filter>
<marker id="ah" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path d="M1.5 1.5L8 5l-6.5 3.5" fill="none" stroke="${T.flow}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></marker>
<marker id="ac" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path d="M1.5 1.5L8 5l-6.5 3.5" fill="none" stroke="${T.cyan}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></marker>
</defs>`);
  o.push(`<style>
text{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,"Helvetica Neue",Arial,"PingFang SC","Microsoft YaHei",sans-serif;fill:${T.text}}
.h{font-size:16px;font-weight:600;letter-spacing:-.01em}
.hl{font-size:19px;font-weight:700;letter-spacing:-.015em}
.s{font-size:14.5px;fill:${T.muted}}
.m{font-size:14px;fill:${T.muted};font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.e{font-size:13px;font-weight:600;letter-spacing:.12em;fill:${T.eyebrow}}
.l{font-size:14px;fill:${T.subtle};font-style:italic}
.w{fill:#fff}.wm{fill:#fff;fill-opacity:.82}
.c{font-size:14px;font-weight:500;fill:${T.text}}
.ok{font-size:14.5px;font-weight:600;fill:${T.ok}}
.base{fill:none;stroke:${T.line};stroke-width:1.6}
.f{fill:none;stroke:${T.flow};stroke-width:1.8;stroke-linecap:round;stroke-dasharray:5 7;animation:flow 1.1s linear infinite}
.fc{stroke:${T.cyan}}
.p{animation:pulse 2.8s ease-in-out infinite}
@keyframes flow{to{stroke-dashoffset:-24}}
@keyframes pulse{0%,100%{opacity:.18}50%{opacity:.6}}
@media (prefers-reduced-motion:reduce){.f,.p{animation:none}}${zh ? '\n.e{letter-spacing:.06em}.l{font-style:normal}' : ''}
</style>`);

  // ---- zones
  o.push(t(24, 52, L.people, 'e'));
  o.push(t(1012, 52, L.outside, 'e'));
  o.push(`<rect x="270" y="24" width="718" height="592" rx="22" fill="${T.zone}" stroke="${T.zoneStroke}" stroke-width="1.2" stroke-dasharray="4 5"/>`);
  o.push(t(292, 52, L.server, 'e'));
  // sandbox zone
  o.push(`<rect x="636" y="72" width="336" height="324" rx="18" fill="${T.sandbox}" stroke="${T.sandboxStroke}" stroke-width="1.2" stroke-dasharray="4 5"/>`);
  o.push(t(656, 100, L.sandbox, 'e', ` style="fill:${T.cyan}"`));

  // ---- connectors (base + flow)
  const conn = (d, cls = '', marker = 'ah') => {
    o.push(`<path d="${d}" class="base"/>`);
    o.push(`<path d="${d}" class="f ${cls}" marker-end="url(#${marker})"/>`);
  };
  // inputs → kernel
  for (const y of [156, 252, 348]) conn(`M256 ${y}H284`);
  // kernel → container
  conn('M548 216H660');
  // container → broker
  conn('M740 380V448q0 16-16 16H542');
  // container → egress
  conn('M880 380V436', 'fc', 'ac');
  // egress → web
  conn('M956 476H1008', 'fc', 'ac');
  // broker → web (allowed actions, server-side)
  conn('M556 536H1008');
  // broker → owner (ask), owner → broker (approve)
  conn('M300 480H260');
  conn('M260 512H300');

  // connector labels
  o.push(t(604, 204, L.starts, 'l', ' text-anchor="middle"'));
  o.push(t(566, 438, L.action1, 'l'));
  o.push(t(566, 456, L.action2, 'l'));
  o.push(t(892, 418, L.webReads, 'l'));
  o.push(t(572, 526, L.allowed, 'l'));

  // ---- cards
  const card = (x, y, w, h, stroke = T.cardStroke) =>
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="14" fill="${T.card}" stroke="${stroke}" filter="url(#sh)"/>`;
  const ibox = (n, x, y, c = T.icon, bg = T.iconBg) =>
    `<rect x="${x}" y="${y}" width="34" height="34" rx="9" fill="${bg}"/>` + icon(n, x + 7, y + 7, c);

  // inputs
  const inputs = [
    [120, 'chat', ...L.inputs[0]],
    [216, 'terminal', ...L.inputs[1]],
    [312, 'dash', ...L.inputs[2]],
  ];
  for (const [y, ic, h, s] of inputs) {
    o.push(card(24, y, 232, 72));
    o.push(ibox(ic, 36, y + 19));
    o.push(t(80, y + 32, h, 'h'));
    o.push(t(80, y + 52, s, 's', ' letter-spacing="-.15"'));
  }
  // owner
  o.push(card(24, 440, 232, 112));
  o.push(ibox('person', 36, 456));
  o.push(t(80, 478, L.owner, 'h'));
  o.push(t(80, 498, L.ownerSub, 's'));
  o.push(`<rect x="80" y="512" width="${L.chipW}" height="26" rx="13" fill="${T.chip}" stroke="${T.chipStroke}"/>`);
  o.push(t(80 + L.chipW / 2, 530, L.chip, 'm', ' text-anchor="middle"'));

  // kernel
  o.push(`<rect x="288" y="72" width="260" height="520" rx="20" fill="${T.kernel}" stroke="url(#gb)" stroke-width="1.6"/>`);
  o.push(`<g transform="translate(304 90) scale(.5)"><rect width="64" height="64" rx="15" fill="url(#gm)"/><rect width="64" height="64" rx="15" fill="url(#gh)"/><path d="M19 18v28M45 18v28M19 32h7" fill="none" stroke="#fff" stroke-width="6.5" stroke-linecap="round"/><circle cx="35" cy="32" r="3.6" fill="#fff"/></g>`);
  o.push(t(346, 105, L.kernel, 'hl'));
  o.push(t(346, 124, L.kernelSub, 's'));
  const mods = [
    ['clock', ...L.mods[0]],
    ['book', ...L.mods[1]],
    ['plug', ...L.mods[2]],
    ['key', ...L.mods[3]],
  ];
  mods.forEach(([ic, h, s], i) => {
    const y = 148 + i * 66;
    o.push(card(304, y, 228, 58));
    o.push(ibox(ic, 316, y + 12));
    o.push(t(362, y + 25, h, 'h', ' style="font-size:15.5px"'));
    o.push(t(362, y + 44, s, 's'));
  });
  // broker
  o.push(`<rect class="p" x="298" y="426" width="244" height="148" rx="20" fill="#8b5cf6" filter="url(#glow)"/>`);
  o.push(`<rect x="304" y="432" width="232" height="136" rx="16" fill="url(#gk)"/><rect x="304" y="432" width="232" height="136" rx="16" fill="url(#gh)"/><rect x="304.5" y="432.5" width="231" height="135" rx="15.5" fill="none" stroke="#fff" stroke-opacity=".2"/>`);
  o.push(`<rect x="320" y="450" width="34" height="34" rx="9" fill="#fff" fill-opacity=".16"/>` + icon('shield', 327, 457, '#fff'));
  o.push(t(366, 474, L.broker, 'hl w'));
  o.push(t(320, 510, L.broker1, 'h w', ' style="font-size:15px;font-weight:600"'));
  o.push(t(320, 532, L.broker2, 's wm'));
  o.push(t(320, 552, L.broker3, 's wm'));

  // container stack
  o.push(`<rect x="680" y="112" width="276" height="232" rx="14" fill="${T.card}" stroke="${T.cardStroke}" opacity=".5"/>`);
  o.push(`<rect x="672" y="120" width="276" height="244" rx="14" fill="${T.card}" stroke="${T.cardStroke}" opacity=".8"/>`);
  o.push(card(660, 128, 280, 252, T.sandboxStroke));
  o.push(ibox('box', 676, 144, T.cyan, T.cyanBg));
  o.push(t(722, 166, L.container, 'h'));
  o.push(t(722, 185, L.containerSub, 's'));
  // harness chips
  o.push(t(676, 216, L.harness, 'e', ' style="font-size:12px"'));
  let cx = 676;
  for (const [label, w] of [['Claude Code', 96], ['Codex', 58], ['Antigravity', 92]]) {
    o.push(`<rect x="${cx}" y="226" width="${w}" height="28" rx="8" fill="${T.chip}" stroke="${T.chipStroke}"/>`);
    o.push(t(cx + w / 2, 245, label, 'c', ' text-anchor="middle"'));
    cx += w + 8;
  }
  o.push(t(676, 280, L.tools, 's'));
  o.push(t(676, 300, '/workspace · /library (read)', 'm'));
  o.push(`<path d="M676 316H924" stroke="${T.cardStroke}"/>`);
  o.push(icon('lock', 676, 328, T.ok, .8));
  o.push(t(698, 342, L.noCreds, 'ok'));
  o.push(icon('globe', 676, 348, T.ok, .8));
  o.push(t(698, 362, L.noRoute, 'ok'));

  // egress proxy
  o.push(card(788, 444, 168, 64, T.sandboxStroke));
  o.push(ibox('filter', 802, 459, T.cyan, T.cyanBg));
  o.push(t(848, 472, L.egress, 'h', ' style="font-size:15px"'));
  o.push(t(848, 491, L.egressSub, 's'));

  // web & tools
  o.push(card(1012, 432, 164, 136));
  o.push(ibox('globe', 1026, 448));
  o.push(t(1026, 506, L.web, 'h'));
  o.push(t(1026, 526, L.web1, 's'));
  o.push(t(1026, 545, L.web2, 's'));

  o.push('</svg>');
  return o.join('\n');
}
for (const lang of ['en', 'zh']) {
  const suffix = lang === 'en' ? '' : `-${lang}`;
  writeFileSync(OUT + `architecture${suffix}.svg`, build('light', lang));
  writeFileSync(OUT + `architecture${suffix}-dark.svg`, build('dark', lang));
}
console.log('ok');
