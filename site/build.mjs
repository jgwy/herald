// Builds the Herald website into dist/: copies src/ (landing page, styles, scripts, assets), renders the
// documentation (../docs/en, ../docs/zh) and the changelog (../CHANGELOG.md) into the docs layout, writes the
// per-language search indexes, sitemap.xml, robots.txt and 404.html, then checks every internal link and anchor.
// Exits non-zero on a missing page or a broken link.

import { readFileSync, writeFileSync, mkdirSync, rmSync, cpSync, existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Marked, Renderer } from 'marked';
import GithubSlugger from 'github-slugger';
import { highlight, langLabel } from './highlight.mjs';

const SITE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SITE, '..');                    // the Herald repository
const SRC = join(SITE, 'src');
const DIST = join(SITE, 'dist');
const ORIGIN = 'https://herald.astrollect.com';
const REPO = 'https://github.com/jgwy/herald';
const LANGS = ['en', 'zh'];
const COPY_EXCLUDE = new Set(['partials', 'templates', 'docs-template.html']);

// ---------------------------------------------------------------------------------------------------------------
// Navigation: the sidebar order, short labels and groups. Every docs/<lang>/*.md must be listed here (and the other
// way round), so a new page can't silently go missing from the sidebar.

const NAV = [
  { group: { en: 'Get started', zh: '开始使用' }, pages: [
    { slug: 'README', en: 'Overview', zh: '概览' },
    { slug: 'getting-started', en: 'Getting started', zh: '快速开始' },
    { slug: 'concepts', en: 'Concepts', zh: '概念' },
    { slug: 'configuration', en: 'Configuration', zh: '配置' },
    { slug: 'operations', en: 'Operations', zh: '运维' },
    { slug: 'cli', en: 'CLI', zh: '命令行' },
  ] },
  { group: { en: 'Developers', zh: '开发者' }, pages: [
    { slug: 'extensions', en: 'Extensions', zh: '扩展' },
    { slug: 'channels', en: 'Channels', zh: '渠道' },
    { slug: 'harnesses', en: 'Harnesses', zh: '执行器' },
    { slug: 'permissions', en: 'Permissions', zh: '权限' },
    { slug: 'integrations', en: 'Integrations', zh: '集成' },
    { slug: 'development', en: 'Development', zh: '开发' },
  ] },
];
const ORDER = NAV.flatMap((g) => g.pages.map((p) => ({ ...p, group: g.group })));

const T = {
  en: {
    docs: 'Docs', onThisPage: 'On this page', prev: 'Previous', next: 'Next', edit: 'Edit this page on GitHub',
    search: 'Search docs', searchPlaceholder: 'Search the documentation…', noResults: 'No results for',
    searchHint: 'Type to search titles, headings and text.', menu: 'Menu', closeMenu: 'Close menu', skip: 'Skip to content',
    changelog: 'Changelog', project: 'Project', github: 'GitHub', copy: 'Copy', copied: 'Copied', langName: 'English',
    otherLang: '中文', switchLabel: 'Language', toTop: 'Back to top', docsNav: 'Documentation', breadcrumb: 'Breadcrumb',
    navigate: 'to navigate', select: 'to open', close: 'to close', release: 'Release',
  },
  zh: {
    docs: '文档', onThisPage: '本页内容', prev: '上一页', next: '下一页', edit: '在 GitHub 上编辑此页',
    search: '搜索文档', searchPlaceholder: '搜索文档…', noResults: '没有找到',
    searchHint: '输入关键词，搜索标题、小节和正文。', menu: '目录', closeMenu: '关闭目录', skip: '跳到正文',
    changelog: '更新日志', project: '项目', github: 'GitHub', copy: '复制', copied: '已复制', langName: '中文',
    otherLang: 'English', switchLabel: '语言', toTop: '回到顶部', docsNav: '文档导航', breadcrumb: '路径',
    navigate: '选择', select: '打开', close: '关闭', release: '版本',
  },
};

// ---------------------------------------------------------------------------------------------------------------
// Helpers

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, '&');
const stripTags = (html) => decode(html.replace(/<[^>]+>/g, ''));
const squash = (s) => s.replace(/\s+/g, ' ').trim();
const docUrl = (lang, slug) => (slug === 'README' ? `/docs/${lang}/` : `/docs/${lang}/${slug}/`);
const write = (file, content) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content); };
const errors = [];

function summary(text, max = 160) {
  text = squash(text);
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const sentence = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('。'), cut.lastIndexOf('；'));
  if (sentence > max * 0.5) return cut.slice(0, sentence + 1);
  const space = cut.lastIndexOf(' ');
  return (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[,;:，、：\s]+$/, '') + '…';
}

