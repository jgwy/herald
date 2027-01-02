import {t, getLocale, defaultLocale, localeForSpace, withLocale, type Locale} from '../../core/i18n/server.ts';
// The CLI's public page and changelog (no login): <publicUrl>/cli — an HTML page for people, the same as plain text for
// agents and curl (Accept without text/html) — and /cli/changelog (text, or ?format=json; ?since=<version>, ?latest=N).
// The page is built from the CLI's own help (the served client run with HERALD_HELP_DUMP, a CLI member's view, cached per
// client text), so it never drifts from `herald help`. The changelog is the deployment's config/<profile.cli.changelog>
// (default cli-changelog.md): "## <version> · <date>" sections of "- " lines, newest first; tests/cli-changelog checks
// that every release has one. On start, a release not yet announced is posted to profile.cli.releaseChat
// ({space, chatId}) with its changelog lines.
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {localizeChinese} from '../../core/i18n/shared.ts';
import {AGENT, profile, configDir} from '../../core/profile.mjs';
import {db, credential, event, getSetting, setSetting} from '../../core/store.ts';
import {enqueue} from '../../core/conversation/collab.ts';
import {cliScripts, cliText} from '../../core/extensions.ts';

export type Release = {version: string, date: string, items: string[]};
type Step = {title: string, text: string};
const CLI_CONF = () => ((profile as any).cli || {}) as {changelog?: string, releaseChat?: {space: string, chatId: string},
 page?: {summary?: string, lede?: string, steps?: Step[]}};
// The page's pitch: profile.cli.page ({summary, lede, steps: [{title, text}]}; `code` in backticks), else these.
const pitch = () => {
 const p = getLocale() === defaultLocale ? CLI_CONF().page || {} : {};
 return {
  summary: p.summary || t('Ask {agent} questions, run tasks and download results from your terminal.', '在终端里向 {agent} 提问、交办任务、取回文件。',{agent:AGENT}),
  lede: p.lede || t('Ask a question, attach files and download results in your terminal. Install once and the CLI keeps itself up to date.', '提问、附上文件交办任务，结果从终端取回。一条命令装好，之后自动更新。'),
  steps: p.steps?.length ? p.steps : [
   {title: t('Ask {agent}','向 {agent} 提问',{agent:AGENT}), text: t('Run `herald ask "…"`. Attach files with `-f` or continue a request with `-c`.', '运行 `herald ask "…"`。附上文件用 `-f`，接着上一条问用 `-c`。')},
   {title: t('Check progress','查看进度'), text: t('Check recent requests with `herald status` and stop a request with `herald cancel`.', '用 `herald status` 看最近的请求和答复，用 `herald cancel` 停止请求。')},
   {title: t('Download results','取回文件'), text: t('List results with `herald files`. Run `herald get` to download or resume a transfer.', '用 `herald files` 列出结果，用 `herald get` 下载或续传。')},
  ] as Step[],
 };
};
const builtinDir = dirname(fileURLToPath(import.meta.url));
export function resolveChangelogFile(opts: {configDir: string, configured?: string, locale: string, builtinDir?: string}) {
 const main = join(opts.configDir, opts.configured || 'cli-changelog.md');
 const local = main.replace(/\.md$/, '.' + opts.locale + '.md');
 if (existsSync(local)) return local;
 if (opts.locale.startsWith('zh-')) {
  const zhLocal = main.replace(/\.md$/, '.zh-CN.md');
  if (existsSync(zhLocal)) return zhLocal;
 }
 if (existsSync(main)) return main;
 const fallbackDir = opts.builtinDir ?? builtinDir;
 const builtinLocal = join(fallbackDir, `changelog.${opts.locale}.md`);
 if (existsSync(builtinLocal)) return builtinLocal;
 if (opts.locale.startsWith('zh-')) {
  const builtinZh = join(fallbackDir, 'changelog.zh-CN.md');
  if (existsSync(builtinZh)) return builtinZh;
 }
 return join(fallbackDir, 'changelog.md');
}
function changelogFile() {
 return resolveChangelogFile({configDir, configured: CLI_CONF().changelog, locale: getLocale()});
}
const vnum = (v: string) => v.split('.').map(Number).reduce((a, n) => a * 1000 + (n || 0), 0);

