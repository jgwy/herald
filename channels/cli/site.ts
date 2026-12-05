// The CLI's public page and changelog (no login): <publicUrl>/cli — an HTML page for people, the same as plain text for
// agents and curl (Accept without text/html) — and /cli/changelog (text, or ?format=json; ?since=<version>, ?latest=N).
// The page is built from the CLI's own help (the served client run with HERALD_HELP_DUMP, a friend's view, cached per
// client text), so it never drifts from `herald help`. The changelog is the deployment's config/<profile.cli.changelog>
// (default cli-changelog.md): "## <version> · <date>" sections of "- " lines, newest first; tests/cli-changelog checks
// that every release has one. On start, a release not yet announced is posted to profile.cli.releaseChat
// ({space, chatId}) with its changelog lines.
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AGENT, profile, configDir} from '../../core/profile.mjs';
import {credential, event, getSetting, setSetting} from '../../core/store.ts';
import {enqueue} from '../../core/conversation/collab.ts';
import {cliScripts, cliText} from '../../core/extensions.ts';

export type Release = {version: string, date: string, items: string[]};
type Step = {title: string, text: string};
const CLI_CONF = () => ((profile as any).cli || {}) as {changelog?: string, releaseChat?: {space: string, chatId: string},
 page?: {summary?: string, lede?: string, steps?: Step[]}};
// The page's pitch: profile.cli.page ({summary, lede, steps: [{title, text}]}; `code` in backticks), else these.
const pitch = () => {
 const p = CLI_CONF().page || {};
 return {
  summary: p.summary || `在终端里向 ${AGENT} 提问、交给它办事、取回文件`,
  lede: p.lede || `提问、附上文件交给它办事，结果从终端取回。一条命令装好，之后每次运行自动更新。`,
  steps: p.steps?.length ? p.steps : [
   {title: `问 ${AGENT}`, text: '`herald ask "…"` 附上文件用 `-f`，接着上一条问用 `-c`。'},
   {title: '看进度', text: '`herald status` 看最近的请求和答复，`herald cancel` 停掉不要的。'},
   {title: '取回文件', text: '`herald files` 列出结果，`herald get` 下载（可续传）。'},
  ] as Step[],
 };
};
const changelogFile = () => join(configDir, CLI_CONF().changelog || 'cli-changelog.md');
const vnum = (v: string) => v.split('.').map(Number).reduce((a, n) => a * 1000 + (n || 0), 0);