function partial(name, fallback) {
  const file = join(SRC, 'partials', name);
  if (existsSync(file)) return readFileSync(file, 'utf8');
  console.warn(`  note: src/partials/${name} not found, using a placeholder`);
  return fallback;
}

const placeholderHeader = (lang) => `<header class="site-header placeholder-header"><div class="ph-inner">
  <a class="ph-brand" href="${lang === 'zh' ? '/zh/' : '/'}">Herald</a>
  <nav class="ph-nav" aria-label="Main"><a href="${docUrl(lang, 'README')}">${T[lang].docs}</a><a href="/changelog/">${T[lang].changelog}</a><a href="${REPO}">GitHub</a></nav>
</div></header>`;
const placeholderFooter = (lang) => `<footer class="site-footer placeholder-footer"><div class="ph-inner">
  <span>Herald · ${lang === 'zh' ? '开源自托管智能体平台' : 'open-source, self-hosted agent platform'}</span><a href="${REPO}">GitHub</a>
</div></footer>`;

const icon = {
  menu: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" fill="none"/></svg>',
  close: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" fill="none"/></svg>',
  search: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="11" cy="11" r="6.5" stroke="currentColor" stroke-width="1.8" fill="none"/><path d="M16 16l4 4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  copy: '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><rect x="8.5" y="8.5" width="11" height="11" rx="2.2" stroke="currentColor" stroke-width="1.7" fill="none"/><path d="M15.5 8.5V6.7a2.2 2.2 0 0 0-2.2-2.2H6.7a2.2 2.2 0 0 0-2.2 2.2v6.6a2.2 2.2 0 0 0 2.2 2.2h1.8" stroke="currentColor" stroke-width="1.7" fill="none"/></svg>',
  check: '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>',
  arrowL: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M15 6l-6 6 6 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>',
  arrowR: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M9 6l6 6-6 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>',
  edit: '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" fill="none"/></svg>',
  globe: '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.6" fill="none"/><path d="M3.5 12h17M12 3.5c2.5 2.6 3.6 5.4 3.6 8.5s-1.1 5.9-3.6 8.5c-2.5-2.6-3.6-5.4-3.6-8.5s1.1-5.9 3.6-8.5z" stroke="currentColor" stroke-width="1.6" fill="none"/></svg>',
  note: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.7" fill="none"/><path d="M12 11v5.5M12 7.6v.1" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  tip: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.3 1.1 2.2h5c0-.9.4-1.6 1.1-2.2A6 6 0 0 0 12 3z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" fill="none"/></svg>',
  warning: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 4l9 16H3l9-16z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" fill="none"/><path d="M12 10v4.5M12 17.3v.1" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
};

// ---------------------------------------------------------------------------------------------------------------
// Markdown rendering. `ctx` is the page being rendered; the renderer reads it to resolve links and collect headings.

let ctx = null;
const SLUG_BY_FILE = new Map();   // 'docs/en/concepts.md' → { lang, slug }
const PAGE_INFO = new Map();      // '/docs/en/concepts/' → { title, sections: Map(id → heading text) }, filled by a first pass

// A link written as a file name ("[concepts.md](concepts.md)", "[permissions.md](permissions.md#fences)") is shown
// with the target page's title, plus the section heading when it points at one ("Permissions › Fences").
function pageLabel(url) {
  const [path, anchor] = url.split('#');
  const info = PAGE_INFO.get(path);
  if (!info) return null;
  if (!anchor) return info.title;
  const section = info.sections.get(decodeURIComponent(anchor));
  return section ? `${info.title} › ${section.replace(/^\d+(\.\d+)*\.?\s+/, '')}` : info.title;
}
const CHANGELOG_URL = { en: '/changelog/', zh: '/zh/changelog/' };

