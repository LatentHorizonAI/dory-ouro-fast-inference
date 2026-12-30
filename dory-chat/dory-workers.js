'use strict';
// Shows which local AI workers are loaded, where they run, and gives one-click options to close zombie/stray workers.
window.DoryWorkers = (() => {
  function words({ workers = [], checked } = {}) {
    const n = workers.length, own = workers.find(w => w.own), doing = { loading: ' · loading', stopping: ' · closing' }[own?.state] || '';
    if (!n) return { text: checked === false ? 'Could not check for local AI workers' : '', on: false, title: '', orphans: 0, closable: 0 };
    const lines = workers.map(w => w.who + (w.pid ? ' [PID ' + w.pid + ']' : '') + (w.location ? ' (' + w.location + ')' : '') + (w.about ? ': ' + w.about : ''));
    if (checked === false) lines.push('Other programs could not be checked.');
    let text;
    const orphans = workers.filter(w => w.orphan).length;
    const closable = workers.filter(w => !w.own && w.closable).length;
    if (n === 1 && own) {
      text = 'Loaded: ' + (own.model || 'Dory') + ' · ' + (own.location || 'This laptop') + doing;
    } else if (n === 1) {
      text = workers[0].orphan
        ? '1 zombie worker (' + (workers[0].model || 'Dory') + ')'
        : '1 other worker (' + workers[0].who + ': ' + (workers[0].model || 'Dory') + ')';
    } else {
      const mine = own ? ' · this app: ' + (own.model || 'Dory') + ' (' + (own.location || 'This laptop') + ')' + doing : '';
      const zomb = orphans ? ' · ' + orphans + (orphans === 1 ? ' zombie' : ' zombies') : '';
      text = n + ' local workers' + mine + zomb;
    }
    return { text, on: true, title: lines.join('\n'), orphans, closable };
  }
  const look =
    '#doryWorkersWrap{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:2px;position:relative}' +
    '#doryWorkers{display:inline-flex;align-items:center;gap:6px;color:var(--mute);font-size:12px;font-weight:400;background:transparent;border:1px solid transparent;border-radius:999px;padding:1px 7px 1px 4px;cursor:pointer;line-height:1.4}' +
    '#doryWorkers:hover{color:var(--t,#e6edf7);background:#1b2633;border-color:#2c3b4c}' +
    '#doryWorkers:empty{display:none}' +
    '#doryWorkers.on::before{content:"";display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--a);flex:none}' +
    '#doryWorkers.hasOrphan::before{background:#f59e0b}' +
    '#doryCloseZombies{font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid #8a4b22;background:#3a2010;color:#ffd09e;cursor:pointer;line-height:1.3}' +
    '#doryCloseZombies:hover{background:#4f2b14}#doryCloseZombies:disabled{opacity:.55;cursor:default}' +
    '#doryWorkersPop{position:fixed;z-index:1200;min-width:300px;max-width:440px;background:#121923;border:1px solid #2f4052;border-radius:12px;box-shadow:0 12px 32px rgba(0,0,0,.55);padding:12px;color:#e6edf7;font-size:13px}' +
    '#doryWorkersPop[hidden]{display:none}' +
    '#doryWorkersPop .dwHead{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;font-weight:600;font-size:13px}' +
    '#doryWorkersPop .dwList{display:flex;flex-direction:column;gap:7px;max-height:260px;overflow:auto}' +
    '#doryWorkersPop .dwItem{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 9px;border-radius:8px;background:#182230;border:1px solid #253445}' +
    '#doryWorkersPop .dwItem.orphan{border-color:#7c471b;background:#261b12}' +
    '#doryWorkersPop .dwMeta{min-width:0;flex:1}#doryWorkersPop .dwTitle{font-weight:600;font-size:12.5px;display:flex;align-items:center;gap:6px;flex-wrap:wrap}' +
    '#doryWorkersPop .dwSub{color:var(--mute,#94a3b8);font-size:11.5px;margin-top:2px;overflow-wrap:anywhere}' +
    '#doryWorkersPop .dwTag{font-size:10.5px;padding:1px 6px;border-radius:999px;background:#233548;color:#b8d7f5}' +
    '#doryWorkersPop .dwTag.z{background:#4d2810;color:#ffc98b}#doryWorkersPop .dwTag.svc{background:#252c38;color:#9fb0c5}' +
    '#doryWorkersPop .dwBtn{font-size:11.5px;padding:4px 9px;border-radius:7px;border:1px solid #35495e;background:#1e2c3b;color:#dce8f5;cursor:pointer;flex:none}' +
    '#doryWorkersPop .dwBtn:hover{background:#2a3d52}#doryWorkersPop .dwBtn.danger{border-color:#7d3333;background:#3a191c;color:#ffb4b4}' +
    '#doryWorkersPop .dwBtn.danger:hover{background:#4e2125}#doryWorkersPop .dwBtn:disabled{opacity:.5;cursor:default}' +
    '#doryWorkersPop .dwFoot{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px;padding-top:8px;border-top:1px solid #243242}' +
    '#doryWorkersPop .dwMsg{margin-top:6px;font-size:11.5px;color:#9fd4c7;min-height:14px}' +
    '@media(max-width:840px){#doryWorkersWrap{margin-left:8px;margin-top:0}}';

  function start({ call, every = 4000, onUnload = null, onNotify = null }) {
    const place = document.querySelector('.heading');
    if (!place) return;
    const style = document.createElement('style');
    style.textContent = look; document.head.append(style);

    const wrap = document.createElement('span'); wrap.id = 'doryWorkersWrap';
    const line = document.createElement('button');
    line.id = 'doryWorkers'; line.type = 'button'; line.setAttribute('role', 'status'); line.setAttribute('aria-haspopup', 'dialog');
    const quickZomb = document.createElement('button');
    quickZomb.id = 'doryCloseZombies'; quickZomb.type = 'button'; quickZomb.hidden = true;
    quickZomb.title = 'Close orphaned/zombie local AI workers freeing VRAM';
    wrap.append(line, quickZomb);
    place.append(wrap);

    const pop = document.createElement('div');
    pop.id = 'doryWorkersPop'; pop.hidden = true; pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', 'Local AI workers');
    document.body.append(pop);

    let timer = 0, asking = false, busyClose = false, latest = { workers: [], checked: null }, statusMsg = '';

    function closePop() { pop.hidden = true; }
    function positionPop() {
      const r = line.getBoundingClientRect();
      pop.style.top = Math.min(window.innerHeight - 120, Math.max(8, r.bottom + 6)) + 'px';
      pop.style.left = Math.min(window.innerWidth - 330, Math.max(8, r.left)) + 'px';
    }

    async function doClose(payload, btn) {
      if (busyClose) return;
      busyClose = true;
      if (btn) btn.disabled = true;
      quickZomb.disabled = true;
      statusMsg = 'Closing worker(s)…';
      if (!pop.hidden) renderPop();
      try {
        const r = await call('workers/close', payload);
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw Error(data.error || 'Could not close workers.');
        const nClosed = (data.closed || []).length;
        const nSkip = (data.skipped || []).length;
        if (nClosed > 0) statusMsg = 'Closed ' + nClosed + (nClosed === 1 ? ' worker' : ' workers') + ' (' + data.closed.map(c => 'PID ' + c.pid).join(', ') + ').';
        else if (nSkip > 0) statusMsg = data.skipped[0].reason || 'Skipped non-closable worker.';
        else statusMsg = 'No zombie workers found.';
        if (data.status) show(data.status);
        else await ask();
        onNotify?.(statusMsg, false);
      } catch (e) {
        statusMsg = e.message || 'Could not close workers.';
        onNotify?.(statusMsg, true);
      } finally {
        busyClose = false;
        quickZomb.disabled = false;
        if (!pop.hidden) renderPop();
      }
    }

    function renderPop() {
      pop.innerHTML = '';
      const head = document.createElement('div'); head.className = 'dwHead';
      const title = document.createElement('span'); title.textContent = 'Local AI workers';
      const xBtn = document.createElement('button'); xBtn.className = 'dwBtn'; xBtn.type = 'button'; xBtn.textContent = '×'; xBtn.setAttribute('aria-label', 'Close worker panel');
      xBtn.onclick = closePop;
      head.append(title, xBtn); pop.append(head);

      const list = document.createElement('div'); list.className = 'dwList';
      const workers = latest.workers || [];
      if (!workers.length) {
        const empty = document.createElement('div'); empty.className = 'dwSub';
        empty.textContent = latest.checked === false ? 'Could not inspect local AI workers.' : 'No local AI workers are loaded right now.';
        list.append(empty);
      }
      for (const w of workers) {
        const item = document.createElement('div'); item.className = 'dwItem' + (w.orphan ? ' orphan' : '');
        const meta = document.createElement('div'); meta.className = 'dwMeta';
        const t = document.createElement('div'); t.className = 'dwTitle';
        const nameSpan = document.createElement('span'); nameSpan.textContent = (w.model || 'Dory') + ' · ' + (w.who || 'Worker');
        t.append(nameSpan);
        const tag = document.createElement('span');
        tag.className = 'dwTag' + (w.orphan ? ' z' : w.session === 0 ? ' svc' : '');
        tag.textContent = w.own ? 'This app' : w.orphan ? 'Zombie' : w.session === 0 ? 'Service' : 'Other';
        t.append(tag);
        const sub = document.createElement('div'); sub.className = 'dwSub';
        sub.textContent = [w.location, w.pid ? 'PID ' + w.pid : '', w.about].filter(Boolean).join(' · ');
        meta.append(t, sub);
        item.append(meta);

        if (!w.own && w.closable && w.pid) {
          const cb = document.createElement('button'); cb.type = 'button'; cb.className = 'dwBtn danger';
          cb.textContent = 'Close'; cb.disabled = busyClose;
          cb.onclick = () => doClose({ mode: 'pid', pid: w.pid }, cb);
          item.append(cb);
        } else if (w.own && typeof onUnload === 'function') {
          const ub = document.createElement('button'); ub.type = 'button'; ub.className = 'dwBtn';
          ub.textContent = 'Unload'; ub.onclick = () => { closePop(); onUnload(); };
          item.append(ub);
        }
        list.append(item);
      }
      pop.append(list);

      const foot = document.createElement('div'); foot.className = 'dwFoot';
      const cz = document.createElement('button'); cz.type = 'button'; cz.className = 'dwBtn danger';
      const nOrph = workers.filter(w => w.orphan).length;
      cz.textContent = nOrph ? 'Close ' + nOrph + (nOrph === 1 ? ' zombie' : ' zombies') : 'Clean zombies';
      cz.disabled = busyClose;
      cz.onclick = () => doClose({ mode: 'zombies' }, cz);
      foot.append(cz);

      const nClosable = workers.filter(w => !w.own && w.closable).length;
      if (nClosable > nOrph) {
        const co = document.createElement('button'); co.type = 'button'; co.className = 'dwBtn';
        co.textContent = 'Close all other (' + nClosable + ')';
        co.disabled = busyClose;
        co.onclick = () => doClose({ mode: 'all_other' }, co);
        foot.append(co);
      }
      const ref = document.createElement('button'); ref.type = 'button'; ref.className = 'dwBtn';
      ref.textContent = 'Refresh'; ref.onclick = () => ask();
      foot.append(ref);
      pop.append(foot);

      if (statusMsg) {
        const msg = document.createElement('div'); msg.className = 'dwMsg'; msg.textContent = statusMsg;
        pop.append(msg);
      }
    }

    function show(data) {
      latest = data || { workers: [], checked: null };
      const w = words(latest);
      if (line.textContent !== w.text) line.textContent = w.text;
      line.className = (w.on ? 'on' : '') + (w.orphans ? ' hasOrphan' : '');
      line.title = (w.title ? w.title + '\n' : '') + 'Click to manage or close zombie workers.';
      quickZomb.hidden = !w.orphans;
      if (w.orphans) quickZomb.textContent = 'Close ' + w.orphans + (w.orphans === 1 ? ' zombie' : ' zombies');
      place.classList.toggle('counted', Boolean(w.text));
      if (!pop.hidden) renderPop();
    }

    line.onclick = e => {
      e.stopPropagation();
      if (!pop.hidden) { closePop(); return; }
      statusMsg = '';
      positionPop();
      pop.hidden = false;
      renderPop();
      ask();
    };
    quickZomb.onclick = e => { e.stopPropagation(); doClose({ mode: 'zombies' }, quickZomb); };
    document.addEventListener('click', e => { if (!pop.hidden && !pop.contains(e.target) && !wrap.contains(e.target)) closePop(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && !pop.hidden) closePop(); });

    async function ask() {
      clearTimeout(timer);
      if (!asking && document.visibilityState === 'visible') {
        asking = true;
        try { const r = await call('workers', {}); if (!r.ok) throw Error(); show(await r.json()); } catch { show(); }
        asking = false;
      }
      clearTimeout(timer); timer = setTimeout(ask, every);
    }
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') ask(); });
    ask();
    return { refresh: ask, closeZombies: () => doClose({ mode: 'zombies' }) };
  }
  return { start, words };
})();
