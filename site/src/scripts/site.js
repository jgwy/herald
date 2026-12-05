// Herald landing page behaviour. No dependencies. Every feature is optional: without JS the page is complete.
(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Header: shadow after scrolling; the dark variant turns light once the hero is out of view; mobile menu.
  const header = $('[data-header]');
  if (header) {
    const dark = header.classList.contains('site-header--dark');
    const hero = $('.hero');
    const onScroll = () => {
      header.classList.toggle('is-scrolled', scrollY > 8);
      if (dark && hero) header.classList.toggle('site-header--dark', hero.getBoundingClientRect().bottom > header.offsetHeight);
    };
    addEventListener('scroll', onScroll, {passive: true});
    onScroll();
    const toggle = $('[data-nav-toggle]', header);
    if (toggle) {
      const set = open => { header.classList.toggle('is-open', open); toggle.setAttribute('aria-expanded', String(open)); };
      toggle.addEventListener('click', () => set(!header.classList.contains('is-open')));
      $$('.nav a', header).forEach(a => a.addEventListener('click', () => set(false)));
      addEventListener('keydown', e => { if (e.key === 'Escape' && header.classList.contains('is-open')) { set(false); toggle.focus(); } });
    }
  }

  // Copy buttons: data-copy holds the text; announce through the button's live label.
  $$('[data-copy]').forEach(btn => {
    const label = btn.getAttribute('aria-label') || 'Copy';
    const done = btn.dataset.copied || 'Copied';
    btn.addEventListener('click', async () => {
      const text = btn.dataset.copy || (btn.parentElement.querySelector('pre, code') || {}).innerText || '';
      try { await navigator.clipboard.writeText(text); }
      catch {
        const t = document.createElement('textarea');
        t.value = text; t.setAttribute('readonly', ''); t.style.position = 'fixed'; t.style.opacity = '0';
        document.body.appendChild(t); t.select();
        try { document.execCommand('copy'); } catch {}
        t.remove();
      }
      btn.classList.add('is-copied'); btn.setAttribute('aria-label', done);
      const live = $('[data-live]'); if (live) live.textContent = done;
      clearTimeout(btn._t);
      btn._t = setTimeout(() => { btn.classList.remove('is-copied'); btn.setAttribute('aria-label', label); }, 1800);
    });
  });

  // Tabs (code sample): roving tabindex, arrow keys.
  $$('[data-tabs]').forEach(root => {
    const tabs = $$('[role="tab"]', root);
    const select = (tab, focus) => {
      tabs.forEach(t => {
        const on = t === tab;
        t.setAttribute('aria-selected', String(on)); t.tabIndex = on ? 0 : -1;
        const panel = document.getElementById(t.getAttribute('aria-controls'));
        if (panel) panel.hidden = !on;
      });
      if (focus) tab.focus();
    };
    tabs.forEach((t, i) => {
      t.addEventListener('click', () => select(t));
      t.addEventListener('keydown', e => {
        const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
        if (d) { e.preventDefault(); select(tabs[(i + d + tabs.length) % tabs.length], true); }
        if (e.key === 'Home') { e.preventDefault(); select(tabs[0], true); }
        if (e.key === 'End') { e.preventDefault(); select(tabs[tabs.length - 1], true); }
      });
    });
  });

  // FAQ accordion: buttons with aria-expanded / aria-controls; answers collapse with a grid-rows transition.
  $$('[data-faq] .faq__btn').forEach(btn => {
    const panel = document.getElementById(btn.getAttribute('aria-controls'));
    if (!panel) return;
    const set = open => { btn.setAttribute('aria-expanded', String(open)); panel.classList.toggle('is-closed', !open); };
    set(btn.getAttribute('aria-expanded') === 'true');
    btn.addEventListener('click', () => set(btn.getAttribute('aria-expanded') !== 'true'));
  });

  // Architecture image: fall back to the HTML diagram if the SVG is missing.
  $$('[data-arch]').forEach(fig => {
    const img = $('img', fig);
    const fail = () => fig.classList.add('is-fallback');
    if (img) { img.addEventListener('error', fail); if (img.complete && !img.naturalWidth) fail(); }
  });

  // Reveal on scroll.
  const reveal = $$('[data-reveal]');
  if (reduced || !('IntersectionObserver' in window)) reveal.forEach(el => el.classList.add('is-visible'));
  else {
    const io = new IntersectionObserver(entries => entries.forEach(e => {
      if (e.isIntersecting) { e.target.classList.add('is-visible'); io.unobserve(e.target); }
    }), {rootMargin: '0px 0px -8% 0px', threshold: 0.08});
    reveal.forEach(el => io.observe(el));
  }

  // Hero demo: a scripted sequence that loops while visible. Reduced motion: shown complete, no animation.
  const demo = $('[data-demo]');
  if (demo && !reduced) {
    const steps = [ // [data-s name, class, wait before (ms)]
      ['ask', 'in', 500], ['reply', 'in', 900], ['reply', 'done', 1300], ['dm', 'in', 1100], ['ok', 'in', 1700],
      ['run', 'in', 900], ['l1', 'in', 450], ['l2', 'in', 550], ['l3', 'in', 650], ['l4', 'in', 750], ['l5', 'in', 800], ['run', 'done', 600],
      ['done', 'in', 700], ['done', 'done', 1200], [null, null, 5200],
    ];
    const els = name => $$(`[data-s="${name}"]`, demo);
    let i = 0, timer = 0, running = false;
    const reset = () => $$('[data-s]', demo).forEach(el => el.classList.remove('in', 'done'));
    const tick = () => {
      if (!running) return;
      if (i >= steps.length) { i = 0; reset(); }
      const [name, cls, wait] = steps[i];
      timer = setTimeout(() => {
        if (name) els(name).forEach(el => el.classList.add(cls));
        i++; tick();
      }, wait);
    };
    const start = () => { if (!running) { running = true; tick(); } };
    const stop = () => { running = false; clearTimeout(timer); };
    demo.classList.add('is-anim');
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(([e]) => (e.isIntersecting && !document.hidden ? start() : stop()), {threshold: 0.2}).observe(demo);
      document.addEventListener('visibilitychange', () => (document.hidden ? stop() : demo.getBoundingClientRect().top < innerHeight && start()));
    } else start();
  }
})();