/** Every release in the changelog, newest first. */
export function releases(): Release[] {
 const file = changelogFile();
 const locale = getLocale();
 const regionalFallback = (locale === 'zh-HK' || locale === 'zh-TW') && !file.endsWith('.'+locale+'.md');
 if (!existsSync(file)) return [];
 const out: Release[] = [];
 for (const line of readFileSync(file, 'utf8').split('\n')) {
  const h = /^##\s+(\d+\.\d+\.\d+)\s*·\s*(\S+)/.exec(line);
  if (h) { out.push({version: h[1], date: h[2], items: []}); continue; }
  const item = /^-\s+(.*)$/.exec(line);
  if (item && out.length) out.at(-1)!.items.push(regionalFallback ? localizeChinese(item[1].trim(),locale) : item[1].trim());
 }
 return out.sort((a, b) => vnum(b.version) - vnum(a.version));
}

const plain = (s: string) => s.replace(/`([^`]+)`/g, '$1');
export function changelogText(list: Release[]) {
 return list.map(r => `${r.version} · ${r.date}\n${r.items.map(i => '  - ' + plain(i)).join('\n')}`).join('\n\n');
}

// ---- the help, as the CLI itself prints it for a friend -------------------------------------------------------------

type Help = {version: string, released: string, zone: string, tagline: string[], examples: string[],
 groups: {title: string, commands: {name: string, summary: string, help: string}[]}[], topics: {name: string, summary: string, help: string}[]};
const cached = new Map<Locale, {key:string; result: Promise<Help | null>}>();
async function help(url: string): Promise<Help | null> {
 const text = cliText(url), scripts = cliScripts('friend');
 const key = createHash('sha256').update(text).update(JSON.stringify(scripts)).digest('hex');
 const lang = getLocale();
 const hit = cached.get(lang);
 if (hit?.key === key) return hit.result;
 const result = renderHelp(text, scripts, lang);
 cached.set(lang,{key,result});
 if (!(await result) && cached.get(lang)?.result === result) cached.delete(lang);
 return result;
}
async function renderHelp(text: string, scripts: string[], lang: Locale): Promise<Help | null> {
 const dir = mkdtempSync(join(tmpdir(), 'herald-help-'));
 try {
  writeFileSync(join(dir, 'herald.mjs'), text);
  writeFileSync(join(dir, 'scripts.json'), JSON.stringify(scripts));
  const out = await new Promise<string>((res, rej) => execFile(process.execPath, [join(dir, 'herald.mjs'), 'help'],
   {env: {PATH: process.env.PATH || '', HOME: dir, XDG_CONFIG_HOME: dir, HERALD_LANG: lang, HERALD_HELP_DUMP: join(dir, 'scripts.json')}, timeout: 20000, maxBuffer: 4 << 20},
   (e, so, se) => e ? rej(new Error(String(se || e.message).slice(0, 300))) : res(String(so))));
  return JSON.parse(out);
 } catch (e: any) {
  event('error', t('Could not generate CLI help: ','CLI 公开页的帮助没能生成：') + String(e?.message || e).slice(0, 200));
  return null;
 } finally { rmSync(dir, {recursive: true, force: true}); }
}

// ---- page -----------------------------------------------------------------------------------------------------------

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]!));
const code = (s: string) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');

function textPage(url: string, h: Help | null, rel: Release[]) {
 const install = `curl -fsSL ${url}/cli/install.sh | sh`;
 return [
  `# ${AGENT} CLI${h ? ` ${h.version} (${h.released})` : ''}`, '',
  pitch().summary, '',
  t('## Install (Node.js 26.15.1+)','## 安装（Node.js 26.15.1 及以上）'), '', `  ${install}`, t('  herald login          sign in with Feishu, or with a key the owner gave you','  herald login          使用飞书或所有者提供的密钥登录'), t('  herald help           list available commands','  herald help           查看命令帮助'), '',
  ...(h ? [t('## Commands','## 命令'), '', ...h.groups.flatMap(g => [g.title.toUpperCase(), ...g.commands.map(c => `  ${c.name.padEnd(10)}${c.summary}`), '']),
   t('## Guides','## 使用指南'), '', ...h.topics.flatMap(t => [`### herald help ${t.name} — ${t.summary}`, '', t.help, '']),
   t('## Command details','## 详细用法'), '', ...h.groups.flatMap(g => g.commands.flatMap(c => [`### herald ${c.name}`, '', c.help, '']))] : []),
  t('## Changelog','## 更新记录'), '', changelogText(rel), '',
 ].join('\n');
}