/** Every release in the changelog, newest first. */
export function releases(): Release[] {
 if (!existsSync(changelogFile())) return [];
 const out: Release[] = [];
 for (const line of readFileSync(changelogFile(), 'utf8').split('\n')) {
  const h = /^##\s+(\d+\.\d+\.\d+)\s*·\s*(\S+)/.exec(line);
  if (h) { out.push({version: h[1], date: h[2], items: []}); continue; }
  const item = /^-\s+(.*)$/.exec(line);
  if (item && out.length) out.at(-1)!.items.push(item[1].trim());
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
let cached: {key: string, help: Help} | null = null;
async function help(url: string): Promise<Help | null> {
 const text = cliText(url), scripts = cliScripts('friend');
 const key = createHash('sha256').update(text).update(JSON.stringify(scripts)).digest('hex');
 if (cached?.key === key) return cached.help;
 const dir = mkdtempSync(join(tmpdir(), 'herald-help-'));
 try {
  writeFileSync(join(dir, 'herald.mjs'), text);
  writeFileSync(join(dir, 'scripts.json'), JSON.stringify(scripts));
  const out = await new Promise<string>((res, rej) => execFile(process.execPath, [join(dir, 'herald.mjs'), 'help'],
   {env: {PATH: process.env.PATH || '', HOME: dir, XDG_CONFIG_HOME: dir, HERALD_HELP_DUMP: join(dir, 'scripts.json')}, timeout: 20000, maxBuffer: 4 << 20},
   (e, so, se) => e ? rej(new Error(String(se || e.message).slice(0, 300))) : res(String(so))));
  cached = {key, help: JSON.parse(out)};
  return cached.help;
 } catch (e: any) {
  event('error', 'CLI 公开页的帮助没能生成：' + String(e?.message || e).slice(0, 200));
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
  `Ask ${AGENT} from your terminal${h?.tagline.length ? ', ' + h.tagline.join(', ') : ''}.`, '',
  '## Install (Node.js 18+)', '', `  ${install}`, '  herald login          sign in with Feishu, or with a key the owner gave you', '  herald help start     first steps', '',
  ...(h ? ['## Commands', '', ...h.groups.flatMap(g => [g.title.toUpperCase(), ...g.commands.map(c => `  ${c.name.padEnd(10)}${c.summary}`), '']),
   '## Guides', '', ...h.topics.flatMap(t => [`### herald help ${t.name} — ${t.summary}`, '', t.help, '']),
   '## Command details', '', ...h.groups.flatMap(g => g.commands.flatMap(c => [`### herald ${c.name}`, '', c.help, '']))] : []),
  '## Changelog', '', changelogText(rel), '',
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
 return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(AGENT)} CLI</title><meta name="description" content="${esc(AGENT)} CLI：${esc(pitch().summary)}">
<style>
:root{--bg:#f5f5f2;--surface:#fff;--text:#1c1c1a;--muted:#64635d;--border:#e3e2dc;--accent:#2b59c3;--accent-soft:#eaf0fc;--ok:#1d7044;
 --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--sans:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif}
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.65 var(--sans);-webkit-font-smoothing:antialiased}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
code,pre{font-family:var(--mono);font-size:13px}
.wrap{max-width:980px;margin:0 auto;padding:0 24px}
header.top{display:flex;align-items:center;justify-content:space-between;padding:22px 0}
.brand{display:flex;align-items:center;gap:10px;font-weight:650;letter-spacing:-.01em}
.mark{width:26px;height:26px;border-radius:7px;background:var(--text);color:var(--bg);display:grid;place-items:center;font:700 14px var(--mono)}
nav a{color:var(--muted);margin-left:20px;font-size:14px}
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
 <header class="top"><div class="brand"><div class="mark">T</div>${esc(AGENT)} CLI</div>
  <nav><a href="#start">开始</a><a href="#commands">命令</a><a href="#guides">指南</a><a href="#changelog">更新记录</a></nav></header>
 <section class="hero">
  <span class="badge"><i></i>${latest ? `${esc(latest.version)} · ${esc(latest.date)}` : esc(h?.version || '')}</span>
  <h1>在终端里找 ${esc(AGENT)}</h1>
  <p class="lede">${code(pitch().lede)}</p>
  <div class="term" id="install"><button class="copy" data-copy="${esc(install)}">复制</button>
   <div class="row"><span class="p">$</span><span>${esc(install)}</span></div>
   <div class="row"><span class="p">$</span><span>herald login</span><span class="c">  # 飞书登录，或用本人给你的密钥</span></div>
   <div class="row"><span class="p">$</span><span>herald help start</span></div>
  </div>
  <p class="req">需要 Node.js 18 或更新版本。macOS、Linux 和 Windows（WSL）都可以。</p>
 </section>

 <section class="block" id="start"><h2>三步上手</h2><p class="sub">不知道怎么做时，直接问；知道要跑什么时，自己提交更快。</p>
  <div class="steps">
   ${pitch().steps.slice(0, 3).map((st, i) => `<div class="step"><div class="n">0${i + 1}</div><h4>${esc(st.title)}</h4><p>${code(st.text)}</p></div>`).join('\n   ')}
  </div>
 </section>

 <section class="block" id="commands"><h2>命令</h2><p class="sub">点开看完整用法；和 <code>herald help &lt;命令&gt;</code> 的内容一致。</p>
  <div class="cols">${groups || '<p class="sub">暂时取不到命令列表，请用 herald help。</p>'}</div>
 </section>

 <section class="block" id="guides"><h2>指南</h2><p class="sub">也可以在终端里用 <code>herald help &lt;主题&gt;</code> 查看。</p>${topics}</section>

 <section class="block" id="changelog"><h2>更新记录</h2><p class="sub">终端里：<code>herald changelog</code>。更新后第一次运行也会显示这次改了什么。</p>
  <ol class="log" id="log">${log}</ol>${rel.length > 6 ? '<button class="more" id="more">显示全部更新</button>' : ''}
 </section>

 <section class="block"><div class="agents">给 agent：<code>curl -s ${esc(url)}/cli</code> 返回这一页的纯文本版；更新记录在 <code>${esc(url)}/cli/changelog</code>（加 <code>?format=json</code> 取 JSON）。</div></section>
 <footer>${esc(AGENT)} CLI${h ? ` ${esc(h.version)}` : ''} · 账号由本人开通 · <a href="${esc(url)}/cli/install.sh">install.sh</a></footer>
</div>
<script>
document.querySelectorAll('.copy').forEach(b=>b.onclick=()=>{navigator.clipboard.writeText(b.dataset.copy).then(()=>{b.textContent='已复制';setTimeout(()=>b.textContent='复制',1500)})});
const m=document.getElementById('more');if(m)m.onclick=()=>{document.getElementById('log').classList.add('all');m.remove()};
</script></body></html>`;
}

// ---- routes and the release announcement --------------------------------------------------------------------------

export function siteRoutes(app: any, publicUrl: () => string) {
 const page = async (req: any, reply: any) => {
  const url = publicUrl(), h = await help(url), rel = releases();
  const wantsHtml = /text\/html/.test(String(req.headers.accept || ''));
  reply.header('cache-control', 'public, max-age=300');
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
  reply.header('cache-control', 'public, max-age=60');
  return req.query?.format === 'json' ? list : reply.type('text/plain; charset=utf-8').send(changelogText(list));
 });
}

/** The CLI version the served client carries. */
const servedVersion = () => /const VERSION = '(\d+\.\d+\.\d+)'/.exec(cliText())?.[1] || '';

/** Posts the changelog of releases not yet announced to the release chat (once per release; first run: the latest only). */
export function announceRelease() {
 const conf = CLI_CONF().releaseChat, version = servedVersion();
 if (!conf?.chatId || !version) return;
 const done = String(getSetting('cliAnnounced', '') || '');
 if (done === version) return;
 const all = releases(), current = all.find(r => r.version === version);
 if (!current) return;
 const fresh = done ? all.filter(r => vnum(r.version) > vnum(done) && vnum(r.version) <= vnum(version)) : [current];
 const c = credential(conf.space, 'feishu');
 if (!c?.enabled) return;
 const url = String(profile.publicUrl || '').replace(/\/+$/, '');
 const text = `${AGENT} CLI 更新到 ${version}（${current.date}）。下次运行 herald 会自动更新。\n\n`
  + fresh.map(r => `${r.version}\n${r.items.map(i => '· ' + plain(i)).join('\n')}`).join('\n\n')
  + `\n\n全部更新记录：${url}/cli#changelog（终端里 herald changelog）`;
 enqueue({platform: 'feishu', configSpace: conf.space, appId: c.appId, chatId: conf.chatId}, text, {kind: 'message'});
 setSetting('cliAnnounced', version);
 event('config', `CLI ${version} 的更新记录已发到发布群`, conf.space);
}
