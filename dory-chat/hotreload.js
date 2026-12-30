
// Dory Chat hot reload (Rattle-proved mid-chat hot-loader, 2026-12-29):
// - CSS edits apply LIVE mid-chat via cache-busted <link> swap (zero reload, zero stream drop).
// - Backend module hot-swaps apply in-process on the server mid-chat (subtle status toast only).
// - Frontend JS/HTML edits wait until Dory finishes replying & you pause typing, preserving drafts/pictures.
(() => {
  'use strict';
  const KEY = 'dory.hotreload.draft', PICTURES = 'dory.hotreload.pictures', SCROLL = 'dory.hotreload.scroll';
  const box = () => document.getElementById('prompt');
  const flow = () => document.getElementById('flow');
  try {
    const saved = sessionStorage.getItem(KEY), pictures = JSON.parse(sessionStorage.getItem(PICTURES) || '[]');
    const savedScroll = Number(sessionStorage.getItem(SCROLL));
    sessionStorage.removeItem(KEY);
    sessionStorage.removeItem(PICTURES);
    sessionStorage.removeItem(SCROLL);
    const p = box();
    if (saved && p && !p.value) { p.value = saved; p.dispatchEvent(new Event('input', {bubbles: true})); }
    if (Array.isArray(pictures) && pictures.length) window.DoryPictures?.put(pictures);
    if (Number.isFinite(savedScroll) && savedScroll > 0) {
      setTimeout(() => { const f = flow(); if (f) f.scrollTop = savedScroll; }, 120);
    }
  } catch {}
  window.addEventListener('pagehide', () => {
    try {
      const p = box(), f = flow(), pictures = window.DoryPictures?.list() || [];
      if (p?.value) sessionStorage.setItem(KEY, p.value);
      if (pictures.length) sessionStorage.setItem(PICTURES, JSON.stringify(pictures));
      if (f?.scrollTop) sessionStorage.setItem(SCROLL, String(f.scrollTop));
    } catch {}
  });

  function showToast(text, isErr, {sticky = false, reloadBtn = false} = {}) {
    try {
      let el = document.getElementById('dory-hotload-toast');
      if (!el) {
        el = document.createElement('div');
        el.id = 'dory-hotload-toast';
        el.style.cssText = 'position:fixed;bottom:14px;right:14px;z-index:9999;padding:6px 12px;border-radius:999px;font-size:12px;font-family:system-ui,sans-serif;display:flex;align-items:center;gap:8px;transition:opacity .25s;box-shadow:0 4px 16px rgba(0,0,0,.35);';
        document.body.appendChild(el);
      }
      el.style.pointerEvents = reloadBtn ? 'auto' : 'none';
      el.style.background = isErr ? 'rgba(160,35,35,.92)' : 'rgba(20,90,65,.92)';
      el.style.color = '#fff';
      el.replaceChildren(document.createTextNode(text));
      if (reloadBtn) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = 'Reload now';
        b.style.cssText = 'border:1px solid rgba(255,255,255,.45);background:rgba(255,255,255,.15);color:#fff;border-radius:999px;padding:2px 8px;font-size:11px;cursor:pointer;';
        b.onclick = () => location.reload();
        el.appendChild(b);
      }
      el.style.opacity = '1';
      clearTimeout(el._t);
      if (!sticky) el._t = setTimeout(() => { el.style.opacity = '0'; }, 3400);
    } catch {}
  }

  function swapCssLive(ver) {
    try {
      for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
        const href = link.getAttribute('href') || '';
        const base = href.split('?')[0];
        if (!base || !base.startsWith('/')) continue;
        link.setAttribute('href', base + '?v=' + ver);
      }
    } catch {}
  }

  let version = null, cssVer = null, modVer = null, feVer = null, errKey = null, typed = 0, notifiedFeVer = null;
  document.addEventListener('input', () => { typed = Date.now(); }, true);
  const generating = () => { const s = document.getElementById('send'); return Boolean(s && s.classList.contains('stop')); };
  const safeToReloadPage = () => !generating() && !window.DoryPictures?.busy() && Date.now() - typed > 2500;

  async function tick() {
    let wait = 1500;
    try {
      const hs = await fetch('/hotload/state', {cache: 'no-store'});
      if (hs.ok) {
        const st = await hs.json();
        if (cssVer === null) { cssVer = st.cssVersion; modVer = st.moduleVersion; feVer = st.frontendVersion; }
        else {
          if (st.cssVersion !== cssVer) {
            cssVer = st.cssVersion;
            swapCssLive(cssVer);
            showToast('Live CSS updated (gen ' + st.gen + (st.rattleVerified ? ' · Rattle' : '') + ')', false);
          }
          if (st.moduleVersion !== modVer) {
            modVer = st.moduleVersion;
            const fname = st.lastEvent?.file || 'module';
            showToast('Hot-loaded ' + fname + ' mid-chat (gen ' + st.gen + (st.rattleVerified ? ' · Rattle' : '') + ')', false);
          }
          if (st.lastError && st.lastError.at !== errKey) {
            errKey = st.lastError.at;
            showToast('Kept live gen ' + st.gen + ': edit error in ' + st.lastError.file, true);
          }
          if (st.frontendVersion !== feVer) {
            if (safeToReloadPage()) return location.reload();
            if (notifiedFeVer !== st.frontendVersion) {
              notifiedFeVer = st.frontendVersion;
              showToast('GUI update ready (gen ' + st.gen + (st.rattleVerified ? ' · Rattle' : '') + ') — auto-reloads when idle', false, {sticky: true, reloadBtn: true});
            }
          }
        }
      }
      const r = await fetch('/version', {cache: 'no-store'});
      if (!r.ok) throw new Error(String(r.status));
      const v = (await r.text()).trim();
      if (version === null) version = v;
      else if (v !== version) {
        const [oldFiles, oldKey] = version.split('.');
        const [newFiles, newKey] = v.split('.');
        if (oldKey !== newKey && safeToReloadPage()) return location.reload();
        if (oldFiles !== newFiles && feVer === null && safeToReloadPage()) return location.reload();
      }
    } catch { wait = 1000; }
    setTimeout(tick, wait);
  }
  setTimeout(tick, 1200);
})();
