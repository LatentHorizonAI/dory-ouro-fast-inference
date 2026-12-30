'use strict';
// The search box above the chat list, and the copy of saved chats that Dory's own search tool reads.
// Load this after chat-search.js and before chat.js. chat.js calls three things:
//   DoryHistory.changed()    first line of save(): gives new chats an id and a date, and sends the change on
//   DoryHistory.id(chat)     when a message is sent, so Dory's tool can leave out the chat that is open
//   DoryHistory.start({...}) once, at the end
// Open the page as /#private to neither load nor keep a copy, for example when testing.
window.DoryHistory = (() => {
  const Search = window.DoryChatSearch;
  const PENDING = 'dory.history.removed', BATCH = 380000, FOUND = 'dory-found';
  const separate = navigator.webdriver === true || location.hash === '#private';
  const port = location.port || '80';
  let app = null, known = null, unsaved = null, off = false, sending = false, again = false, timer = 0, failures = 0;
  let input, note, list, kept, keptText, keptShowBtn, nav, results = [], typing = 0;
  // seen: each chat's version in this page. known: the version in the copy. base: the version in the copy that this page's text comes from.
  // dates: the date each chat had here. A chat with another date was carried on in another window, and keeps the date it came with.
  const seen = new Map(), base = new Map(), dates = new Map(), hashes = new WeakMap();

  const newId = () => typeof crypto.randomUUID === 'function' ? crypto.randomUUID() :
    'chat-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  function el(tag, props = {}, ...inside) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...inside);
    return node;
  }

  // Changes whenever the text of a chat changes.
  function signature(chat) {
    let size = 0;
    for (const m of chat.messages) size += m.content.length + (m.calls?.length || m.tools?.length || 0) + (m.images?.length || 0);
    const key = chat.messages.length + ':' + size, old = hashes.get(chat);
    if (old?.startsWith(key + ':')) return old;
    let h = 2166136261;
    for (const m of chat.messages) {
      const s = m.role + '\n' + m.content + (m.images?.length ? '\n' + m.images.map(p => p.id).join(' ') : '');
      for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    }
    const sig = key + ':' + (h >>> 0).toString(36);
    hashes.set(chat, sig);
    return sig;
  }
  // Deleted chats that the copy has not heard of yet. With a full browser store they are only kept in this page.
  function waiting() {
    if (unsaved) return unsaved;
    try { const x = JSON.parse(localStorage.getItem(PENDING) || '[]'); return Array.isArray(x) ? x.filter(i => typeof i === 'string') : []; } catch { return []; }
  }
  function remember(ids) {
    try { if (ids.length) localStorage.setItem(PENDING, JSON.stringify(ids.slice(-5000))); else localStorage.removeItem(PENDING); unsaved = null; } catch { unsaved = ids; }
  }

  const hasId = chat => typeof chat.id === 'string' && /^[\w-]{4,80}$/.test(chat.id);
  function id(chat) {
    if (!hasId(chat)) chat.id = newId();
    return chat.id;
  }
  // Chats from before this feature have no id. Theirs comes from the first message, so it is the same
  // each time the page loads, even when the page cannot store it.
  function giveIds() {
    const taken = new Set(app.chats().filter(hasId).map(c => c.id));
    let given = false;
    for (const chat of app.chats().slice().reverse()) {
      if (hasId(chat) || !chat.messages.length) continue;
      let a = 2166136261, b = 5381;
      for (const ch of chat.messages[0].content.slice(0, 20000)) { const n = ch.codePointAt(0); a = Math.imul(a ^ n, 16777619); b = Math.imul(b, 33) ^ n; }
      const base = 'old-' + (a >>> 0).toString(36) + (b >>> 0).toString(36);
      let name = base;
      for (let n = 2; taken.has(name); n++) name = base + '-' + n;
      taken.add(chat.id = name);
      given = true;
    }
    return given;
  }
  // Give every chat its own id, date the ones that changed, and note the ones that were deleted.
  function stamp(first) {
    const now = Date.now(), here = new Set();
    for (const chat of app.chats()) {
      if (here.has(id(chat))) chat.id = newId();
      here.add(chat.id);
      if (!chat.messages.length) continue;
      const sig = signature(chat), before = seen.get(chat.id);
      if (before === sig) continue;
      if (!first) {
        // Chats from before this feature have no date, and only get one when they are continued.
        if (before === undefined && !chat.created) chat.created = now;
        if (chat.updated === dates.get(chat.id)) chat.updated = now;
      }
      dates.set(chat.id, chat.updated);
      // A reply that is still being written is copied once it is finished.
      if (!first && chat.messages.at(-1).pending) continue;
      seen.set(chat.id, sig);
    }
    const gone = [...seen.keys()].filter(x => !here.has(x));
    for (const x of gone) seen.delete(x);
    // Chats are deleted one at a time. When many are missing at once something went wrong, so the copy keeps them.
    if (gone.length && gone.length < 4) remember([...new Set([...waiting(), ...gone])]);
  }
  // The same new id each time, because the page may not be able to store it.
  function rename(chat) {
    const sig = signature(chat), name = (sig.split(':')[2] + '-' + chat.id).slice(0, 80);
    seen.delete(chat.id);
    chat.id = name.length > 3 && !app.chats().some(c => c.id === name) ? name : newId();
    seen.set(chat.id, sig);
    dates.set(chat.id, chat.updated);
  }

  // ---- The copy ------------------------------------------------------------------------------------------
  function outline(chat, order) {
    return {
      id: chat.id, sig: seen.get(chat.id), base: base.get(chat.id), order, total: chat.messages.length, created: chat.created, updated: chat.updated,
      messages: chat.messages.map(m => {
        const tools = Search.stepsOf(m), pics = Search.picsOf(m).map(({ id, name, width, height, description, error }) => ({ id, name, width, height, description, error }));
        return { role: m.role, text: m.content, ...(tools.length ? { tools } : {}), ...(pics.length ? { pics } : {}) };
      })
    };
  }
  const bytes = x => new Blob([JSON.stringify(x)]).size;
  // Pieces small enough for one request. A very long chat is sent in several parts, in order.
  function* pieces(chats) {
    let batch = [], size = 0;
    for (const chat of chats) {
      const { messages, ...head } = chat;
      let part = [], partSize = 300, from = 0;
      for (const m of messages) {
        const text = m.text.length > 120000 ? { ...m, text: m.text.slice(0, 80000) + '\n…\n' + m.text.slice(-40000) } : m, n = bytes(text);
        if (part.length && partSize + n > BATCH) {
          if (batch.length) { yield batch; batch = []; size = 0; }
          yield [{ ...head, from, messages: part }];
          from += part.length; part = []; partSize = 300;
        }
        part.push(text); partSize += n;
      }
      if (batch.length && size + partSize > BATCH) { yield batch; batch = []; size = 0; }
      batch.push({ ...head, from, messages: part }); size += partSize;
    }
    if (batch.length) yield batch;
  }
  async function post(data) {
    const r = await app.call('history/sync', { app: port, ...data }, AbortSignal.timeout(20000));
    if (!r.ok) throw Object.assign(Error('History ' + r.status), { status: r.status });
    return r.json();
  }
  function soon(ms) {
    if (separate || off) return;
    clearTimeout(timer);
    timer = setTimeout(send, ms);
  }
  async function send() {
    if (sending) { again = true; return; }
    sending = true;
    try {
      stamp(false);      // another window may have put newer text in some chats since the last save
      if (!known) {
        known = new Map(Object.entries((await post({ known: true })).known || {}));
        for (const [x, sig] of known) if (seen.get(x) === sig) base.set(x, sig);
      }
      const gone = waiting().filter(x => !seen.has(x));
      if (gone.length) {
        await post({ deleted: gone });
        for (const x of gone) known.delete(x);
        remember(waiting().filter(x => !gone.includes(x)));
      }
      // Not while a reply is being written in it: that chat is sent when the reply ends or is taken back.
      const changed = app.chats().flatMap((c, i) => c.messages.length && !c.messages.at(-1).pending && seen.has(c.id) && known.get(c.id) !== seen.get(c.id) ? [outline(c, i)] : []);
      const answers = [];
      for (const batch of pieces(changed)) {
        const r = await post({ chats: batch }), other = new Set((r.answers || []).map(a => a.id));
        answers.push(...r.answers || []);
        for (const c of batch) if (c.from + c.messages.length === c.total && !other.has(c.id)) { known.set(c.id, c.sig); base.set(c.id, c.sig); }
      }
      settle(answers);
      failures = 0;
      showKept();
    } catch (e) {
      if (e.status === 404 || e.status === 403) off = true;       // an older server, or a page that must be reloaded
      else { known = null; soon([5000, 20000, 60000][Math.min(failures++, 2)]); }
    } finally {
      sending = false;
      if (again) { again = false; soon(50); }
    }
  }
  const toPage = c => ({ id: c.id, ...(c.created ? { created: c.created } : {}), ...(c.updated ? { updated: c.updated } : {}), messages: c.messages.map(m => ({ role: m.role, content: m.text, ...(m.tools ? { tools: m.tools } : {}), ...(m.pics ? { images: m.pics } : {}) })) });
  function inStep(chat, sig) {
    seen.set(chat.id, signature(chat));
    dates.set(chat.id, chat.updated);
    known.set(chat.id, sig);
    base.set(chat.id, sig);
  }
  // Another window carried some of these chats on, or deleted them, while this page had the older version.
  function settle(answers) {
    let changed = false;
    for (const a of answers) {
      const chat = app.chats().find(c => c.id === a.id);
      if (!chat) continue;
      const open = chat === app.current(), same = signature(chat) === a.sig;
      if (a.say === 'newer') {
        // Not while something new is being written in it here. The next copy asks again.
        if (!same || open && chat.messages.at(-1).role === 'user') continue;
        const theirs = toPage({ ...a.chat, id: a.id });
        chat.messages.splice(a.from, Infinity, ...theirs.messages);
        if (theirs.updated) chat.updated = theirs.updated;
        inStep(chat, a.chat.sig);
        if (open) reopen(chat);
      } else if (a.say === 'deleted' && same) {
        if (open) reopen(null);
        if (chat === app.current()) continue;              // Dory is answering in it
        seen.delete(a.id);
        app.chats().splice(app.chats().indexOf(chat), 1);
      } else {
        // Both went on differently, or it was carried on after it was deleted: keep this one as a chat of its own.
        rename(chat);
        if (a.chat) {
          const theirs = toPage({ ...a.chat, id: a.id });
          app.chats().splice(app.chats().indexOf(chat) + 1, 0, theirs);
          inStep(theirs, a.chat.sig);
        }
      }
      changed = true;
    }
    if (changed) app.refresh();
  }
  // Chats that are in the copy but not in this window, for example after the browser's data was cleared.
  const extra = () => known ? [...known.keys()].filter(x => !seen.has(x) && !waiting().includes(x)) : [];
  function showKept() {
    const n = extra().length;
    kept.hidden = !n || Boolean(input.value.trim());
    if (n) {
      keptText.textContent = n + (app.chats().length ? ' more' : '') + (n === 1 ? ' chat saved on this PC' : ' chats saved on this PC');
      keptShowBtn.textContent = n === 1 ? 'Show chat' : 'Show all ' + n;
    }
    app.onKeptChange?.(n);
  }
  async function bringBack() {
    let ids = extra(), added = 0;
    try {
      while (ids.length) {
        const r = await post({ read: ids });
        for (const c of r.chats || []) {
          if (seen.has(c.id)) continue;
          const chat = toPage(c);
          app.chats().push(chat);
          inStep(chat, c.sig);
          added++;
        }
        ids = (r.rest || []).length < ids.length ? r.rest || [] : [];
      }
    } catch { say('Those chats could not be loaded. Try again in a moment.'); }
    if (added) app.chats().sort((a, b) => (b.updated || 0) - (a.updated || 0));
    app.refresh();
    showKept();
  }
  function forget() {
    const ids = extra();
    if (!ids.length || !confirm(ids.length === 1 ? 'Delete this chat from this PC?' : 'Delete these ' + ids.length + ' chats from this PC?')) return;
    remember([...new Set([...waiting(), ...ids])]);
    showKept();
    soon(0);
  }

  // ---- The search box ------------------------------------------------------------------------------------
  function build() {
    nav = document.getElementById('history');
    const prev = nav.previousElementSibling;
    const caption = prev && (prev.classList?.contains('captionRow') || prev.classList?.contains('caption')) ? prev : nav;
    input = el('input', { id: 'historyQuery', type: 'search', placeholder: 'Search chats (Ctrl+K)', autocomplete: 'off', spellcheck: false, maxLength: 200, title: 'Search your chats (Ctrl+K)' });
    input.setAttribute('aria-label', 'Search your chats');
    input.setAttribute('aria-controls', 'historyResults');
    const bar = el('div', { id: 'historySearch' }, input);
    bar.setAttribute('role', 'search');
    note = el('div', { id: 'historyNote', hidden: true });
    note.setAttribute('role', 'status');
    list = el('div', { id: 'historyResults', hidden: true });
    keptText = el('span', { className: 'keptText' });
    keptShowBtn = el('button', { type: 'button', className: 'keptShow', textContent: 'Show all', onclick: bringBack });
    const drop = el('button', { type: 'button', className: 'keptDrop', textContent: 'Delete', onclick: forget });
    kept = el('div', { id: 'historyKept', hidden: true }, keptText, el('span', { className: 'keptActions' }, keptShowBtn, drop));
    caption.before(bar);
    nav.before(kept);
    nav.after(note, list);

    input.oninput = () => { clearTimeout(typing); typing = setTimeout(find, input.value ? 90 : 0); };
    input.onkeydown = e => {
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        // Esc in the search box closes the search. It must not stop a reply that is being written.
        e.preventDefault();
        e.stopPropagation();
        if (input.value) { input.value = ''; find(); return; }
        // In a small window the list lies over the message box.
        if (innerWidth <= 840) document.body.classList.add('closed');
        document.getElementById('prompt')?.focus();
      } else if (e.key === 'Enter' || e.key === 'ArrowDown') {
        e.preventDefault();
        clearTimeout(typing);
        find();
        if (e.key === 'Enter') { if (results[0]) go(results[0], list.querySelector('button')); }
        else list.querySelector('button')?.focus();
      }
    };
    list.onkeydown = e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); input.focus(); input.select(); return; }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const buttons = [...list.querySelectorAll('button')], at = buttons.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1);
      if (at < 0) input.focus(); else buttons[Math.min(at, buttons.length - 1)]?.focus();
    };
    window.addEventListener('keydown', e => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'k' || document.querySelector('dialog[open]')) return;
      e.preventDefault();
      document.body.classList.remove('closed');
      input.focus();
      input.select();
    });
  }

  function marked(text, spots) {
    const out = document.createDocumentFragment();
    let at = 0;
    for (const [a, b] of spots) { out.append(text.slice(at, a), el('mark', { textContent: text.slice(a, b) })); at = b; }
    out.append(text.slice(at));
    return out;
  }
  function find() {
    const query = input.value.trim(), searching = query.length > 0;
    nav.hidden = list.hidden = false;
    nav.hidden = searching;
    list.hidden = note.hidden = !searching;
    showKept();
    if (!searching) { results = []; list.replaceChildren(); clearMarks(); return; }
    const found = Search.search(app.chats(), query, { limit: 60, strict: true, quotes: 2, width: 110 });
    results = found.results;
    note.textContent = !results.length ? 'No chats match “' + query + '”.' : found.close ? 'No exact match. These are close:' :
      found.total + (found.total === 1 ? ' chat' : ' chats') + (found.total > results.length ? ', showing ' + results.length : '');
    const at = [...list.children].indexOf(document.activeElement);
    list.replaceChildren(...results.map(r => {
      const title = Search.title(r.chat, 90), words = [...new Set(r.hits.flatMap(h => h.words))];
      const spots = Search.places(Search.fold(title), words);
      const top = el('span', { className: 'hitTop' }, el('span', { className: 'hitTitle' }, marked(title, spots)));
      if (r.chat.updated) top.append(el('time', { dateTime: new Date(r.chat.updated).toISOString(), textContent: Search.shortDate(r.chat.updated) }));
      const button = el('button', { type: 'button', className: r.chat === app.current() ? 'current' : '', title: title }, top);
      const plain = s => s.replace(/…/g, '').trim(), hit = r.hits.find(h => h.index > 0 || !title.includes(plain(h.quote)));
      if (hit) button.append(el('span', { className: 'hitQuote' }, marked(hit.quote, hit.marks)));
      button.onclick = () => go(r, button);
      return button;
    }));
    if (at >= 0) (list.children[at] || input).focus();
  }
  // Opening a chat empties the message box. A message that was being written stays.
  function open(chat) {
    const box = document.getElementById('prompt'), draft = box?.value;
    app.open(chat);
    if (draft && !box.value) { box.value = draft; box.dispatchEvent(new Event('input')); }
  }
  // The same, when it was not the user who opened it: the cursor stays where it is.
  function reopen(chat) {
    const at = document.activeElement;
    open(chat);
    if (at?.isConnected && at !== document.activeElement) at.focus();
  }
  function go(result, button) {
    open(result.chat);
    if (app.current() !== result.chat) return;             // Dory is still answering in another chat
    for (const b of list.children) b.classList.toggle('current', b === button);
    point(result.hits[0]);
  }
  const say = text => { const line = document.getElementById('activity'); if (line) { line.textContent = text; line.classList.add('error'); } };

  // Show the words that were found, without changing the message.
  function clearMarks() { globalThis.CSS?.highlights?.delete(FOUND); }
  function point(hit) {
    clearMarks();
    const row = app.box.children[hit.index], flow = app.flow;
    if (!row) return;
    // The answer, the tool steps and what a picture shows. Not the name above it, the reasoning or the numbers below it.
    const ranges = [], parts = [...row.querySelectorAll(':scope > .body, :scope > .toolLog, :scope > .parts, :scope > .pictureBox')];
    for (const part of parts.length ? parts : [row]) for (let node, walk = document.createTreeWalker(part, NodeFilter.SHOW_TEXT); (node = walk.nextNode());) {
      if (ranges.length > 300 || node.parentElement.closest('button,summary')) continue;
      for (const [a, b] of Search.places(Search.fold(node.data), hit.words)) {
        const range = document.createRange();
        range.setStart(node, a); range.setEnd(node, b);
        ranges.push(range);
      }
    }
    if (ranges.length && globalThis.CSS?.highlights && typeof Highlight === 'function') CSS.highlights.set(FOUND, new Highlight(...ranges));
    const inside = r => r.startContainer.parentElement;
    const target = ranges.find(r => inside(r).closest('.body') && !inside(r).closest('details:not([open])')) || ranges[0] || row;
    for (let d; target !== row && (d = inside(target).closest('details:not([open])'));) d.open = true;
    // Wide tables and long lines of code scroll sideways in their own box.
    if (target !== row) for (let p = inside(target); p && p !== row; p = p.parentElement) {
      const a = target.getBoundingClientRect(), b = p.getBoundingClientRect();
      if (p.scrollWidth > p.clientWidth && (a.right > b.right || a.left < b.left)) p.scrollLeft += a.left - b.left - p.clientWidth * .3;
    }
    const reveal = () => { const a = target.getBoundingClientRect(), b = flow.getBoundingClientRect(); flow.scrollTop += a.top - b.top - flow.clientHeight * .3; return flow.scrollTop; };
    const at = reveal();
    // Pictures and page previews can change the layout just after a chat opens.
    setTimeout(() => { if (Math.abs(flow.scrollTop - at) < 2 && row.isConnected) reveal(); }, 160);
  }

  return {
    id,
    extraCount: () => extra().length,
    bringBack: () => bringBack(),
    // options: chats() and current() from chat.js, open(chat), refresh() = save and redraw the list, call(action, data, signal), box = messages, flow = the scrolling area
    start(options) {
      if (app || !Search || !document.getElementById('history')) return;
      app = options;
      build();
      const given = giveIds();
      stamp(true);
      if (given) app.refresh();
      soon(300);
    },
    changed() {
      if (!app) return;
      stamp(false);
      soon(500);
      if (input.value.trim()) { clearTimeout(typing); typing = setTimeout(find, 0); }
    }
  };
})();
