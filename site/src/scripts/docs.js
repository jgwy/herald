// Herald docs: search dialog (⌘K / Ctrl+K / "/"), table-of-contents scroll-spy, mobile drawer, code copy buttons.
// No dependencies. The build writes /docs/<lang>/search-index.json and a #docs-config JSON block on every page.
(() => {
  'use strict';

  const cfgEl = document.getElementById('docs-config');
  const cfg = cfgEl ? JSON.parse(cfgEl.textContent) : { lang: 'en', index: '/docs/en/search-index.json' };
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

  // A polite live region for short announcements ("Copied", result counts).
  const live = document.createElement('div');
  live.className = 'sr-only';
  live.setAttribute('aria-live', 'polite');
  live.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap';
  document.body.appendChild(live);
  const announce = (msg) => { live.textContent = ''; setTimeout(() => { live.textContent = msg; }, 30); };

  function trapTab(e, container) {
    if (e.key !== 'Tab') return;
    const items = $$(FOCUSABLE, container).filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  // ------------------------------------------------------------------------------------------------------------
  // Mobile drawer

  const sidebar = $('#docs-sidebar');
  const backdrop = $('.drawer-backdrop');
  const openers = $$('[data-drawer-open]');
  const mobile = window.matchMedia('(max-width: 960px)');
  let drawerReturn = null;

  function setDrawer(open) {
    if (!sidebar) return;
    sidebar.classList.toggle('open', open);
    if (backdrop) backdrop.hidden = !open;
    document.body.classList.toggle('drawer-locked', open);
    openers.forEach((b) => b.setAttribute('aria-expanded', String(open)));
    if (open) {
      sidebar.setAttribute('role', 'dialog');
      sidebar.setAttribute('aria-modal', 'true');
      drawerReturn = document.activeElement;
      const target = $('a[aria-current="page"]', sidebar) || $(FOCUSABLE, sidebar);
      setTimeout(() => target && target.focus({ preventScroll: false }), reduceMotion.matches ? 0 : 60);
    } else {
      sidebar.removeAttribute('role');
      sidebar.removeAttribute('aria-modal');
      if (drawerReturn && document.contains(drawerReturn)) drawerReturn.focus();
      drawerReturn = null;
    }
  }
  const drawerOpen = () => !!sidebar && sidebar.classList.contains('open');

  openers.forEach((b) => b.addEventListener('click', () => setDrawer(!drawerOpen())));
  $$('[data-drawer-close]').forEach((b) => b.addEventListener('click', () => setDrawer(false)));
  if (sidebar) {
    sidebar.addEventListener('keydown', (e) => {
      if (!drawerOpen()) return;
      if (e.key === 'Escape') { e.preventDefault(); setDrawer(false); }
      else trapTab(e, sidebar);
    });
    // Following a link inside the drawer closes it (same-page anchors included).
    sidebar.addEventListener('click', (e) => { if (drawerOpen() && e.target.closest('a[href]')) setDrawer(false); });
    // Keep the active sidebar entry in view on load.
    const active = $('a[aria-current="page"]', sidebar);
    const nav = $('.sidebar-nav', sidebar);
    if (active && nav && !mobile.matches) {
      const top = active.offsetTop - nav.clientHeight / 2;
      if (top > 0) nav.scrollTop = top;
    }
  }
  const onBreakpoint = () => { if (!mobile.matches && drawerOpen()) setDrawer(false); };
  if (mobile.addEventListener) mobile.addEventListener('change', onBreakpoint); else mobile.addListener(onBreakpoint);

  // ------------------------------------------------------------------------------------------------------------
  // Code copy buttons

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
    } catch (_) { /* fall back */ }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    ta.remove();
    return ok;
  }

  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('.copy-btn');
    if (!btn) return;
    const code = btn.parentElement.querySelector('pre code');
    if (!code) return;
    // Shell blocks: drop a leading "$ " prompt so the copied text runs as is.
    let text = code.innerText.replace(/\n$/, '');
    const lang = btn.parentElement.dataset.lang;
    if (/^(bash|sh|shell|console|zsh)$/.test(lang || '') && /^\$ /m.test(text)) {
      text = text.split('\n').filter((l) => !l.trim() || /^\$ /.test(l)).map((l) => l.replace(/^\$ /, '')).join('\n');
    }
    if (!(await copyText(text))) return;
    const label = btn.querySelector('.copy-text');
    const copied = btn.dataset.copied || cfg.copied || 'Copied';
    const copy = cfg.copy || 'Copy';
    btn.classList.add('done');
    if (label) label.textContent = copied;
    btn.setAttribute('aria-label', copied);
    announce(copied);
    clearTimeout(btn._t);
    btn._t = setTimeout(() => {
      btn.classList.remove('done');
      if (label) label.textContent = copy;
      btn.setAttribute('aria-label', copy);
    }, 1800);
  });

  // ------------------------------------------------------------------------------------------------------------
  // Table of contents scroll-spy

  const tocLinks = $$('.toc-nav a[data-toc]');
  if (tocLinks.length) {
    const byId = new Map(tocLinks.map((a) => [a.dataset.toc, a]));
    const heads = tocLinks.map((a) => document.getElementById(a.dataset.toc)).filter(Boolean);
    let current = null;
    let ticking = false;
    const offset = () => {
      const v = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop);
      return (Number.isFinite(v) ? v : 96) + 8;
    };
    const update = () => {
      ticking = false;
      const line = offset();
      let id = heads.length ? heads[0].id : null;
      for (const h of heads) { if (h.getBoundingClientRect().top <= line) id = h.id; else break; }
      // At the very bottom, the last heading wins even when it can't reach the top.
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2 && heads.length) id = heads[heads.length - 1].id;
      if (window.scrollY < 40) id = heads.length ? heads[0].id : null;
      if (id === current) return;
      if (current && byId.get(current)) { byId.get(current).classList.remove('active'); byId.get(current).removeAttribute('aria-current'); }
      current = id;
      const a = id && byId.get(id);
      if (a) {
        a.classList.add('active');
        a.setAttribute('aria-current', 'location');
        // Keep the active entry visible inside a long TOC.
        const box = a.closest('.docs-toc');
        if (box && box.scrollHeight > box.clientHeight) {
          const r = a.getBoundingClientRect();
          const b = box.getBoundingClientRect();
          if (r.top < b.top + 40 || r.bottom > b.bottom - 40) box.scrollTop += r.top - b.top - b.height / 3;
        }
      }
    };
    const onScroll = () => { if (!ticking) { ticking = true; requestAnimationFrame(update); } };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    update();
  }

  // ------------------------------------------------------------------------------------------------------------
  // Search

  const overlay = $('#search');
  const input = $('#search-input');
  const list = $('#search-results');
  const empty = $('#search-empty');
  if (!overlay || !input || !list) return;

  let records = null;
  let loading = null;
  let results = [];
  let selected = -1;
  let searchReturn = null;

  const fold = (s) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
  const escHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const isCJK = (s) => /[぀-ヿ㐀-鿿豈-﫿]/.test(s);

  function load() {
    if (records) return Promise.resolve(records);
    if (!loading) {
      loading = fetch(cfg.index, { credentials: 'same-origin' })
        .then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); })
        .then((data) => {
          records = data.map((r) => ({ ...r, fp: fold(r.p), fl: fold(r.l || ''), fh: fold(r.h || ''), fx: fold(r.x || '') }));
          return records;
        })
        .catch((err) => { loading = null; throw err; });
    }
    return loading;
  }

  // Terms: whitespace-separated words; a run of CJK characters is also split into overlapping pairs so that a
  // query like "权限审批" matches "权限" and "审批" even when the text puts other words between them.
  function terms(q) {
    const out = [];
    for (const w of fold(q).split(/\s+/).filter(Boolean)) {
      if (w.length >= 3 && /^[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]+$/.test(w)) {
        for (let i = 0; i < w.length - 1; i++) out.push({ t: w.slice(i, i + 2), soft: true });
      } else out.push({ t: w, soft: false });
    }
    const seen = new Set();
    return out.filter((x) => !seen.has(x.t) && seen.add(x.t));
  }

  // Plain words must all match; CJK pairs (some of which straddle two words, like "限审") need 60% to match.
  function score(r, ts, phrase) {
    let s = 0;
    let soft = 0;
    let softHit = 0;
    for (const { t, soft: isSoft } of ts) {
      let hit = 0;
      if (r.fh.includes(t)) hit += r.fh.startsWith(t) ? 14 : 10;
      if (r.fp.includes(t) || r.fl.includes(t)) hit += 6;
      const i = r.fx.indexOf(t);
      if (i >= 0) hit += 3 + (i < 160 ? 1 : 0);
      if (isSoft) { soft++; if (hit) softHit++; } else if (!hit) return 0;
      s += hit;
    }
    if (soft && softHit < Math.ceil(soft * 0.6)) return 0;
    if (ts.length > 1 && phrase) {
      if (r.fh.includes(phrase)) s += 12;
      else if (r.fx.includes(phrase)) s += 5;
    }
    if (!r.h) s += 1;   // the page intro is a good landing spot for page-name queries
    return s;
  }

  function snippet(r, ts) {
    const text = r.x || '';
    const f = r.fx;
    let pos = -1;
    for (const t of ts) { const i = f.indexOf(t); if (i >= 0 && (pos < 0 || i < pos)) pos = i; }
    const radius = isCJK(text) ? 50 : 90;
    if (pos < 0) return text.slice(0, radius * 2);
    const start = Math.max(0, pos - radius / 3);
    let cut = text.slice(start, start + radius * 2);
    if (start > 0) cut = '…' + cut.replace(/^\S*\s/, '');
    if (start + radius * 2 < text.length) cut += '…';
    return cut;
  }

  function mark(text, ts) {
    const html = escHtml(text);
    if (!ts.length) return html;
    const re = new RegExp(`(${ts.map((t) => escRe(escHtml(t))).sort((a, b) => b.length - a.length).join('|')})`, 'gi');
    return html.replace(re, '<mark>$1</mark>');
  }

  function render(q) {
    const query = q.trim();
    list.innerHTML = '';
    selected = -1;
    if (!query) {
      results = [];
      empty.hidden = false;
      empty.textContent = cfg.hint || '';
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      return;
    }
    const tobj = terms(query);
    const ts = tobj.map((x) => x.t);
    const phrase = fold(query);
    results = records
      .map((r) => ({ r, s: score(r, tobj, phrase) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 30);

    if (!results.length) {
      empty.hidden = false;
      empty.textContent = `${cfg.noResults || 'No results for'} “${query}”`;
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      announce(empty.textContent);
      return;
    }
    empty.hidden = true;

    // Group by page, in order of each page's best hit; at most 6 sections per page.
    const groups = new Map();
    for (const x of results) {
      if (!groups.has(x.r.l)) groups.set(x.r.l, []);
      const g = groups.get(x.r.l);
      if (g.length < 6) g.push(x);
    }
    const flat = [];
    let n = 0;
    const frag = document.createDocumentFragment();
    for (const [label, items] of groups) {
      const head = document.createElement('li');
      head.className = 'search-group';
      head.setAttribute('role', 'presentation');
      head.textContent = label;
      frag.appendChild(head);
      for (const { r } of items) {
        const li = document.createElement('li');
        li.id = `sr-${n++}`;
        li.setAttribute('role', 'option');
        li.setAttribute('aria-selected', 'false');
        const title = r.h ? `${mark(r.h, ts)}` : `${mark(r.p, ts)}`;
        const crumb = r.h ? ` <span class="sr-page">· ${escHtml(r.l)}</span>` : '';
        li.innerHTML = `<a href="${escHtml(r.u)}" tabindex="-1"><span class="sr-title">${title}${crumb}</span>` +
          `<span class="sr-text">${mark(snippet(r, ts), ts)}</span></a>`;
        frag.appendChild(li);
        flat.push(li);
      }
    }
    list.appendChild(frag);
    results = flat;
    input.setAttribute('aria-expanded', 'true');
    select(0);
    announce(`${flat.length}`);
  }

  function select(i) {
    if (!results.length) return;
    if (selected >= 0 && results[selected]) results[selected].setAttribute('aria-selected', 'false');
    selected = (i + results.length) % results.length;
    const li = results[selected];
    li.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', li.id);
    li.scrollIntoView({ block: 'nearest' });
  }

  function go(li) {
    const a = li && li.querySelector('a');
    if (!a) return;
    const url = new URL(a.href, location.href);
    closeSearch(false);
    if (url.pathname === location.pathname && url.hash) {
      location.hash = url.hash;   // same page: jump, and let the browser move focus/scroll
    } else {
      location.href = a.href;
    }
  }

  function openSearch() {
    if (!overlay.hidden) { input.focus(); input.select(); return; }
    if (drawerOpen()) setDrawer(false);
    searchReturn = document.activeElement;
    overlay.hidden = false;
    document.body.classList.add('drawer-locked');
    input.focus();
    input.select();
    load().then(() => render(input.value)).catch(() => {
      empty.hidden = false;
      empty.textContent = cfg.lang === 'zh' ? '搜索索引加载失败。' : 'The search index could not be loaded.';
    });
  }

  function closeSearch(restore = true) {
    if (overlay.hidden) return;
    overlay.hidden = true;
    document.body.classList.remove('drawer-locked');
    if (restore && searchReturn && document.contains(searchReturn)) searchReturn.focus();
    searchReturn = null;
  }

  $$('[data-search-open]').forEach((b) => b.addEventListener('click', openSearch));
  $$('[data-search-close]').forEach((b) => b.addEventListener('click', () => closeSearch()));
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) closeSearch(); });

  let timer = 0;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (records) render(input.value); else load().then(() => render(input.value)).catch(() => {}); }, 60);
  });

  overlay.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeSearch(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); select(selected + 1); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); select(selected - 1); return; }
    if (e.key === 'Enter' && document.activeElement === input) {
      e.preventDefault();
      if (selected >= 0) {
        const li = results[selected];
        if (e.metaKey || e.ctrlKey) { window.open(li.querySelector('a').href, '_blank', 'noopener'); return; }
        go(li);
      }
      return;
    }
    trapTab(e, overlay);
  });

  list.addEventListener('click', (e) => {
    const li = e.target.closest('[role="option"]');
    if (!li || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    go(li);
  });
  list.addEventListener('mousemove', (e) => {
    const li = e.target.closest('[role="option"]');
    if (li) { const i = results.indexOf(li); if (i >= 0 && i !== selected) select(i); }
  });

  // Global shortcuts: ⌘K / Ctrl+K anywhere; "/" when not typing in a field.
  document.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) || document.activeElement.isContentEditable;
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (overlay.hidden) openSearch(); else closeSearch();
    } else if (e.key === '/' && !typing && overlay.hidden && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      openSearch();
    }
  });

  // Show the right shortcut hint: ⌘K on Apple platforms, Ctrl K elsewhere.
  const apple = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
  if (!apple) $$('.kbd-hint').forEach((k) => { k.textContent = 'Ctrl K'; });

  // Warm the index on first hover/focus of a search trigger so the dialog opens with results ready.
  $$('[data-search-open]').forEach((b) => {
    const warm = () => { load().catch(() => {}); };
    b.addEventListener('pointerenter', warm, { once: true });
    b.addEventListener('focus', warm, { once: true });
  });
})();