function resolveHref(href) {
  if (/^(https?:|mailto:|tel:)/i.test(href)) return { href, external: true };
  if (href.startsWith('#')) {
    ctx.links.push({ page: ctx.url, anchor: decodeURIComponent(href.slice(1)), raw: href });
    return { href };
  }
  const [pathPart, anchor = ''] = href.split('#');
  const target = posix.normalize(posix.join(posix.dirname(ctx.file), decodeURI(pathPart)));
  const page = SLUG_BY_FILE.get(target);
  if (page) return { href: docUrl(page.lang, page.slug) + (anchor ? `#${anchor}` : '') };
  if (target === 'CHANGELOG.md') return { href: CHANGELOG_URL.en + (anchor ? `#${anchor}` : '') };
  if (target === 'CHANGELOG.zh-CN.md') return { href: CHANGELOG_URL.zh + (anchor ? `#${anchor}` : '') };
  if (target.startsWith('..') || !existsSync(join(ROOT, target))) {
    errors.push(`${ctx.file}: link to a missing file: ${href}`);
    return { href };
  }
  const isDir = statSync(join(ROOT, target)).isDirectory();
  return { href: `${REPO}/${isDir ? 'tree' : 'blob'}/main/${target.replace(/\/$/, '')}${anchor ? `#${anchor}` : ''}`, external: true };
}

const SAFE_TAGS = new Set(['a', 'b', 'br', 'code', 'details', 'div', 'em', 'i', 'img', 'kbd', 'p', 'picture', 'pre', 'samp',
  'small', 'source', 'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'u', 'var', 'wbr']);

const CALLOUT_WORDS = [
  [/^(warning|caution|danger|important|careful|注意|警告|小心|重要)/i, 'warning'],
  [/^(tip|hint|提示|建议|小贴士)/i, 'tip'],
];

const renderer = {
  heading({ tokens, depth }) {
    const html = this.parser.parseInline(tokens);
    const text = squash(stripTags(html));
    const id = ctx.slugger.slug(text);
    ctx.ids.add(id);
    if (depth === 1 && !ctx.title) { ctx.title = text; return ''; }   // the h1 is rendered by the layout
    if (depth === 2 || depth === 3) ctx.toc.push({ depth, id, text, html: html.replace(/<a [^>]*>|<\/a>/g, '') });
    ctx.sections.push({ id, text, depth });
    return `<h${depth} id="${esc(id)}">${html}<a class="hash" href="#${esc(id)}" aria-label="${esc(text)} – permalink">#</a></h${depth}>\n`;
  },
  code({ text, lang }) {
    const l = (lang || '').trim().split(/\s+/)[0].toLowerCase();
    const label = langLabel(l);
    return `<div class="code-block${label ? '' : ' no-label'}" data-lang="${esc(l || 'text')}">` +
      (label ? `<div class="code-head"><span class="code-lang">${esc(label)}</span></div>` : '') +
      `<button class="copy-btn" type="button" aria-label="${T[ctx.lang].copy}" data-copied="${T[ctx.lang].copied}">${icon.copy}${icon.check}<span class="copy-text">${T[ctx.lang].copy}</span></button>` +
      `<pre tabindex="0"><code class="lang-${esc(l || 'text')}">${highlight(text.replace(/\n$/, ''), l)}</code></pre></div>\n`;
  },
  // Raw HTML passes through only for real HTML elements; a placeholder like <id> in prose is shown as text, the way
  // a reader of the Markdown source expects (GitHub drops it, which hides the word).
  html({ text }) {
    const tag = text.match(/^<\/?([a-zA-Z][\w-]*)/);
    if (tag && !SAFE_TAGS.has(tag[1].toLowerCase())) return esc(text);
    return text;
  },
  // Task-list boxes ("- [ ] …") are read-only; give them a name so screen readers don't announce a bare checkbox.
  checkbox({ checked }) {
    const label = ctx.lang === 'zh' ? (checked ? '已完成' : '待检查') : (checked ? 'Done' : 'To check');
    return `<input type="checkbox" disabled${checked ? ' checked' : ''} aria-label="${label}"> `;
  },
  codespan({ text }) {
    return `<code class="inline">${esc(text)}</code>`;
  },
  table(token) {
    if (ctx.slug === 'README' && token.header.length === 2 && token.rows.every((r) => r[0].tokens.length === 1 && r[0].tokens[0].type === 'link')) {
      const cards = token.rows.map((r) => {
        const link = r[0].tokens[0];
        const { href } = resolveHref(link.href);
        ctx.links.push({ href });
        return `<a class="doc-card" href="${esc(href)}"><span class="doc-card-title">${this.parser.parseInline(link.tokens)}${icon.arrowR}</span><span class="doc-card-text">${this.parser.parseInline(r[1].tokens)}</span></a>`;
      });
      return `<div class="doc-cards">${cards.join('')}</div>\n`;
    }
    // Short cells ("是", "yes", "建议", a number) never wrap: in a narrow scrolling table they would break per character.
    const html = Renderer.prototype.table.call(this, token).replace(/<(td|th)([^>]*)>([\s\S]*?)<\/\1>/g, (m, tag, attrs, body) =>
      [...squash(stripTags(body))].length <= 6 ? `<${tag}${attrs} class="short">${body}</${tag}>` : m);
    return `<div class="table-wrap" tabindex="0" role="region" aria-label="${ctx.lang === 'zh' ? '表格' : 'Table'}">${html}</div>\n`;
  },
  blockquote({ tokens }) {
    let body = this.parser.parse(tokens).trim();
    let kind = 'note';
    const alert = body.match(/^<p>\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i);
    if (alert) {
      const k = alert[1].toLowerCase();
      kind = k === 'tip' ? 'tip' : k === 'note' ? 'note' : 'warning';
      body = '<p>' + body.slice(alert[0].length);
    } else {
      const lead = body.match(/^<p><strong>([^<]+)<\/strong>/);
      if (lead) for (const [re, k] of CALLOUT_WORDS) if (re.test(lead[1].trim())) { kind = k; break; }
    }
    return `<aside class="callout callout-${kind}" role="note"><span class="callout-icon">${icon[kind]}</span><div class="callout-body">${body}</div></aside>\n`;
  },
  link({ href, title, tokens }) {
    let text = this.parser.parseInline(tokens);
    const r = resolveHref(href);
    const plain = squash(stripTags(text));
    if (!r.external && (plain === href || /\.md(#.*)?$/.test(plain))) {
      const label = pageLabel(r.href.startsWith('#') ? ctx.url + r.href : r.href);
      if (label) text = esc(label);
    }
    if (!r.external && !href.startsWith('#')) ctx.links.push({ href: r.href });
    return `<a href="${esc(r.href)}"${title ? ` title="${esc(title)}"` : ''}${r.external ? ' class="ext"' : ''}>${text}</a>`;
  },
};

const marked = new Marked({ gfm: true, renderer });

function renderMarkdown(md, page) {
  ctx = { ...page, slugger: new GithubSlugger(), ids: new Set(), toc: [], sections: [], links: [], title: '' };
  // Drop everything before the h1 (the "[中文](../zh/…)" language line): the layout has its own switch.
  const tokens = marked.lexer(md);
  const h1 = tokens.findIndex((t) => t.type === 'heading' && t.depth === 1);
  const body = h1 > 0 ? tokens.slice(h1) : tokens;
  // …and the "**English** | [简体中文](…)" line right under it, the convention of the repository's root files.
  const langLine = body.findIndex((t, i) => i > 0 && t.type === 'paragraph');
  if (langLine > 0 && body.slice(1, langLine).every((t) => t.type === 'space')
    && /^(\*\*English\*\*|\[English\]\()[^\n]*\|/.test(body[langLine].raw.trim())) body.splice(langLine, 1);
  const firstPara = body.find((t) => t.type === 'paragraph');
  const description = firstPara ? summary(stripTags(marked.parseInline(firstPara.text))) : '';
  body.links = tokens.links;
  const html = marked.parser(body);
  return { ...ctx, html, description };
}

// ---------------------------------------------------------------------------------------------------------------
// Layout

function head({ lang, title, description, canonical, alternates, ogImage }) {
  return `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${ORIGIN}${canonical}">
${(alternates || []).map((a) => `<link rel="alternate" hreflang="${a.hreflang}" href="${ORIGIN}${a.href}">`).join('\n')}
<meta property="og:type" content="article">
<meta property="og:site_name" content="Herald">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${ORIGIN}${canonical}">
<meta property="og:image" content="${ORIGIN}/assets/${ogImage || `og-${lang}.png`}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:locale" content="${lang === 'zh' ? 'zh_CN' : 'en_US'}">
<meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="#ffffff">
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/assets/favicon-32.png" type="image/png" sizes="32x32">
<link rel="apple-touch-icon" href="/assets/apple-touch-icon.png">
<link rel="stylesheet" href="/styles/tokens.css">
${HAS_SITE_CSS ? '<link rel="stylesheet" href="/styles/site.css">\n' : ''}<link rel="stylesheet" href="/styles/docs.css">`;
}

function sidebar(lang, current) {
  const t = T[lang];
  const groups = NAV.map((g) => `<div class="nav-group"><p class="nav-group-title">${esc(g.group[lang])}</p><ul>${g.pages.map((p) => {
    const active = current === p.slug;
    return `<li><a href="${docUrl(lang, p.slug)}"${active ? ' aria-current="page" class="active"' : ''}>${esc(p[lang])}</a></li>`;
  }).join('')}</ul></div>`).join('');
  return `<aside class="docs-sidebar" id="docs-sidebar" aria-label="${t.docsNav}">
  <div class="sidebar-head">
    <span class="sidebar-title">${t.docs}</span>
    <button class="icon-btn drawer-close" type="button" data-drawer-close aria-label="${t.closeMenu}">${icon.close}</button>
  </div>
  <button class="search-trigger" type="button" data-search-open aria-haspopup="dialog">${icon.search}<span>${t.search}</span><kbd class="kbd-hint" aria-hidden="true">⌘K</kbd></button>
  <nav class="sidebar-nav" aria-label="${t.docsNav}">${groups}
    <div class="nav-group"><p class="nav-group-title">${t.project}</p><ul>
      <li><a href="${CHANGELOG_URL[lang]}"${current === 'changelog' ? ' aria-current="page" class="active"' : ''}>${t.changelog}</a></li>
      <li><a href="${REPO}" class="ext">GitHub</a></li>
    </ul></div>
  </nav>
  <div class="sidebar-foot"><span class="version-pill">v${VERSION}</span></div>
</aside>`;
}

function toc(lang, items) {
  if (!items.length) return '<aside class="docs-toc" aria-hidden="true"></aside>';
  return `<aside class="docs-toc"><nav aria-label="${T[lang].onThisPage}" class="toc-nav">
  <p class="toc-title">${T[lang].onThisPage}</p>
  <ul>${items.map((i) => `<li class="toc-l${i.depth}"><a href="#${esc(i.id)}" data-toc="${esc(i.id)}">${i.html}</a></li>`).join('')}</ul>
  <a class="toc-top" href="#top">${T[lang].toTop}</a>
</nav></aside>`;
}

function searchDialog(lang) {
  const t = T[lang];
  return `<div class="search-overlay" id="search" hidden>
  <div class="search-dialog" role="dialog" aria-modal="true" aria-label="${t.search}">
    <div class="search-bar">${icon.search}
      <input id="search-input" type="search" autocomplete="off" spellcheck="false" placeholder="${t.searchPlaceholder}"
        role="combobox" aria-expanded="false" aria-controls="search-results" aria-autocomplete="list" aria-label="${t.search}">
      <button class="search-esc" type="button" data-search-close aria-label="${t.close}">Esc</button>
    </div>
    <ul id="search-results" class="search-results" role="listbox" aria-label="${t.search}"></ul>
    <p class="search-empty" id="search-empty" aria-live="polite">${t.searchHint}</p>
    <div class="search-foot" aria-hidden="true"><span><kbd>↑</kbd><kbd>↓</kbd> ${t.navigate}</span><span><kbd>↵</kbd> ${t.select}</span><span><kbd>Esc</kbd> ${t.close}</span></div>
  </div>
</div>`;
}

function layout(p) {
  const { lang, t = T[p.lang] } = p;
  const langSwitch = p.altUrl
    ? `<a class="lang-switch" href="${p.altUrl}" hreflang="${p.altLang}" lang="${p.altLang}">${icon.globe}<span>${T[p.altLang].langName}</span></a>`
    : '';
  const section = p.slug === 'changelog' ? CHANGELOG_URL[lang] : docUrl(lang, 'README');   // the header link to mark as current
  const header = HEADER[lang].replaceAll('{{alt_url}}', p.altUrl || (lang === 'zh' ? '/' : '/zh/'))
    .replace(`class="nav__link" href="${section}"`, `class="nav__link" href="${section}" aria-current="page"`);
  return `<!doctype html>
<html lang="${lang === 'zh' ? 'zh-CN' : 'en'}">
<head>
${head({ lang, title: p.headTitle, description: p.description, canonical: p.url, alternates: p.alternates })}
<script>document.documentElement.classList.add('js')</script>
</head>
<body class="docs-page" id="top">
<a class="skip-link" href="#main">${t.skip}</a>
${header}
<div class="docs-subbar">
  <button class="subbar-menu" type="button" data-drawer-open aria-controls="docs-sidebar" aria-expanded="false">${icon.menu}<span>${t.menu}</span></button>
  <span class="subbar-title">${esc(p.navLabel)}</span>
  <button class="icon-btn" type="button" data-search-open aria-haspopup="dialog" aria-label="${t.search}">${icon.search}</button>
</div>
<div class="drawer-backdrop" data-drawer-close hidden></div>
<div class="docs-shell">
${sidebar(lang, p.slug)}
<main class="docs-main" id="main" tabindex="-1">
  <div class="docs-topline">
    <nav class="breadcrumb" aria-label="${t.breadcrumb}"><ol>
      <li><a href="${docUrl(lang, 'README')}"${p.slug === 'README' ? ' aria-current="page"' : ''}>${t.docs}</a></li>
      ${p.group && p.slug !== 'README' ? `<li><span>${esc(p.group)}</span></li>` : ''}
      ${p.slug === 'README' ? '' : `<li><a href="${p.url}" aria-current="page">${esc(p.navLabel)}</a></li>`}
    </ol></nav>
    ${langSwitch}
  </div>
  <article class="prose" data-pagefind-body>
    <header class="page-head">
      ${p.eyebrow ? `<p class="eyebrow">${esc(p.eyebrow)}</p>` : ''}
      <h1 id="${esc(p.h1Id)}">${esc(p.title)}</h1>
      ${p.lede ? `<p class="lede">${p.lede}</p>` : ''}
    </header>
    ${p.html}
  </article>
  <div class="page-meta">
    <a class="edit-link" href="${p.editUrl}">${icon.edit}<span>${t.edit}</span></a>
  </div>
  ${p.prev || p.next ? `<nav class="pager" aria-label="${t.prev} / ${t.next}">
    ${p.prev ? `<a class="pager-link prev" href="${p.prev.url}" rel="prev"><span class="pager-dir">${icon.arrowL}${t.prev}</span><span class="pager-title">${esc(p.prev.label)}</span></a>` : '<span></span>'}
    ${p.next ? `<a class="pager-link next" href="${p.next.url}" rel="next"><span class="pager-dir">${t.next}${icon.arrowR}</span><span class="pager-title">${esc(p.next.label)}</span></a>` : '<span></span>'}
  </nav>` : ''}
</main>
${toc(lang, p.toc)}
</div>
${FOOTER[lang]}
${searchDialog(lang)}
<script type="application/json" id="docs-config">${JSON.stringify({ lang, index: `/docs/${lang}/search-index.json`, noResults: t.noResults, hint: t.searchHint, copied: t.copied, copy: t.copy })}</script>
${HAS_SITE_JS ? '<script src="/scripts/site.js" defer></script>\n' : ''}<script src="/scripts/docs.js" defer></script>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------------------------------------------
// Build

console.log('herald site build');
rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });
cpSync(SRC, DIST, { recursive: true, filter: (src) => !COPY_EXCLUDE.has(relative(SRC, src).split(/[\\/]/)[0]) });

const HAS_SITE_CSS = existsSync(join(SRC, 'styles', 'site.css'));
const HAS_SITE_JS = existsSync(join(SRC, 'scripts', 'site.js'));
const HEADER = Object.fromEntries(LANGS.map((l) => [l, partial(`header.${l}.html`, placeholderHeader(l))]));
const FOOTER = Object.fromEntries(LANGS.map((l) => [l, partial(`footer.${l}.html`, placeholderFooter(l))]));
const CHANGELOG = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
const VERSION = (CHANGELOG.match(/^## \[(\d+\.\d+\.\d+)\]/m) || [, '0.0.0'])[1];

// Every page on disk must be in NAV, and every NAV page on disk, in both languages.
for (const lang of LANGS) {
  const files = readdirSync(join(ROOT, 'docs', lang)).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, ''));
  for (const f of files) if (!ORDER.some((p) => p.slug === f)) errors.push(`docs/${lang}/${f}.md is not in the sidebar (NAV in build.mjs)`);
  for (const p of ORDER) {
    if (!files.includes(p.slug)) errors.push(`missing page: docs/${lang}/${p.slug}.md`);
    else SLUG_BY_FILE.set(`docs/${lang}/${p.slug}.md`, { lang, slug: p.slug });
  }
}

// First pass: every page's title and section headings, so a link written as a file name can show them.
for (const lang of LANGS) for (const p of ORDER) {
  const file = `docs/${lang}/${p.slug}.md`;
  if (!SLUG_BY_FILE.has(file)) continue;
  const r = renderMarkdown(readFileSync(join(ROOT, file), 'utf8'), { lang, slug: p.slug, file, url: docUrl(lang, p.slug) });
  PAGE_INFO.set(docUrl(lang, p.slug), { title: r.title, sections: new Map(r.sections.map((x) => [x.id, x.text])) });
}
for (const lang of LANGS) PAGE_INFO.set(CHANGELOG_URL[lang], { title: T[lang].changelog, sections: new Map() });

const pages = [];
const sitemap = [];
for (const lang of LANGS) {
  const other = lang === 'en' ? 'zh' : 'en';
  const index = [];
  const present = ORDER.filter((p) => SLUG_BY_FILE.has(`docs/${lang}/${p.slug}.md`));
  present.forEach((p, i) => {
    const file = `docs/${lang}/${p.slug}.md`;
    const url = docUrl(lang, p.slug);
    const r = renderMarkdown(readFileSync(join(ROOT, file), 'utf8'), { lang, slug: p.slug, file, url });
    if (!r.title) errors.push(`${file}: no "# Title" heading`);
    const hasOther = SLUG_BY_FILE.has(`docs/${other}/${p.slug}.md`);
    const altUrl = hasOther ? docUrl(other, p.slug) : null;
    const alternates = [{ hreflang: lang, href: url }];
    if (hasOther) alternates.push({ hreflang: other, href: altUrl });
    alternates.push({ hreflang: 'x-default', href: docUrl('en', p.slug) });
    const nav = (q) => q && { url: docUrl(lang, q.slug), label: q[lang] };
    const html = layout({
      lang, slug: p.slug, url, altUrl, altLang: other, alternates, title: r.title, html: r.html, toc: r.toc,
      headTitle: p.slug === 'README' ? `${r.title} · Herald` : `${r.title} · Herald docs`,
      description: r.description, navLabel: p[lang], group: p.group[lang], eyebrow: p.slug === 'README' ? `Herald v${VERSION}` : p.group[lang],
      h1Id: [...r.ids][0], prev: nav(present[i - 1]), next: nav(present[i + 1]),
      editUrl: `${REPO}/edit/main/${file}`,
    });
    write(join(DIST, url, 'index.html'), html);
    pages.push({ url, file, links: r.links, ids: r.ids });
    sitemap.push({ url, alternates });

    // Search index: one record per section (the intro, then every h2/h3/h4), text without tags.
    const parts = r.html.split(/(?=<h[234] id=")/);
    for (const part of parts) {
      const m = part.match(/^<h([234]) id="([^"]+)">([\s\S]*?)<a class="hash"/);
      const text = squash(stripTags(m ? part.slice(m[0].length).replace(/^[^<]*<\/a><\/h\d>/, '') : part));
      if (!m && !text) continue;
      index.push({ p: r.title, l: p[lang], u: url + (m ? `#${decode(m[2])}` : ''), h: m ? squash(stripTags(m[3])) : '', x: text.slice(0, 4000) });
    }
  });
  write(join(DIST, 'docs', lang, 'search-index.json'), JSON.stringify(index));
  console.log(`  docs/${lang}: ${present.length} pages, ${index.length} search records`);
}

// Changelog: CHANGELOG.md at /changelog/ and its Chinese translation CHANGELOG.zh-CN.md at /zh/changelog/.
{
  const SOURCES = { en: 'CHANGELOG.md', zh: 'CHANGELOG.zh-CN.md' };
  const have = LANGS.filter((l) => existsSync(join(ROOT, SOURCES[l])));
  const alternates = have.map((l) => ({ hreflang: l, href: CHANGELOG_URL[l] }));
  if (have.length > 1) alternates.push({ hreflang: 'x-default', href: CHANGELOG_URL.en });
  for (const lang of have) {
    const other = lang === 'en' ? 'zh' : 'en';
    const url = CHANGELOG_URL[lang];
    const r = renderMarkdown(readFileSync(join(ROOT, SOURCES[lang]), 'utf8'), { lang, slug: 'changelog', file: SOURCES[lang], url });
    const html = layout({
      lang, slug: 'changelog', url, altUrl: have.includes(other) ? CHANGELOG_URL[other] : null, altLang: other,
      alternates: have.length > 1 ? alternates : [], title: r.title, html: r.html, toc: r.toc,
      headTitle: `${r.title} · Herald`, description: r.description || T[lang].changelog, navLabel: T[lang].changelog,
      group: T[lang].project, eyebrow: `${T[lang].release} v${VERSION}`, h1Id: [...r.ids][0], editUrl: `${REPO}/edit/main/${SOURCES[lang]}`,
    });
    write(join(DIST, url, 'index.html'), html);
    pages.push({ url, file: SOURCES[lang], links: r.links, ids: r.ids });
    sitemap.push({ url, alternates: have.length > 1 ? alternates : [] });
  }
  console.log(`  changelog: ${have.length} page(s)`);
}

// Anchors inside docs links (in-page and across pages) must exist.
const idsByUrl = new Map(pages.map((p) => [p.url, p.ids]));
for (const p of pages) {
  for (const l of p.links) {
    if (l.anchor !== undefined) { if (!p.ids.has(l.anchor)) errors.push(`${p.file}: no heading for anchor ${l.raw}`); continue; }
    const [u, a] = l.href.split('#');
    if (!u.startsWith('/')) continue;
    const ids = idsByUrl.get(u);
    if (!ids) { if (u.startsWith('/docs/')) errors.push(`${p.file}: link to a missing page ${l.href}`); continue; }
    if (a && !ids.has(decodeURIComponent(a))) errors.push(`${p.file}: ${u} has no heading for #${a}`);
  }
}

// 404, robots, sitemap
write(join(DIST, '404.html'), notFound());
write(join(DIST, 'robots.txt'), `User-agent: *\nAllow: /\n\nSitemap: ${ORIGIN}/sitemap.xml\n`);
{
  const landing = [];
  if (existsSync(join(DIST, 'index.html'))) {
    const alt = existsSync(join(DIST, 'zh', 'index.html'))
      ? [{ hreflang: 'en', href: '/' }, { hreflang: 'zh', href: '/zh/' }, { hreflang: 'x-default', href: '/' }] : [];
    landing.push({ url: '/', alternates: alt });
    if (alt.length) landing.push({ url: '/zh/', alternates: alt });
  }
  const today = new Date().toISOString().slice(0, 10);
  const urls = [...landing, ...sitemap].map((s) => `  <url>\n    <loc>${ORIGIN}${s.url}</loc>\n    <lastmod>${today}</lastmod>\n${s.alternates
    .map((a) => `    <xhtml:link rel="alternate" hreflang="${a.hreflang}" href="${ORIGIN}${a.href}"/>\n`).join('')}  </url>`);
  write(join(DIST, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls.join('\n')}\n</urlset>\n`);
  console.log(`  sitemap.xml: ${urls.length} URLs`);
}

// Final check over all of dist/: every internal href/src (and our own absolute URLs in meta tags) must resolve to a
// file, and every #anchor to an id in the target page.
const htmlFiles = [];
(function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, e.name);
    if (e.isDirectory()) walk(f); else if (e.name.endsWith('.html')) htmlFiles.push(f);
  }
})(DIST);
const idCache = new Map();
const idsOf = (file) => {
  if (!idCache.has(file)) idCache.set(file, new Set([...readFileSync(file, 'utf8').matchAll(/\sid="([^"]+)"/g)].map((m) => decode(m[1]))));
  return idCache.get(file);
};
const fileFor = (urlPath) => {
  const p = join(DIST, decodeURI(urlPath));
  if (existsSync(p) && statSync(p).isFile()) return p;
  if (existsSync(join(p, 'index.html'))) return join(p, 'index.html');
  return null;
};
let checked = 0;
for (const file of htmlFiles) {
  const html = readFileSync(file, 'utf8').replace(/<script[\s\S]*?<\/script>/g, '');
  const rel = '/' + relative(DIST, file).split(/[\\/]/).join('/');
  const base = rel.endsWith('index.html') ? rel.slice(0, -'index.html'.length) : rel;
  const refs = [...html.matchAll(/\s(?:href|src)="([^"]*)"/g)].map((m) => m[1])
    .concat([...html.matchAll(/\scontent="(https:\/\/herald\.astrollect\.com\/[^"]*)"/g)].map((m) => m[1]));
  for (let ref of refs) {
    ref = decode(ref);
    if (ref.startsWith(ORIGIN)) ref = ref.slice(ORIGIN.length) || '/';
    if (!ref || /^(https?:|mailto:|tel:|data:|javascript:|\/\/)/i.test(ref)) continue;
    if (ref.includes('{{')) continue;
    checked++;
    const [pathPart, anchor] = ref.split('#');
    const target = pathPart ? fileFor(posix.resolve(base, pathPart.split('?')[0])) : file;
    if (!target) { errors.push(`${rel}: broken link ${ref}`); continue; }
    if (anchor && anchor !== 'top' && target.endsWith('.html') && !idsOf(target).has(decodeURIComponent(anchor))) errors.push(`${rel}: broken anchor ${ref}`);
  }
}
console.log(`  link check: ${htmlFiles.length} HTML files, ${checked} internal links and assets checked`);

if (errors.length) {
  console.error(`\n${errors.length} problem(s):`);
  for (const e of [...new Set(errors)]) console.error('  ✗ ' + e);
  process.exit(1);
}
console.log('done → dist/');

function notFound() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Page not found · Herald</title>
<meta name="robots" content="noindex">
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/assets/favicon-32.png" type="image/png" sizes="32x32">
<link rel="stylesheet" href="/styles/tokens.css">
${HAS_SITE_CSS ? '<link rel="stylesheet" href="/styles/site.css">\n' : ''}<link rel="stylesheet" href="/styles/docs.css">
</head>
<body class="docs-page notfound-page">
${HEADER.en.replaceAll('{{alt_url}}', '/zh/')}
<main class="notfound" id="main">
  <p class="notfound-code" aria-hidden="true">404</p>
  <h1>Page not found</h1>
  <p class="notfound-zh" lang="zh-CN">页面不存在</p>
  <p class="notfound-text">The page you asked for isn't here. It may have moved when the docs were reorganised.<br>
  <span lang="zh-CN">你要找的页面不在这里，可能是文档调整时换了位置。</span></p>
  <div class="notfound-links">
    <a class="btn-primary" href="/docs/en/">Documentation</a>
    <a class="btn-secondary" href="/docs/zh/" lang="zh-CN">中文文档</a>
    <a class="btn-secondary" href="/">Home · 首页</a>
  </div>
</main>
${FOOTER.en}
</body>
</html>
`;
}