function htmlPage(url: string, h: Help | null, rel: Release[]) {
 const install = `curl -fsSL ${url}/cli/install.sh | sh`;
 const latest = rel[0];
 const groups = (h?.groups || []).map(g => `
   <section class="group"><h3>${esc(g.title)}</h3>${g.commands.map(c => `
    <details class="cmd"><summary><code>herald ${esc(c.name)}</code><span>${esc(c.summary)}</span></summary><pre>${esc(c.help)}</pre></details>`).join('')}
   </section>`).join('');
 const topics = (h?.topics || []).map(t => `
   <details class="guide"><summary><span class="k">help ${esc(t.name)}</span>${esc(t.summary)}</summary><pre>${esc(t.help)}</pre></details>`).join('');
 const log = rel.map((r, i) => `
   <li${i >= 6 ? ' class="older"' : ''}><div class="v"><b>${esc(r.version)}</b><time>${esc(r.date)}</time></div><ul>${r.items.map(x => `<li>${code(x)}</li>`).join('')}</ul></li>`).join('');
 const currentLocale = String(getLocale());
 const langLinks = ([
  ['en', 'English'],
  ['zh-CN', '简体中文'],
  ['zh-HK', '繁體中文（香港）'],
  ['zh-TW', '正體中文（台灣）'],
 ] as const).map(([lc, label]) =>
  `<a class="lang${currentLocale === lc ? ' cur' : ''}" lang="${lc}" href="?lang=${lc}"${currentLocale === lc ? ' aria-current="true"' : ''}>${label}</a>`
 ).join(' · ');
 return `<!doctype html>
<html lang="${getLocale()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(AGENT)} CLI</title><meta name="description" content="${esc(AGENT)} CLI · ${esc(pitch().summary)}">
<style>
:root{--bg:#f5f5f2;--surface:#fff;--text:#1c1c1a;--muted:#64635d;--border:#e3e2dc;--accent:#2b59c3;--accent-soft:#eaf0fc;--ok:#1d7044;
 --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--sans:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif}
html[lang="zh-HK"]{--sans:-apple-system,BlinkMacSystemFont,"PingFang HK","PingFang TC","Microsoft JhengHei",system-ui,sans-serif}
html[lang="zh-TW"]{--sans:-apple-system,BlinkMacSystemFont,"PingFang TC","Microsoft JhengHei",system-ui,sans-serif}
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.65 var(--sans);-webkit-font-smoothing:antialiased}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
code,pre{font-family:var(--mono);font-size:13px}
.wrap{max-width:980px;margin:0 auto;padding:0 24px}
header.top{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;padding:22px 0}
.brand{display:flex;align-items:center;gap:10px;font-weight:650;letter-spacing:-.01em}
.mark{width:26px;height:26px;border-radius:7px;background:var(--text);color:var(--bg);display:grid;place-items:center;font:700 14px var(--mono)}
nav a{color:var(--muted);margin-left:20px;font-size:14px}
.langs{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:13px;color:var(--muted)}
.langs a{color:var(--muted)}.langs a.cur{color:var(--text);font-weight:600;pointer-events:none}
.hero{padding:56px 0 40px}
.badge{display:inline-flex;gap:8px;align-items:center;font:12px var(--mono);color:var(--muted);border:1px solid var(--border);background:var(--surface);border-radius:99px;padding:4px 12px}
.badge i{width:7px;height:7px;border-radius:50%;background:var(--ok);display:inline-block}
h1{font-size:44px;line-height:1.1;letter-spacing:-.03em;margin:18px 0 14px;font-weight:700}
.lede{font-size:18px;color:var(--muted);max-width:620px;margin:0}
.term{margin-top:30px;background:#151513;color:#e9e8e2;border-radius:14px;padding:18px 20px;box-shadow:0 18px 40px -24px rgba(0,0,0,.45);position:relative}
.term .row{display:flex;gap:12px;align-items:baseline;font:14px/1.9 var(--mono);white-space:pre-wrap;word-break:break-all}
.term .p{color:#8b8a83;user-select:none}.term .c{color:#9a9990}
.copy{position:absolute;top:12px;right:12px;border:1px solid #3a3a36;background:#22221f;color:#cfcec6;font:12px var(--sans);border-radius:8px;padding:5px 10px;cursor:pointer}
.copy:hover{background:#2c2c28}
.req{color:var(--muted);font-size:13px;margin-top:10px}
h2{font-size:22px;letter-spacing:-.02em;margin:0 0 6px}
.sub{color:var(--muted);margin:0 0 22px}
section.block{padding:44px 0;border-top:1px solid var(--border)}
.steps{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}
.step{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:18px}
.step .n{font:600 12px var(--mono);color:var(--accent)}
.step h4{margin:6px 0 6px;font-size:15px}.step p{margin:0;color:var(--muted);font-size:14px}
.step code{background:var(--accent-soft);color:var(--accent);padding:1px 6px;border-radius:5px}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:18px}
.group{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:8px 6px}
.group h3{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin:10px 12px 4px;font-weight:600}
details summary{list-style:none;cursor:pointer}details summary::-webkit-details-marker{display:none}
.cmd summary{display:grid;grid-template-columns:150px 1fr;gap:10px;padding:8px 12px;border-radius:8px;align-items:baseline}
.cmd summary:hover{background:var(--bg)}
.cmd summary code{color:var(--text);font-weight:600}.cmd summary span{color:var(--muted);font-size:14px}
details pre{margin:4px 8px 12px;background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:12px 14px;overflow:auto;white-space:pre;line-height:1.55}
.guide{background:var(--surface);border:1px solid var(--border);border-radius:12px;margin-bottom:10px}
.guide summary{padding:14px 16px;display:flex;gap:14px;align-items:baseline}
.guide summary .k{font:600 13px var(--mono);color:var(--accent);min-width:110px}
.guide[open] summary{border-bottom:1px solid var(--border)}
.guide pre{margin:12px}
.log{list-style:none;margin:0;padding:0}
.log>li{display:grid;grid-template-columns:150px 1fr;gap:18px;padding:16px 0;border-bottom:1px dashed var(--border)}
.log>li.older{display:none}.log.all>li.older{display:grid}
.log .v b{font:600 15px var(--mono)}.log .v time{display:block;color:var(--muted);font-size:13px}
.log ul{margin:0;padding-left:18px}.log ul li{margin:2px 0}
.log code{background:var(--bg);border:1px solid var(--border);padding:0 5px;border-radius:5px;font-size:12.5px}
.more{margin-top:16px;border:1px solid var(--border);background:var(--surface);border-radius:8px;padding:8px 14px;font:14px var(--sans);cursor:pointer;color:var(--text)}
.agents{background:var(--accent-soft);border:1px solid #d6e1f7;border-radius:12px;padding:16px 18px;color:#23468f;font-size:14px}
.agents code{background:#fff;padding:1px 6px;border-radius:5px}
footer{color:var(--muted);font-size:13px;padding:36px 0 56px;border-top:1px solid var(--border)}
@media (max-width:760px){h1{font-size:34px}.steps,.cols{grid-template-columns:1fr}.log>li{grid-template-columns:1fr;gap:4px}nav{display:none}.cmd summary{grid-template-columns:1fr}}
</style></head><body>
<div class="wrap">
 <header class="top"><div class="brand"><div class="mark">${esc(AGENT.slice(0,1))}</div>${esc(AGENT)} CLI</div>
  <nav><a href="#start">${t('Start','开始')}</a><a href="#commands">${t('Commands','命令')}</a><a href="#guides">${t('Guides','指南')}</a><a href="#changelog">${t('Changelog','更新记录')}</a></nav><div class="langs">${langLinks}</div></header>
 <section class="hero">
  <span class="badge"><i></i>${latest ? `${esc(latest.version)} · ${esc(latest.date)}` : esc(h?.version || '')}</span>
  <h1>${t('Use {agent} in your terminal', '在终端里使用 {agent}', {agent:esc(AGENT)})}</h1>
  <p class="lede">${code(pitch().lede)}</p>
  <div class="term" id="install"><button class="copy" data-copy="${esc(install)}">${t('Copy','复制')}</button>
   <div class="row"><span class="p">$</span><span>${esc(install)}</span></div>
   <div class="row"><span class="p">$</span><span>herald login</span><span class="c">  # ${t('Sign in with Feishu or an access key','使用飞书或密钥登录')}</span></div>
   <div class="row"><span class="p">$</span><span>herald help</span></div>
  </div>
  <p class="req">${t('Choose a language for one command with','可用以下选项切换单次命令的语言')} <code>--lang en</code> · <code>--lang zh-CN</code> · <code>--lang zh-HK</code> · <code>--lang zh-TW</code></p>
  <p class="req">${t('Requires Node.js 26.15.1 or later on macOS, Linux or Windows with WSL.','需要 Node.js 26.15.1 或更新版本。macOS、Linux 和 Windows（WSL）都可以。')}</p>
 </section>

 <section class="block" id="start"><h2>${t('Quick start','三步上手')}</h2><p class="sub">${t('Ask a question, track the task and retrieve its results.','提问、跟踪任务进度并取回结果。')}</p>
  <div class="steps">
   ${pitch().steps.slice(0, 3).map((st, i) => `<div class="step"><div class="n">0${i + 1}</div><h4>${esc(st.title)}</h4><p>${code(st.text)}</p></div>`).join('\n   ')}
  </div>
 </section>

 <section class="block" id="commands"><h2>${t('Commands','命令')}</h2><p class="sub">${t('Open a command for details, or run','点开查看完整用法，也可运行')} <code>herald help &lt;${t('command','命令')}&gt;</code></p>
  <div class="cols">${groups || '<p class="sub">' + t('Command list unavailable. Run herald help.','暂时取不到命令列表，请用 herald help。') + '</p>'}</div>
 </section>

 <section class="block" id="guides"><h2>${t('Guides','指南')}</h2><p class="sub">${t('In your terminal, run','在终端里运行')} <code>herald help &lt;${t('topic','主题')}&gt;</code></p>${topics}</section>

 <section class="block" id="changelog"><h2>${t('Changelog','更新记录')}</h2><p class="sub">${t('Run','运行')} <code>herald changelog</code> ${t('to read release notes. The CLI also displays changes on the first run after an update.','查看更新内容。更新后第一次运行时也会显示。')}</p>
  <ol class="log" id="log">${log}</ol>${rel.length > 6 ? `<button class="more" id="more">${t('Show all releases','显示全部更新')}</button>` : ''}
 </section>

 <section class="block"><div class="agents">${t('Plain text','纯文本')} <code>curl -s '${esc(url)}/cli?lang=${getLocale()}'</code><br>${t('Release notes','更新记录')} <code>${esc(url)}/cli/changelog?lang=${getLocale()}&amp;format=json</code></div></section>
 <footer>${esc(AGENT)} CLI${h ? ` ${esc(h.version)}` : ''} · ${t('Accounts are managed by the owner','账号由所有者开通')} · <a href="${esc(url)}/cli/install.sh">install.sh</a></footer>
</div>
<script>
document.querySelectorAll('.copy').forEach(b=>b.onclick=()=>{navigator.clipboard.writeText(b.dataset.copy).then(()=>{b.textContent='${t("Copied","已复制")}';setTimeout(()=>b.textContent='${t("Copy","复制")}',1500)})});
const m=document.getElementById('more');if(m)m.onclick=()=>{document.getElementById('log').classList.add('all');m.remove()};
</script></body></html>`;
}

