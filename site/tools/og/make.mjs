import { writeFileSync } from 'node:fs';
const A = new URL('../../src/assets/', import.meta.url).pathname;
const copy = {
  en: { lang: 'en', h1a: 'Your own AI agent,', h1b: 'on your own server.',
        sub: 'Open source and self-hosted. Every task sandboxed; risky steps wait for your approval.',
        tags: ['Feishu/Lark · QQ · WeChat', 'CLI', 'Dashboard'], badge: 'v0.1.0 · Open source',
        card: ['Task 7f3a · sandboxed', 'Merging into main needs your OK.', 'approve ab12cd', 'Approved · running'] },
  zh: { lang: 'zh-CN', h1a: '你的 AI 智能体，', h1b: '跑在你自己的服务器上',
        sub: '开源、自托管。每个任务独立沙箱运行，高风险操作等你一句“批准”。',
        tags: ['飞书 · QQ · 微信', '命令行', '控制台'], badge: 'v0.1.0 · 开源',
        card: ['任务 7f3a · 沙箱中', '合并到 main 需要你确认', '批准 ab12cd', '已批准 · 继续执行'] },
};
for (const [k, c] of Object.entries(copy)) {
  const zh = k === 'zh';
  writeFileSync(new URL(`./og-${k}.html`, import.meta.url), `<!doctype html><html lang="${c.lang}"><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0}
html,body{width:1200px;height:630px;overflow:hidden;background:#070a14}
body{font-family:-apple-system,BlinkMacSystemFont,"Inter","Segoe UI","PingFang SC","Hiragino Sans GB",sans-serif;color:#eef1f8;position:relative;-webkit-font-smoothing:antialiased}
.bg{position:absolute;inset:0;background:
 radial-gradient(620px 420px at 8% -8%, rgba(99,102,241,.42), transparent 70%),
 radial-gradient(560px 420px at 92% 18%, rgba(139,92,246,.30), transparent 70%),
 radial-gradient(640px 380px at 86% 112%, rgba(34,211,238,.26), transparent 70%),
 linear-gradient(180deg,#0a0e1d 0%,#070a14 100%)}
.grid{position:absolute;inset:0;background-image:linear-gradient(rgba(255,255,255,.055) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.055) 1px,transparent 1px);background-size:48px 48px;background-position:-1px -1px;
 -webkit-mask-image:radial-gradient(900px 520px at 70% 40%, #000 10%, transparent 75%)}
.top{position:absolute;left:72px;right:72px;top:60px;display:flex;align-items:center;justify-content:space-between}
.brand{display:flex;align-items:center;gap:16px;font-size:34px;font-weight:700;letter-spacing:-.02em}
.brand img{width:52px;height:52px;filter:drop-shadow(0 8px 24px rgba(99,102,241,.55))}
.badge{font-size:18px;font-weight:500;color:#c7d2fe;padding:9px 18px;border-radius:999px;border:1px solid rgba(165,180,252,.28);background:rgba(99,102,241,.12)}
.main{position:absolute;left:72px;right:72px;top:${zh ? 196 : 190}px}
h1{font-size:${zh ? 68 : 76}px;line-height:1.1;font-weight:${zh ? 700 : 750};letter-spacing:${zh ? '0.01em' : '-.035em'}}
h1 .g{background:linear-gradient(90deg,#a5b4fc 0%,#c4b5fd 42%,#67e8f9 100%);-webkit-background-clip:text;background-clip:text;color:transparent;display:inline-block;padding-bottom:.08em}
p{margin-top:${zh ? 34 : 30}px;font-size:${zh ? 27 : 26}px;line-height:1.45;color:#a3acc2;letter-spacing:${zh ? '.02em' : '-.005em'}}
.foot{position:absolute;left:72px;right:72px;bottom:54px;display:flex;align-items:center;justify-content:space-between}
.tags{display:flex;gap:10px}
.tag{font-size:17px;color:#c9d0e0;padding:8px 15px;border-radius:10px;border:1px solid rgba(255,255,255,.10);background:rgba(255,255,255,.04)}
.url{font-size:19px;color:#7f89a3;font-weight:500;letter-spacing:.01em}
.url b{color:#67e8f9;font-weight:500}
.card{position:absolute;right:72px;top:146px;width:318px;padding:18px;border-radius:18px;background:linear-gradient(180deg,rgba(23,29,54,.82),rgba(14,19,38,.82));border:1px solid rgba(165,180,252,.22);box-shadow:0 30px 60px -20px rgba(0,0,0,.6),0 0 0 1px rgba(255,255,255,.02) inset,0 0 80px -20px rgba(99,102,241,.5);transform:rotate(-1.5deg)}
.ch{display:flex;align-items:center;gap:8px;font-size:15px;color:#7f89a3;padding-bottom:12px;border-bottom:1px solid rgba(255,255,255,.07)}
.dot{width:8px;height:8px;border-radius:50%;background:#22d3ee;box-shadow:0 0 10px #22d3ee}
.b1{margin-top:14px;display:flex;gap:10px;align-items:flex-start}
.b1 img{width:30px;height:30px;flex:none}
.b1 div{font-size:17px;line-height:1.4;color:#dfe4f1;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.08);padding:9px 13px;border-radius:4px 14px 14px 14px}
.b2{margin-top:12px;display:flex;justify-content:flex-end}
.b2 div{font-size:17px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#fff;background:linear-gradient(135deg,#6366f1,#8b5cf6 60%,#7c3aed);padding:9px 14px;border-radius:14px 4px 14px 14px;box-shadow:0 8px 24px -8px rgba(139,92,246,.8)}
.ok{margin-top:14px;display:flex;align-items:center;gap:8px;font-size:15px;color:#67e8f9;font-weight:500}
.bar{position:absolute;left:0;right:0;bottom:0;height:5px;background:linear-gradient(90deg,#6366f1,#8b5cf6 45%,#22d3ee)}
</style></head><body>
<div class="bg"></div><div class="grid"></div>
<div class="top"><div class="brand"><img src="file://${A}logo.svg" alt="">Herald</div><div class="badge">${c.badge}</div></div>
<div class="main"><h1>${c.h1a}<br><span class="g">${c.h1b}</span></h1><p>${c.sub}</p></div>
<div class="foot"><div class="tags">${c.tags.map(t => `<span class="tag">${t}</span>`).join('')}</div><div class="url"><b>herald.astrollect.com</b></div></div>
<div class="card"><div class="ch"><span class="dot"></span>${c.card[0]}</div><div class="b1"><img src="file://${A}logo.svg" alt=""><div>${c.card[1]}</div></div><div class="b2"><div>${c.card[2]}</div></div><div class="ok"><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="#67e8f9" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="8"/><path d="M6.5 10.2l2.4 2.3 4.6-4.8"/></svg>${c.card[3]}</div></div>
<div class="bar"></div>
</body></html>`);
}