// ---- routes and the release announcement --------------------------------------------------------------------------

export function siteRoutes(app: any, publicUrl: () => string) {
 const page = async (req: any, reply: any) => {
  const url = publicUrl(), h = await help(url), rel = releases();
  const wantsHtml = /text\/html/.test(String(req.headers.accept || ''));
  reply.header('Vary','Accept, Accept-Language, Cookie').header('Content-Language',getLocale()).header('cache-control', 'public, max-age=300');
  return wantsHtml ? reply.type('text/html; charset=utf-8').send(htmlPage(url, h, rel))
   : reply.type('text/plain; charset=utf-8').send(textPage(url, h, rel));
 };
 app.get('/cli', page);
 app.get('/cli/', page);
 app.get('/cli/changelog', async (req: any, reply: any) => {
  let list = releases();
  const since = String(req.query?.since || ''), latest = Number(req.query?.latest) || 0;
  if (/^\d+\.\d+\.\d+$/.test(since)) list = list.filter(r => vnum(r.version) > vnum(since));
  if (latest > 0) list = list.slice(0, Math.min(latest, 50));
  reply.header('Vary','Accept-Language, Cookie').header('Content-Language',getLocale()).header('cache-control', 'public, max-age=60');
  return req.query?.format === 'json' ? list : reply.type('text/plain; charset=utf-8').send(changelogText(list));
 });
}

/** The CLI version the served client carries. */
const servedVersion = () => /const VERSION = '(\d+\.\d+\.\d+)'/.exec(cliText())?.[1] || '';

/** Posts the changelog of releases not yet announced to the release chat (once per release; first run: the latest only). */
export function announceRelease() {
 const conf = CLI_CONF().releaseChat, version = servedVersion();
 if (!conf?.chatId || !version) return;
 return withLocale(localeForSpace(conf.space), () => announceVersion(conf,version));
}
function announceVersion(conf:{space:string;chatId:string},version:string) {
 const done = String(getSetting('cliAnnounced', '') || '');
 if (done && vnum(done) >= vnum(version)) return;
 const all = releases(), current = all.find(r => r.version === version);
 if (!current) return;
 const fresh = done ? all.filter(r => vnum(r.version) > vnum(done) && vnum(r.version) <= vnum(version)) : [current];
 const c = credential(conf.space, 'feishu');
 if (!c?.enabled) return;
 const url = String(profile.publicUrl || '').replace(/\/+$/, '');
 const title = `${AGENT} CLI  v${version}`;
 const lines = fresh.flatMap(r => [
  ...(fresh.length > 1 ? [`**v${r.version}**`] : []),
  ...r.items.map(item => '• ' + item),
 ]);
 const note = t('The CLI updates automatically. Run herald changelog for details.','下次运行 herald 时自动更新 · 终端查看记录：herald changelog');
 const href = /^https?:\/\//.test(url) ? url + '/cli#changelog' : '';
 const text = [title + ' · ' + current.date, plain(lines.join('\n').replaceAll('**','')),note,href].filter(Boolean).join('\n\n');
 const rich = {
  title, subtitle: current.date + t('  ·  Release notes','  ·  版本更新'), groupCard: true,
  lines: lines.join('\n\n').split('\n'), note,
  links: href ? [{label:t('View all releases','查看完整更新记录'),url:href}] : [],
 };
 const id = enqueue({platform:'feishu', configSpace:conf.space, appId:c.appId, chatId:conf.chatId},
  text, {kind:'message', ref:'cli-release:' + version, rich:rich.lines.length <= 40 ? rich : undefined});
 if (!id || db.prepare('SELECT status FROM outbox WHERE id=?').get(id)?.status !== 'pending') return;
 setSetting('cliAnnounced', version);
 event('config', t('CLI {version} release announcement queued','CLI {version} 更新公告已加入发送队列',{version}), conf.space);
}
