'use strict';
const $ = id => document.getElementById(id);
const key = document.querySelector('[name=session]').content;
const call = (action, data, signal) => fetch('/' + action, {
  method: 'POST', signal, headers: {'Content-Type':'application/json', 'X-Dory':key},
  body: JSON.stringify(data || {})
});
function make(tag, cls = '', text = '') {
  const el = document.createElement(tag);
  el.className = cls;
  el.textContent = text;
  return el;
}
const prompt = $('prompt'), send = $('send'), flow = $('flow'), box = $('messages');
const small = () => innerWidth <= 840;
let current = null, busy = null, managing = false, chats = [], leaving = false;
let server = {configured:false, connected:false, url:'', name:'', tools:[], authentication:'None', hasToken:false};
let configBusy = false, choosing = false;
// Computer and MCP stay ticked until the user unticks them.
let historyWritable = true;
document.body.classList.toggle('closed', small());
const say = (text, error = false) => {
  $('activity').textContent = text;
  $('activity').classList.toggle('error', error);
};
function resize() {
  prompt.style.height = 'auto';
  prompt.style.height = prompt.scrollHeight + 'px';
}
function scroll() { flow.scrollTop = flow.scrollHeight; }
function atBottom() { return flow.scrollHeight - flow.scrollTop - flow.clientHeight < 110; }
// The browser keeps about 5 MB. When that is full, long tool texts and old reasoning are shortened first:
// the files themselves are on the disk. Messages are never shortened or removed.
const isObject = x => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
// A shortened list says how many entries it lost, also when it is shortened again.
const LEFT_OUT = /^… ([\d,]+) more \(not kept in the history\)$/;
function briefList(v, max, most) {
  const last = v.at(-1), found = LEFT_OUT.exec(isObject(last) ? last.name : last), all = found ? v.slice(0, -1) : v;
  const out = all.slice(0, most).map(x => brief(x, max, most));
  const lost = all.length - out.length + (found ? Number(found[1].replace(/,/g, '')) : 0), note = '… ' + lost.toLocaleString('en-GB') + ' more (not kept in the history)';
  if (lost) out.push(isObject(all[0]) ? {name: note} : note);
  return out;
}
function brief(v, max, most = 80) {
  if (typeof v === 'string') {
    if (v.length <= max) return v;
    const room = Math.max(40, max - 40), head = Math.floor(room * 0.6);
    return v.slice(0, head) + '\n… (shortened in the history) …\n' + v.slice(head - room);
  }
  if (Array.isArray(v)) return briefList(v, max, most);
  return isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, brief(x, max, most)])) : v;
}
const LEVELS = [{now: 12000, old: 12000, list: 2000}, {now: 6000, old: 1500, list: 80, screen: true}, {now: 3000, old: 400, list: 40, screen: true, reason: 600}, {now: 600, old: 160, list: 20, screen: true, reason: 0}];
let level = 0;
// What Dory saw on the screen is long, and out of date at the next step. The window and the outcome are enough later.
const withoutScreen = c => String(c?.name).startsWith('computer_') && isObject(c.result) ?
  {...c, result: Object.fromEntries(Object.entries(c.result).filter(([k, v]) => !Array.isArray(v) && k !== 'ocr'))} : c;
function slim(chat, l) {
  const open = chat === current, newest = new Set(open && l.screen ? chat.messages.flatMap(m => m.calls || []).slice(-20) : []);
  return {...chat, messages: chat.messages.map(m => {
    if (m.role !== 'assistant') return m;
    const out = {...m};
    if (Array.isArray(m.calls)) out.calls = m.calls.map(c => brief(l.screen && !newest.has(c) ? withoutScreen(c) : c, open ? l.now : l.old, l.list));
    if (!open && l.reason !== undefined && m.reason) out.reason = m.reason.slice(0, l.reason);
    return out;
  })};
}
const readable = c => Array.isArray(c?.messages) &&
  c.messages.every(m => m && ['user','assistant'].includes(m.role) && typeof m.content === 'string');
// Every Dory window keeps all chats and saves them together. So before this one saves, and whenever another one has
// saved, it takes over what is newer there. chat.at says when a chat last changed, 'dory.removed' which were deleted.
let lastSaved = null;
const removedChats = () => { try { const x = JSON.parse(localStorage.getItem('dory.removed') || '[]'); return Array.isArray(x) ? x : []; } catch { return []; } };
function removeChat(chat) {
  try { localStorage.setItem('dory.removed', JSON.stringify([...removedChats().filter(id => id !== chat.id), chat.id].slice(-1000))); } catch {}
  chats = chats.filter(c => c !== chat);
}
function takeOver() {
  const none = {changed: false, open: false};
  let text, theirs;
  try { text = localStorage.getItem('dory.v1'); if (!text || text === lastSaved) return none; theirs = JSON.parse(text); } catch { return none; }
  if (!Array.isArray(theirs)) return none;
  lastSaved = text;
  const gone = new Set(removedChats()), mayChange = c => !busy || c !== current;
  let changed = false, open = false;
  for (const [i, c] of theirs.entries()) {
    if (!readable(c) || typeof c.id !== 'string' || gone.has(c.id)) continue;
    const mine = chats.find(x => x.id === c.id);
    if (mine && (!mayChange(mine) || (c.at || 0) <= (mine.at || 0))) continue;
    for (const m of c.messages) if (m.pending) { delete m.pending; m.error = 'This reply was being written in another Dory window.'; }
    if (!mine) chats.splice(Math.min(i, chats.length), 0, c);
    else { Object.assign(mine, c); open ||= mine === current; }
    changed = true;
  }
  for (const c of chats.filter(c => gone.has(c.id) && mayChange(c))) { chats = chats.filter(x => x !== c); open ||= c === current; changed = true; }
  if (changed) chats.sort((a, b) => (b.at || 0) - (a.at || 0));
  return {changed, open};
}
function save() {
  window.DoryHistory?.changed();
  if (!historyWritable) return say('Saved history could not be read. This chat is kept in memory.', true);
  if (takeOver().changed) setTimeout(sidebar, 0);
  for (;;) {
    try { const text = JSON.stringify(chats.map(c => slim(c, LEVELS[level]))); localStorage.setItem('dory.v1', text); lastSaved = text; rememberCurrent(); return; }
    catch { if (level === LEVELS.length - 1) break; level++; }
  }
  say('The chat history is full. Delete an old chat to keep new ones.', true);
}
window.addEventListener('storage', e => {
  if (e.key !== 'dory.v1' || !historyWritable) return;
  const {changed, open} = takeOver();
  if (!changed) return;
  if (!open) return sidebar();
  // The chat on the screen changed. What was being typed or attached, the cursor and the place in the text stay.
  const draft = prompt.value, pictures = DoryPictures.take(), at = document.activeElement, top = flow.scrollTop, end = atBottom();
  openChat(chats.includes(current) ? current : null);
  if (draft && !prompt.value) { prompt.value = draft; resize(); }
  if (pictures.length) DoryPictures.put(pictures);
  if (at?.isConnected && at !== document.activeElement) at.focus();
  if (end) scroll(); else flow.scrollTop = top;
});
function rememberCurrent() {
  try {
    if (current) localStorage.setItem('dory.activeChat', current.id);
    else localStorage.removeItem('dory.activeChat');
  } catch {}
}
function chatId() {
  return typeof crypto.randomUUID === 'function' ? crypto.randomUUID() :
    'chat-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
}
let migratedHistory = false;
const unnamed = [];
try {
  lastSaved = localStorage.getItem('dory.v1');
  const saved = JSON.parse(lastSaved || '[]');
  if (!Array.isArray(saved)) throw Error('Invalid history');
  chats = saved.filter(readable);
  // Never replace a damaged history record with a partial or empty history.
  historyWritable = chats.length === saved.length;
  const ids = new Set();
  for (const c of chats) {
    if (typeof c.id !== 'string' || !c.id || ids.has(c.id)) { c.id = chatId(); unnamed.push(c); migratedHistory = true; }
    ids.add(c.id);
  }
  if (migratedHistory && historyWritable) localStorage.setItem('dory.v1', JSON.stringify(chats));
} catch { historyWritable = false; }
// These names could not be stored. The chat search gives names that are the same after every reload.
if (!historyWritable && window.DoryHistory) for (const c of unnamed) delete c.id;
for (const [id, allowed] of [['model',['q4','q5','q6','q7','q8','q9','bf','ouro14','ouro14q5','ouro14fp16','ouro26','ouro26q5','ouro26fp16','jbf','jq8','jq6','jq5','jq4','jq3','jdpk','jdpk3']], ['loops',['1','2','3','4','5','6','7','8']], ['earlyExit',['1','0.9','0.75','0.5']], ['ctx',['4096','8192','16384','32768','65536','131072','262144']], ['overflow',['summary','middle','truncate','off']]]) {
  try { const value = localStorage.getItem('dory.' + id); if (allowed.includes(value) && $(id)) $(id).value = value; } catch {}
}
// Select Scott's requested Q6_K once after this upgrade; later choices remain saved.
try {
  if (localStorage.getItem('dory.q6-default.v1') !== '1') {
    $('model').value = 'q6';
    localStorage.setItem('dory.model', 'q6');
    localStorage.setItem('dory.q6-default.v1', '1');
  }
} catch {}
// A reply that was cut off because the window closed. Keep what was done, and say so.
for (const c of chats) for (const m of c.messages) if (m.pending) {
  delete m.pending;
  m.error = 'Dory Chat was closed before this reply was finished.';
  for (const t of m.calls || []) if (['running','writing'].includes(t.status)) t.status = 'stopped';
}
function rememberSetting(id) {
  try { localStorage.setItem('dory.' + id, $(id).value); } catch {}
}
for (const id of ['tools', 'keepWarm', 'mcp', 'computer', 'autonomous']) {
  const preferenceKey = 'dory.' + (id === 'desktop' ? 'computer' : id);
  try {
    const saved = localStorage.getItem(preferenceKey);
    if (saved !== null) $(id).checked = saved === 'true';
  } catch {}
  $(id).onchange = () => {
    try { localStorage.setItem(preferenceKey, String($(id).checked)); } catch {}
    controls();
  };
}
function controls() {
  const locked = Boolean(busy) || managing;
  for (const id of ['model','loops','earlyExit','ctx','overflow','think','tools','keepWarm','release','settings','attach']) if ($(id)) $(id).disabled = locked;
  $('warm').disabled = locked || !$('keepWarm').checked;
  $('warm').title = $('keepWarm').checked ? 'Load the selected model and loops now' : 'Enable Keep warm to preload Dory';
  $('new').disabled = Boolean(busy);
  $('pasteHtml').disabled = locked;
  if ($('consultJetson')) $('consultJetson').disabled = locked;
  if ($('jetsonSettings')) $('jetsonSettings').disabled = locked;
  if ($('precontextBtn')) $('precontextBtn').disabled = locked;
  send.disabled = managing;
  send.textContent = busy ? '■' : '↑';
  send.classList.toggle('stop', Boolean(busy));
  send.title = busy ? 'Stop generating' : 'Send message';
  send.setAttribute('aria-label', send.title);
  const toolsOn = $('tools').checked;
  const canUse = server.configured && toolsOn;
  $('mcp').disabled = locked || ((!toolsOn || !server.configured) && !$('mcp').checked);
  $('mcpLabel').classList.toggle('inactive', (!toolsOn || !server.configured) && $('mcp').checked);
  $('mcpLabel').title = !server.configured ?
    ($('mcp').checked ? 'No MCP server configured (inactive) · Click to switch MCP off' : 'Configure an MCP server using the settings button') :
    !toolsOn ?
    ($('mcp').checked ? 'Inactive while Tools is off · Click to switch MCP off' : 'Enable Tools first') :
    'Keep MCP enabled until switched off · Bypass mode';
  $('settings').classList.toggle('connected', server.connected);
  $('settings').title = server.configured ? 'MCP settings · ' + (server.name || server.url) : 'MCP settings';
  $('autonomous').disabled = locked || (!toolsOn && !$('autonomous').checked);
  $('autonomousLabel').classList.toggle('inactive', !toolsOn && $('autonomous').checked);
  $('autonomousLabel').title = toolsOn ? 'Keep working until the whole request is finished, without stopping to ask. Press Stop at any time.' :
    $('autonomous').checked ? 'Inactive while Tools is off · Click to switch Autonomous off' : 'Enable Tools first';
  $('computer').disabled = locked || (!toolsOn && !$('computer').checked);
  $('computerLabel').classList.toggle('inactive', !toolsOn && $('computer').checked);
  $('computerLabel').title = toolsOn ? 'Also let Dory read the screen and use the mouse and keyboard · Bypass mode' :
    $('computer').checked ? 'Inactive while Tools is off · Click to switch Computer off' : 'Enable Tools first';
  meter();
  const capabilities = [
    toolsOn ? 'Files and commands' : '',
    toolsOn && $('computer').checked ? 'Screen, mouse and keyboard' : '',
    toolsOn && $('autonomous').checked ? 'Autonomous' : '',
    canUse && $('mcp').checked ? server.name || server.url : ''
  ].filter(Boolean);
  $('mcpNotice').hidden = !capabilities.length;
  $('mcpNotice').textContent = capabilities.length ? 'Bypass mode · ' + capabilities.join(' + ') : '';
}
function shortWhen(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  if (window.DoryChatSearch?.shortDate) return window.DoryChatSearch.shortDate(ms);
  const d = new Date(ms), now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('en-GB', {hour: '2-digit', minute: '2-digit'});
  return d.toLocaleDateString('en-GB', {day: 'numeric', month: 'short'});
}
function chatSnippet(c, title) {
  const msgs = Array.isArray(c.messages) ? c.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const raw = String(msgs[i]?.content || '').replace(/[`#*_>]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!raw) continue;
    if (i === 0 && raw === String(title || '').replace(/\s+/g, ' ').trim()) continue;
    return raw.length > 72 ? raw.slice(0, 71).trimEnd() + '…' : raw;
  }
  return '';
}
function chatMetaText(c, title) {
  const parts = [];
  const when = shortWhen(c.updated || c.at || c.created);
  if (when) parts.push(when);
  const n = c.messages?.length || 0;
  if (n) parts.push(n === 1 ? '1 msg' : n + ' msgs');
  const snip = chatSnippet(c, title);
  if (snip) parts.push(snip);
  return parts.join(' · ') || 'Empty chat';
}
function updateChatCounts() {
  const extra = window.DoryHistory?.extraCount?.() || 0;
  const badge = $('chatCount');
  if (badge) {
    badge.textContent = chats.length || extra ? (extra ? chats.length + ' (+' + extra + ')' : String(chats.length)) : '';
  }
  const dlgCount = $('allChatsCount');
  if (dlgCount) dlgCount.textContent = '(' + chats.length + (extra ? ' +' + extra + ' on PC' : '') + ')';
}
function deleteChatWithConfirm(c) {
  if (busy || !confirm('Delete this local conversation?')) return;
  removeChat(c);
  level = 0;                       // there is room again, so the other chats stay complete
  save();
  forgetPictures(c);
  if (c === current) openChat(null); else sidebar();
}
function sidebar() {
  const history = $('history');
  history.replaceChildren();
  for (const c of chats) {
    const row = make('div', c === current ? 'current' : '');
    const title = c.messages[0]?.content || (c.messages[0]?.images?.length ? 'Picture' : 'New chat');
    const button = make('button', 'chatTitle', title);
    const metaStr = chatMetaText(c, title);
    button.title = title.slice(0, 220) + (metaStr ? '\n' + metaStr : '');
    button.onclick = () => openChat(c);
    const del = make('button', 'del', '×');
    del.title = 'Delete chat';
    del.setAttribute('aria-label', 'Delete chat');
    del.onclick = () => deleteChatWithConfirm(c);
    const meta = make('button', 'chatMeta', metaStr);
    meta.type = 'button';
    meta.tabIndex = -1;
    meta.title = button.title;
    meta.onclick = () => openChat(c);
    row.append(button, del, meta);
    history.append(row);
  }
  if (!chats.length) history.append(make('div', 'emptyHistory', 'Your conversations will appear here.'));
  updateChatCounts();
  if ($('allChatsDialog')?.open) renderAllChats();
}
function renderAllChats() {
  const listEl = $('allChatsList');
  if (!listEl) return;
  const query = ($('allChatsFilter')?.value || '').trim();
  const sortMode = $('allChatsSort')?.value || 'recent';
  const extra = window.DoryHistory?.extraCount?.() || 0;
  const keptBox = $('allChatsKept');
  if (keptBox) {
    keptBox.hidden = !extra;
    if (extra && $('allChatsKeptText')) {
      $('allChatsKeptText').textContent = extra + (extra === 1 ? ' older chat is saved on this PC.' : ' more chats are saved on this PC.');
    }
    if ($('allChatsLoadKept')) $('allChatsLoadKept').textContent = 'Load all ' + extra;
  }
  let items;
  if (query && window.DoryChatSearch?.search) {
    items = window.DoryChatSearch.search(chats, query, {limit: 200, strict: false, quotes: 1, width: 130}).results.map(r => ({chat: r.chat, quote: r.hits[0]?.quote || ''}));
  } else {
    const qLow = query.toLowerCase();
    items = chats.filter(c => !qLow || c.messages.some(m => String(m.content || '').toLowerCase().includes(qLow))).map(c => ({chat: c, quote: ''}));
    if (sortMode === 'messages') items.sort((a, b) => (b.chat.messages?.length || 0) - (a.chat.messages?.length || 0));
    else if (sortMode === 'title') items.sort((a, b) => String(a.chat.messages[0]?.content || '').localeCompare(String(b.chat.messages[0]?.content || '')));
    else items.sort((a, b) => (b.chat.updated || b.chat.at || b.chat.created || 0) - (a.chat.updated || a.chat.at || a.chat.created || 0));
  }
  updateChatCounts();
  listEl.replaceChildren();
  if (!items.length) {
    listEl.append(make('div', 'allChatsEmpty', query ? 'No chats match “' + query + '”.' : 'No chats loaded in this window yet.'));
    return;
  }
  for (const {chat: c, quote} of items) {
    const card = make('div', 'allChatCard' + (c === current ? ' current' : ''));
    card.setAttribute('role', 'listitem');
    const title = (c.messages[0]?.content || (c.messages[0]?.images?.length ? 'Picture' : 'New chat')).replace(/\s+/g, ' ').trim();
    const openBtn = make('button', 'allChatOpen');
    openBtn.type = 'button';
    const top = make('div', 'allChatTop');
    top.append(make('span', 'allChatTitle', title));
    const when = shortWhen(c.updated || c.at || c.created);
    const badge = make('span', 'allChatSub', [when, (c.messages?.length || 0) + ' msgs'].filter(Boolean).join(' · '));
    top.append(badge);
    const preview = quote || chatSnippet(c, title);
    openBtn.append(top);
    if (preview) openBtn.append(make('div', 'allChatPreview', preview));
    openBtn.onclick = () => {
      $('allChatsDialog')?.close();
      openChat(c);
    };
    const delBtn = make('button', 'del', '×');
    delBtn.type = 'button';
    delBtn.title = 'Delete chat';
    delBtn.setAttribute('aria-label', 'Delete chat');
    delBtn.onclick = () => deleteChatWithConfirm(c);
    card.append(openBtn, delBtn);
    listEl.append(card);
  }
}
function openAllChats() {
  const dlg = $('allChatsDialog');
  if (!dlg) return;
  renderAllChats();
  if (!dlg.open) dlg.showModal();
  $('allChatsFilter')?.focus();
  $('allChatsFilter')?.select?.();
}
// Remove the stored pictures of a deleted chat, except those that another chat or the message box still shows.
function forgetPictures(chat) {
  const used = list => new Set(list.flatMap(c => c.messages.flatMap(m => (m.images || []).map(x => x.id))));
  const kept = used([...chats, {messages: [{images: DoryPictures.list()}]}]), ids = [...used([chat])].filter(id => !kept.has(id));
  if (ids.length) call('picture/forget', {ids}).catch(() => {});
}
function formatText(el, txt) {
  if (window.DoryMarkdown) DoryMarkdown.render(el, txt);
  else el.textContent = txt;
}
function format(el, txt) {
  const parts = globalThis.DoryHtml?.extract(txt) || [];
  if (!parts.length) return formatText(el, txt);
  el.replaceChildren();
  let cursor = 0;
  for (const part of parts) {
    if (part.start > cursor) {
      const prose = make('div', 'html-prose');
      formatText(prose, txt.slice(cursor, part.start));
      el.append(prose);
    }
    el.append(DoryHtml.createArtifact(part.source));
    cursor = part.end;
  }
  if (cursor < txt.length) {
    const prose = make('div', 'html-prose');
    formatText(prose, txt.slice(cursor));
    el.append(prose);
  }
}
$('pasteHtml').onclick = async () => {
  if (busy || managing) return;
  try {
    const text = await navigator.clipboard.readText().catch(() => '');
    if (!text) {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find(t => t.startsWith('image/'));
        if (type) return void await DoryPictures.add([new File([await item.getType(type)], 'Pasted picture', {type})]);
      }
      prompt.focus();
      return say('There is nothing to paste yet. Copy some text or a picture first.');
    }
    prompt.setRangeText(text, prompt.selectionStart, prompt.selectionEnd, 'end');
    resize();
    prompt.focus();
    say('Pasted. Edit the message or press Send.');
  } catch {
    prompt.focus();
    say('Press Ctrl+V to paste into the message box.');
  }
};
const json = value => typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '';
const fileName = p => String(p || '').split(/[\\/]/).filter(Boolean).pop() || String(p || '');
const sizeText = n => n < 1024 ? n + ' bytes' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
const plural = (n, word) => n.toLocaleString('en-GB') + ' ' + word + (n === 1 ? '' : 's');
// MCP results arrive as a list of text parts.
const plainResult = r => isObject(r) && Array.isArray(r.content) ? r.content.map(c => typeof c?.text === 'string' ? c.text : json(c)).join('\n') : json(r);
// What one step does: title, target, the texts worth reading, and a short outcome.
function describeStep(t) {
  const a = isObject(t.args) ? t.args : {}, r = isObject(t.result) ? t.result : {}, where = r.path || a.path || '';
  const out = (title, target, parts, note = '') => ({title, target: String(target ?? ''), parts: parts.filter(([, v]) => v !== undefined && v !== null && v !== ''), note});
  switch (t.name) {
    case 'write_pc_file': return out(a.append ? 'Add to file' : 'Write file', fileName(where), [['Where', where], ['Text', a.content], ['Old version kept in', r.backup]],
      r.unfinished ? 'Saved so far. Dory is writing the rest' : r.bytes ? 'Saved' + (r.lines ? ' · ' + plural(r.lines, 'line') : '') + ' · ' + sizeText(r.totalBytes || r.bytes) : '');
    case 'edit_pc_file': return out('Change file', fileName(where), [['Where', where], ['Old text', a.old_text], ['New text', a.new_text], ['Old version kept in', r.backup]], r.changed ? 'Changed ' + r.changed : '');
    case 'read_pc_file': return out('Read file', fileName(where), [['Where', where], ['Text', r.content]], r.endLine ? 'Lines ' + r.startLine + '–' + r.endLine + ' of ' + r.totalLines : '');
    case 'list_pc_dir': return out('Look in folder', fileName(where), [['Where', where], ['Found', (r.items || []).map(i => i.name + (i.type === 'dir' ? '\\' : i.bytes >= 0 ? '  (' + sizeText(i.bytes) + ')' : '')).join('\n')]], Number.isInteger(r.totalMatched) ? plural(r.totalMatched, 'item') : '');
    case 'run_cli': return out('Run command', a.command, [['Command', a.command], ['Folder', r.cwd || a.cwd], ['Output', r.stdout], ['Error output', r.stderr]], Number.isInteger(r.exitCode) ? 'Exit code ' + r.exitCode + (r.durationMs > 999 ? ' · ' + (r.durationMs / 1000).toFixed(1) + ' s' : '') : '');
    case 'launch_app': return out('Open', r.app || fileName(where || a.name), [['What', r.app || where || a.name], ['Arguments', Array.isArray(a.args) ? a.args.join(' ') : a.args]], r.windowTitle ? 'Window “' + r.windowTitle + '” is showing' : r.finished ? 'Finished' : '');
    case 'look_at_picture': return out('Look at picture ' + (a.picture || ''), a.question, [['Question', a.question], ['Answer', r.answer]]);
    case 'calculate': return out('Calculate', a.expression, [], r.result !== undefined ? '= ' + r.result : '');
    case 'get_time': return out('Check the time', '', [], r.time || '');
    case 'consult_jetson_bf16': {
      if (a.action === 'status') {
        return out('Check Jetson status', r.quant || r.model || '', [
          ['Endpoint', r.endpoint], ['Model', r.model], ['Quant', r.quant],
          ['Context', r.ctx], ['Loops', r.loops], ['Busy', r.busy], ['Note', r.control_note]
        ], formatJetsonSummary(r));
      }
      if (a.action === 'configure') {
        const target = [a.model || a.quant, a.ctx ? Math.round(a.ctx / 1024) + 'K' : '', a.loops ? 'K=' + a.loops : ''].filter(Boolean).join(' · ');
        return out('Configure Jetson', target, [
          ['Requested', json(a)], ['Endpoint', r.endpoint], ['Model', r.model],
          ['Context', r.ctx], ['Loops', r.loops], ['Restarted', r.restarted], ['Verified', r.verified], ['Note', r.note]
        ], r.restarted ? 'Verified restart' : r.unchanged ? 'Unchanged' : r.restart_required ? 'Plan only' : '');
      }
      return out('Consult Jetson', a.prompt, [
        ['Prompt', a.prompt], ['System', a.system], ['Endpoint', r.endpoint], ['Model', r.model],
        ['Reasoning', r.reasoning], ['Reply', r.reply]
      ], [r.tokens_per_second ? r.tokens_per_second + ' tok/s' : '', r.durationMs > 999 ? (r.durationMs / 1000).toFixed(1) + ' s' : ''].filter(Boolean).join(' · '));
    }
    case 'mcp_tools': return a.action === 'call' ? out('Use MCP tool', a.name, [['Input', a.arguments && json(a.arguments)], ['Result', plainResult(t.result)]]) :
      out(a.action === 'describe' ? 'Read about MCP tool' : 'Search MCP tools', a.name || a.query, [['Result', plainResult(t.result)]]);
  }
  if (/^computer_/.test(t.name)) return out({computer_observe: 'Look at the screen', computer_windows: 'List windows', computer_focus: 'Switch window', computer_click: 'Click', computer_type: 'Type', computer_key: 'Press key', computer_scroll: 'Scroll', computer_set_value: 'Fill in field', computer_invoke: 'Press button'}[t.name] || t.name,
    a.text || a.key || a.value || a.title || '', [['Input', Object.keys(a).length ? json(a) : ''], ['Result', t.result === undefined ? '' : json(t.result)]]);
  return out(t.remote ? 'Use MCP tool' : t.name, t.remote ? t.name + (t.server ? ' · ' + t.server : '') : '', [['Input', Object.keys(a).length ? json(a) : ''], ['Result', t.result === undefined ? '' : plainResult(t.result)]]);
}
function toolRow(log) {
  const row = make('div', 'step toolLog'), card = make('details'), title = make('summary'), name = make('span', 'stepName'), target = make('span', 'stepTarget'), badge = make('span','badge');
  const problem = make('div', 'problem'), live = make('pre', 'live'), parts = make('div');
  const preview = make('figure', 'desktopPreview');
  let previewURL = '', shown = null;
  preview.hidden = problem.hidden = live.hidden = true;
  title.append(name, target, badge);
  card.append(title, parts, preview);
  // The texts can be long, so they are only drawn when the step is opened.
  const fill = () => { if (card.open && shown) { parts.replaceChildren(...shown.parts.flatMap(([l, v]) => [make('strong', '', l), make('pre', '', json(v))])); if (!shown.parts.length) parts.append(make('strong', '', 'No more details')); } };
  card.addEventListener('toggle', fill);
  row.append(card, problem, live);
  log.append(row);
  return t => {
    shown = describeStep(t);
    name.textContent = shown.title;
    target.textContent = shown.target.length > 140 ? shown.target.slice(0, 139) + '…' : shown.target;
    const failed = ['error','denied','stopped'].includes(t.status);
    badge.textContent = t.status === 'writing' ? 'Writing…' + (t.writing?.lines > 1 ? ' ' + plural(t.writing.lines, 'line') : '') :
      t.status === 'complete' ? (isObject(t.result) && t.result.skipped ? 'Not repeated' : shown.note || 'Done') : ({running:'Running…',denied:'Denied',error:'Failed',stopped:'Interrupted'})[t.status] || 'Waiting';
    badge.classList.toggle('failed', failed);
    const why = t.status === 'error' && isObject(t.result) ? t.result.error || (t.result.stderr ? t.result.stderr : '') : '';
    problem.hidden = !why;
    problem.textContent = why ? (why.length > 420 ? why.slice(0, 260) + ' … ' + why.slice(-150) : why) : '';
    const tail = t.status === 'writing' && t.writing?.tail ? t.writing.tail.split('\n').slice(-6).join('\n') : '';
    live.hidden = !tail;
    live.textContent = tail;
    fill();
    const p = t.result && typeof t.result === 'object' ? t.result.preview : null;
    const valid = p && typeof p.id === 'string' && /^[a-f0-9]{24}$/.test(p.id) &&
      p.url === '/computer-preview/' + p.id + '.jpg';
    if (!valid) { preview.hidden = true; preview.replaceChildren(); previewURL = ''; }
    else if (previewURL !== p.url) {
      previewURL = p.url;
      const link = make('a'), image = make('img'), caption = make('figcaption', '', 'Observed desktop window · Open image');
      link.href = p.url; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.referrerPolicy = 'no-referrer';
      image.alt = 'Observed desktop window'; image.loading = 'lazy'; image.referrerPolicy = 'no-referrer';
      if (Number.isInteger(p.width) && p.width > 0 && p.width <= 16384) image.width = p.width;
      if (Number.isInteger(p.height) && p.height > 0 && p.height <= 16384) image.height = p.height;
      image.onerror = () => { link.remove(); caption.textContent = 'This preview has expired. Capture the window again to view it.'; };
      link.append(image); preview.replaceChildren(link, caption); preview.hidden = false;
      image.src = p.url;
    }
  };
}
const pictureViews = new WeakMap();
function message(m) {
  const row = make('article', m.role), who = make('div', 'author', m.author || 'Dory 2.0');
  const more = make('details'), why = make('div', '', m.reason || '');
  more.append(make('summary', '', 'Reasoning'), why);
  more.hidden = !m.reason;
  const pictures = make('div', 'pictureBox'), notices = make('div', 'notices'), problem = make('div', 'problem');
  const flowBox = make('div', 'parts'), info = make('div', 'info');
  // Text and tool steps stand in the order they happened. A step remembers how much text came before it.
  let texts = [];
  const openText = () => texts.at(-1)?.to === null ? texts.at(-1) : null;
  function addText(from) {
    const block = {el: make('div', 'body'), from, to: null};
    texts.push(block); flowBox.append(block.el);
    return block;
  }
  function addStep() {
    const block = openText();
    if (block) { block.to = m.content.length; render(block); }
    return toolRow(flowBox);
  }
  const textOf = block => m.content.slice(block.from, block.to ?? undefined);
  function render(block) { window.DoryMarkdown?.cancel(block.el); format(block.el, textOf(block).trim()); }
  // While Dory writes, only the newest text block is drawn again.
  function draw(after) {
    const block = openText() || addText(texts.at(-1)?.to ?? m.calls?.at(-1)?.at ?? 0);
    if (window.DoryMarkdown) DoryMarkdown.schedule(block.el, textOf(block).trimStart(), after);
    else block.el.textContent = textOf(block);
  }
  if (m.role === 'assistant') {
    let from = 0;
    for (const call of m.calls || []) {
      const at = Number.isInteger(call.at) ? Math.min(m.content.length, Math.max(from, call.at)) : from;
      if (at > from) { addText(from).to = at; from = at; }
      toolRow(flowBox)(call);
    }
    if (from < m.content.length) addText(from);
  }
  const copy = make('button', '', 'Copy');
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(m.content);
      copy.textContent = 'Copied';
      setTimeout(() => copy.textContent = 'Copy', 1200);
    } catch { say('Select the message text to copy it.', true); }
  };
  const showPictures = () => pictures.replaceChildren(...(m.images?.length ? [DoryPictures.render(m.images)] : []));
  const showNotices = () => notices.replaceChildren(...(m.notices || []).map(n => make('div', '', n)));
  const stopped = () => m.error === 'Stopped by the user.';
  function finish() {
    showPictures(); showNotices();
    problem.textContent = m.error && !stopped() ? m.error : '';
    if (m.role !== 'assistant') {
      const block = texts[0] || addText(0);
      if (globalThis.DoryHtml?.extract(m.content).length) { format(block.el, m.content); info.replaceChildren(copy); }
      else block.el.textContent = m.content;
      return;
    }
    if (!texts.length && m.content) addText(0);
    for (const block of texts) render(block);
    info.replaceChildren();
    if (m.content) info.append(copy);
    if (stopped()) info.append(make('span', 'failed', 'Stopped'));
    if (m.speed) info.append(make('span', 'speed', m.speed));
    if (m.stats) info.append(make('span', '', m.stats));
  }
  finish();
  row.append(who, pictures, more, notices, flowBox, problem, info);
  box.append(row);
  pictureViews.set(m, showPictures);
  return {row, more, why, finish, draw, addStep, showPictures, showNotices, cancel: () => { for (const t of texts) window.DoryMarkdown?.cancel(t.el); }};
}
function openChat(c) {
  if (busy) return say('Stop the current response before switching chats.');
  current = c;
  rememberCurrent();
  box.replaceChildren();
  $('welcome').hidden = Boolean(c);
  if (c) for (const m of c.messages) message(m);
  if (small()) document.body.classList.add('closed');
  controls();
  prompt.value = '';
  DoryPictures.clear();
  resize();
  sidebar();
  if (!managing) say('');
  scroll();
  prompt.focus();
}
const stages = {
  loading:'Working…', prefill:'Reading…', generating:'Writing…',
  tool:'Using tools…', thinking:'Thinking…', looking:'Looking at the picture…', waiting:'Waiting…'
};
const MODELS = {q4: '4-bit', q5: '5-bit', q6: '6-bit Q6_K', q7: '7-bit Q7_K_M', q8: '8-bit Q8_0', q9: '9-bit Q9_K_M', bf: '16-bit', ouro14: 'Ouro 1.4B W4', ouro14q5: 'Ouro 1.4B W5', ouro14fp16: 'Ouro 1.4B FP16 (from BF16)', ouro26: 'Ouro 2.6B W4', ouro26q5: 'Ouro 2.6B W5', ouro26fp16: 'Ouro 2.6B FP16 (from BF16)', jbf: 'Jetson 64GB BF16', jq8: 'Jetson 64GB Q8_0', jq6: 'Jetson 64GB Q6_K', jq5: 'Jetson 64GB Q5_K_M', jq4: 'Jetson 64GB Q4_K_M', jq3: 'Jetson 64GB Q3_K_M', jdpk: 'Jetson 64GB DoryPack-W4', jdpk3: 'Jetson 64GB DoryPack-W3'};
const isOuro = m => m === 'ouro14' || m === 'ouro14q5' || m === 'ouro14fp16' || m === 'ouro26' || m === 'ouro26q5' || m === 'ouro26fp16';
const isJetson = m => ['jbf','jq8','jq6','jq5','jq4','jq3','jdpk','jdpk3'].includes(m);
const HOST_LABELS = {q4: 'This laptop · RTX 2060', q5: 'This laptop · RTX 2060', q6: 'This laptop · RTX 2060', q7: 'This laptop · RTX 2060', q8: 'This laptop · RTX 2060', q9: 'This laptop · RTX 2060', bf: 'This laptop · RTX 2060 + CPU', ouro14: 'This laptop · RTX 2060', ouro14q5: 'This laptop · RTX 2060', ouro14fp16: 'This laptop · RTX 2060', ouro26: 'This laptop · RTX 2060', ouro26q5: 'This laptop · RTX 2060', ouro26fp16: 'This laptop · RTX 2060 + CPU'};
function syncBoundsForModel() {
  const m = $('model')?.value || 'q6';
  const ouro = isOuro(m), jet = isJetson(m);
  const loopsEl = $('loops');
  if (loopsEl) {
    for (const opt of loopsEl.options) {
      const n = Number(opt.value);
      const ok = ouro ? (n >= 1 && n <= 8) : (n >= 1 && n <= 4);
      opt.hidden = !ok;
      opt.disabled = !ok;
    }
    if (!ouro && Number(loopsEl.value) > 4) { loopsEl.value = '4'; rememberSetting('loops'); }
  }
  const exitEl = $('earlyExit');
  if (exitEl) exitEl.hidden = !ouro;
  const ctxEl = $('ctx');
  if (ctxEl) {
    for (const opt of ctxEl.options) {
      const n = Number(opt.value);
      const ok = ouro ? (n >= 4096 && n <= 65536) : jet ? (n >= 8192 && n <= 262144) : (n >= 8192 && n <= 131072);
      opt.hidden = !ok;
      opt.disabled = !ok;
    }
    const cur = Number(ctxEl.value);
    if (ouro && cur > 65536) { ctxEl.value = '8192'; rememberSetting('ctx'); }
    else if (!ouro && cur < 8192) { ctxEl.value = '8192'; rememberSetting('ctx'); }
    else if (!ouro && !jet && cur > 131072) { ctxEl.value = '32768'; rememberSetting('ctx'); }
  }
}
function updateHeading() {
  syncBoundsForModel();
  const m = $('model')?.value, title = $('modelTitle'), sub = $('modelSub');
  const host = $('deviceHost'), welcome = $('welcomeSub');
  if (title && sub) {
    if (m === 'ouro14') { title.textContent = 'Ouro 1.4B Thinking'; sub.textContent = 'ByteDance · 4-bit W4G64 CUDA · This laptop (RTX 2060)'; }
    else if (m === 'ouro14q5') { title.textContent = 'Ouro 1.4B Thinking'; sub.textContent = 'ByteDance · 5-bit W5G64 CUDA · This laptop (RTX 2060)'; }
    else if (m === 'ouro14fp16') { title.textContent = 'Ouro 1.4B Thinking'; sub.textContent = 'ByteDance · Unquantized FP16 (from BF16) · INT8 KV · This laptop (RTX 2060)'; }
    else if (m === 'ouro26') { title.textContent = 'Ouro 2.6B Thinking'; sub.textContent = 'ByteDance · 4-bit W4G64 CUDA · This laptop (RTX 2060)'; }
    else if (m === 'ouro26q5') { title.textContent = 'Ouro 2.6B Thinking'; sub.textContent = 'ByteDance · 5-bit W5G64 CUDA · This laptop (RTX 2060)'; }
    else if (m === 'ouro26fp16') { title.textContent = 'Ouro 2.6B Thinking'; sub.textContent = 'ByteDance · Unquantized FP16 (from BF16) · INT8 KV · This laptop (RTX 2060 + CPU)'; }
    else if (isJetson(m)) { title.textContent = 'Dory 2.0 4B'; sub.textContent = 'NVIDIA Nemotron Labs · Jetson AGX Orin 64GB (SSH tunnel)'; }
    else if (m === 'bf') { title.textContent = 'Dory 2.0 4B'; sub.textContent = 'NVIDIA Nemotron Labs · BF16 · This laptop (RTX 2060 + CPU)'; }
    else { title.textContent = 'Dory 2.0 4B'; sub.textContent = 'NVIDIA Nemotron Labs · This laptop (RTX 2060)'; }
  }
  if (host) host.textContent = HOST_LABELS[m] || (isJetson(m) ? 'Jetson AGX Orin 64GB' : 'This laptop · RTX 2060');
  if (welcome) {
    if (m === 'ouro14') welcome.textContent = 'Run Ouro 1.4B Thinking (4-bit W4G64 CUDA) locally on this laptop (RTX 2060).';
    else if (m === 'ouro14q5') welcome.textContent = 'Run Ouro 1.4B Thinking (5-bit W5G64 CUDA) locally on this laptop (RTX 2060).';
    else if (m === 'ouro14fp16') welcome.textContent = 'Run Ouro 1.4B Thinking (unquantized FP16 from BF16) locally on this laptop (RTX 2060).';
    else if (m === 'ouro26') welcome.textContent = 'Run Ouro 2.6B Thinking (4-bit W4G64 CUDA) locally on this laptop (RTX 2060).';
    else if (m === 'ouro26q5') welcome.textContent = 'Run Ouro 2.6B Thinking (5-bit W5G64 CUDA) locally on this laptop (RTX 2060).';
    else if (m === 'ouro26fp16') welcome.textContent = 'Run Ouro 2.6B Thinking (unquantized FP16 from BF16) locally on this laptop (RTX 2060 + CPU offload).';
    else if (isJetson(m)) welcome.textContent = 'Run ' + (MODELS[m] || 'Dory 2.0 4B') + ' on Jetson AGX Orin 64GB via local SSH tunnel.';
    else if (m === 'bf') welcome.textContent = 'Run Dory 2.0 4B (16-bit BF16) locally on this laptop (RTX 2060 + CPU).';
    else welcome.textContent = 'Run Dory 2.0 4B (' + (MODELS[m] || 'local') + ') locally on this laptop (RTX 2060).';
  }
  if (prompt) {
    const label = m === 'ouro14' || m === 'ouro14q5' || m === 'ouro14fp16' ? 'Message Ouro 1.4B…' :
      m === 'ouro26' || m === 'ouro26q5' || m === 'ouro26fp16' ? 'Message Ouro 2.6B…' :
      isJetson(m) ? 'Message Dory (Jetson 64GB)…' : 'Message Dory…';
    prompt.placeholder = label;
    prompt.setAttribute('aria-label', label.replace(/…$/, ''));
  }
}
function phaseText({state, detail, progress}) {
  if (progress) {
    const left = progress.total - (progress.cache || 0);
    return left > 1500 ? 'Reading ' + left.toLocaleString('en-GB') + ' tokens… ' + Math.min(100, Math.round(100 * (progress.processed - (progress.cache || 0)) / left)) + '%' : stages.prefill;
  }
  // The engine names the model it is loading. Everything else is a sentence of its own.
  const model = /^(?:Q4|Q5|Q6_K|Q7_K_M|Q8_0|Q9_K_M|BF16|Ouro (?:1\.4B|2\.6B)(?: (?:W4|W5|NF4|FP16|BF16))?|Jetson (?:BF16|Q8_0|Q6_K|Q5_K_M|Q4_K_M|Q3_K_M|DoryPack-W[34]))\b/.test(detail || '');
  if (state === 'loading' && model) return (/^Ouro\b/.test(detail || '') ? 'Loading ' : 'Loading Dory · ') + detail;
  return detail && !model ? detail : stages[state] || 'Working…';
}
const modelSettings = () => {
  const m = $('model').value;
  const ex = isOuro(m) && $('earlyExit') ? Number($('earlyExit').value || 1) : 1;
  return {model: m, full: m === 'bf', loops: Number($('loops').value), ctx: Number($('ctx').value), keepWarm: $('keepWarm').checked, ...(isOuro(m) && ex < 1 ? {earlyExit: ex} : {})};
};
const kilo = n => Math.round(n / 1024) + 'K';
const settingsText = s => [MODELS[s.model], plural(s.loops, 'loop'), ...(s.earlyExit && s.earlyExit < 1 ? ['exit ' + s.earlyExit] : []), kilo(s.ctx) + ' context'].join(' · ');
function meter() {
  const ctx = Number($('ctx').value), used = Number(current?.used) || 0, share = Math.min(1, used / ctx);
  $('meterFill').style.width = (share * 100).toFixed(1) + '%';
  $('meterText').textContent = used ? Math.round(share * 100) + '% of ' + kilo(ctx) + ' context used' : kilo(ctx) + ' context';
  $('meter').setAttribute('aria-valuenow', Math.round(share * 100));
  $('meter').title = (used ? used.toLocaleString('en-GB') + ' of ' : '') + ctx.toLocaleString('en-GB') + ' tokens' + (used ? ' used by this chat, with the instructions and tools' : '') + '. When it is full: ' + $('overflow').selectedOptions[0].text.toLowerCase() + '.';
  $('deviceInfo').textContent = settingsText(modelSettings());
}
// Mark the context sizes that no longer fit on the graphics card with the chosen model and loops.
let sizes = [], sizeRound = 0;
const slower = ctx => { const best = Math.max(...sizes.map(s => s.layers || 0)), s = sizes.find(x => x.ctx === ctx); return Boolean(s && ((Number.isInteger(s.layers) && s.layers < best * 0.9) || s.kvFitsGpu === false)); };
async function showSizes() {
  const mine = ++sizeRound;
  try {
    const ms = modelSettings();
    const r = await call('sizes', ms);
    const list = r.ok ? await r.json() : [];
    if (mine !== sizeRound || !Array.isArray(list)) return;
    sizes = list;
    const ouro = isOuro(ms.model);
    for (const option of $('ctx').options) {
      const n = Number(option.value), s = sizes.find(x => x.ctx === n);
      if (ouro && s) {
        const gb = s.estMiB ? ' · ~' + (s.estMiB / 1024).toFixed(1) + ' GB' : '';
        const gpu = Number.isInteger(s.layers) && Number.isInteger(s.of) && s.layers < s.of ? ' · ' + s.layers + '/' + s.of + ' GPU' : '';
        const spill = s.kvFitsGpu === false ? ' · CPU KV spill · slower' : (slower(n) ? ' · slower' : '');
        option.textContent = kilo(n) + ' context' + gb + gpu + spill;
      } else {
        option.textContent = kilo(n) + ' context' + (slower(n) ? ' · slower' : '');
      }
    }
  } catch {}
}
// Check the selected server for short, standalone visibility questions. Never
// reinterpret a tool identifier, a quoted string or a second instruction.
function asksMcpStatus(input) {
  if (input.length > 128 || /[\r\n]/.test(input)) return false;
  const q = input.toLowerCase().trim().replace(/\s+/g,' ').replace(/[?!.]+$/, '')
    .replace(/^please /, '').replace(/,? (?:please|pls|plz)$/, '')
    .replace(/\bsg ?mcp\b/g,'mcp')
    .replace(/\b(?:the |my |your |our )?mcp(?: (?:server|seer|sever|seerver|serer|sevrer|serverr|servr|seever))?\b/g,'mcp');
  return /^(?:can|could|do) (?:you|u) (?:currently |still |now )?(?:see|access|reach) mcp(?: now| yet)?$/.test(q)
    || /^(?:do (?:you|u) have|have (?:you|u) got) access to mcp$/.test(q)
    || /^(?:are (?:you|u)|r u) connected to mcp(?: now| yet)?$/.test(q)
    || /^(?:is )?mcp (?:connected|working|available|online|reachable|visible|up|enabled)(?: now| yet)?$/.test(q)
    || /^(?:(?:check|test|verify) (?:mcp|mcp connection|mcp status)|mcp (?:connection )?status|(?:what is|what's) mcp (?:connection )?status)$/.test(q)
    || /^how many (?:mcp tools(?: can (?:you|u) (?:see|access)| are (?:available|connected))?|tools (?:does mcp (?:have|list)|can (?:you|u) see (?:on|in) mcp))$/.test(q);
}

// POST without a draft URL tests the saved profile. Unlike /mcp/status this
// always performs initialize + tools/list. No server strings go into history.
async function checkChatMcp(tools, enabled, signal) {
  const orLocal = node => node ? ' The local node is working (' + node.name + ', ' + node.toolCount + ' tools), so replies use that until it is back.' : '';
  if (!tools) return 'Tools are off. Enable Tools and MCP to check the connection.';
  if (!server.configured) {
    // Perhaps the saved login could not be read when the page opened.
    const saved = await call('mcp/status', {saved: true}, signal).then(r => r.ok ? r.json() : null).catch(() => null);
    signal.throwIfAborted();
    if (!saved) return 'The saved login of the MCP server could not be read just now. Try again in a moment.';
    if (!saved.configured) return 'No MCP server is selected. Choose one in MCP settings.';
    Object.assign(server, {configured: true, name: String(saved.name || ''), url: String(saved.url || '')});
    controls();
  }
  if (!enabled) return 'MCP is off for this chat. Turn on MCP to check the connection.';
  const target = server.url;
  const limit = AbortSignal.timeout(45000);
  const probe = AbortSignal.any([signal,limit]);
  let verified = false, busyReply = false;
  const failed = 'I couldn’t verify the MCP connection. Try reconnecting in MCP settings.';
  try {
    const res = await call('mcp/test', {}, probe);
    if (res.status === 409) {
      // A busy local app rejected the probe before contacting MCP.
      busyReply = true;
      return 'Dory is busy. I can check the MCP connection once the current request finishes.';
    }
    if (res.status === 403) return 'Reload Dory Chat to reconnect, then check MCP again.';
    if (!res.ok) throw Error();
    const data = await res.json();
    probe.throwIfAborted();
    if (data?.url !== target || server.url !== target || data.draft) {
      return 'The selected MCP server could not be confirmed. Check MCP settings and try again.';
    }
    if (!data.configured || data.connected !== true || data.verified !== true ||
        data.connectionError || !Array.isArray(data.tools) ||
        !data.tools.every(t => typeof t === 'string' && t.length > 0) ||
        data.toolCount !== data.tools.length) {
      if (/HTTP (401|403)\b/.test(data.connectionError)) return 'The MCP server rejected the saved sign-in. Check it in MCP settings.' + orLocal(data.localNode);
      if (/timed out/i.test(data.connectionError)) return 'The MCP connection check timed out. Try again in MCP settings.' + orLocal(data.localNode);
      return failed + orLocal(data.localNode);
    }
    const id = Array.isArray(data.presets) && data.presets.find(p => p?.url === target)?.id;
    const label = id === 'local' ? 'local SG4' : id === 'primary' || id === 'cloud' ? 'private cloud' :
      id === 'read' ? 'read-only cloud' : 'selected';
    const count = data.tools.length;
    verified = true;
    server.connected = true;
    server.tools = data.tools;
    server.toolCount = count;
    server.checkedAt = data.checkedAt || '';
    server.connectionError = '';
    return 'Yes, I can reach the ' + label + ' MCP server. It lists ' + count + (count === 1 ? ' tool.' : ' tools.');
  } catch {
    signal.throwIfAborted();
    return limit.aborted ? 'The MCP connection check timed out. Try again in MCP settings.' : failed;
  } finally {
    // Never leave a stale success badge after a failed recheck.
    if (!verified && !busyReply && !signal.aborted && server.url === target) {
      server.connected = false;
      server.tools = [];
      server.toolCount = 0;
      server.checkedAt = '';
      server.connectionError = failed;
    }
  }
}

// What Dory is told about earlier messages: the text, what the tools did, and how a failed reply ended.
const wasSent = m => !m.displayOnly && Boolean(m.content.trim() || m.images?.length || m.calls?.length || m.error);
const forDory = m => m.role === 'user' ? {role: 'user', content: m.content, ...(m.images?.length ? {images: m.images.map(({id, name, description, error}) => ({id, name, description, error}))} : {})} :
  {role: 'assistant', content: m.content, ...(m.calls?.length ? {calls: m.calls.filter(c => c.status !== 'denied').map(({name, args, result, status}) => brief({name, args, result, status}, 500))} : {}), ...(m.error ? {error: m.error} : {})};

async function submit() {
  if (busy) { busy.abort(); return; }
  const input = prompt.value.trim();
  if ((!input && !DoryPictures.count()) || managing || $('config').open || $('jetsonConfig')?.open || $('precontextDialog')?.open) return;
  if (DoryPictures.busy()) return say('One moment: the picture is still being prepared.');
  const statusQuestion = !DoryPictures.count() && asksMcpStatus(input);
  const start = performance.now(), elapsed = () => (performance.now() - start) / 1000;
  const settings = modelSettings(), think = $('think').checked, tools = $('tools').checked;
  // A restored switch can be checked before the saved profile is available.
  // Keep Send-to-Done timing running, leave the draft intact and support Stop.
  if (tools && $('mcp').checked && !server.configured) {
    const waiting = busy = new AbortController();
    prompt.readOnly = true;
    controls();
    say('Waiting for the saved MCP connection…');
    try {
      await Promise.race([savedMcpStatus, new Promise(resolve =>
        waiting.signal.addEventListener('abort', resolve, {once:true}))]);
    } finally {
      busy = null;
      prompt.readOnly = false;
      controls();
    }
    if (waiting.signal.aborted) return say('Stopped.');
    if (input !== prompt.value.trim() || !$('mcp').checked)
      return say('Draft kept. Review the message and MCP connection before sending.', true);
  }
  const mcp = tools && $('mcp').checked;
  const computer = tools && $('computer').checked;
  const session = busy = new AbortController();
  if (!current) current = {id:chatId(), messages:[]};
  const chat = current, pictures = DoryPictures.take();
  chats = [chat, ...chats.filter(c => c !== chat)];
  const user = {role:'user', content:input, ...(pictures.length ? {images: pictures} : {})};
  chat.messages.push(user);
  const messages = chat.messages.filter(wasSent).map(forDory);
  // The reply is saved while it grows, so closing the window does not lose what was done.
  const reply = {role:'assistant', content:'', reason:'', calls:[], notices:[], pending:true, ...(isOuro(settings.model) ? {author: MODELS[settings.model]} : {})};
  chat.messages.push(reply);
  const keep = () => { chat.at = Date.now(); save(); };
  keep();
  let saved = performance.now();
  $('welcome').hidden = true;
  const userView = message(user);
  sidebar();
  prompt.value = '';
  resize();
  controls();
  const view = message(reply), activeCalls = new Map();
  let first = null, end = null, error = '', tokens = 0, speed = 0, truncated = false, phase = stages.loading;
  const update = () => say((reply.calls.length > 1 ? 'Step ' + reply.calls.length + ' · ' : '') + phase + ' · ' + elapsed().toFixed(1) + ' s');
  const setPhase = text => { phase = text; update(); };
  update();
  const timer = setInterval(update, 250);
  scroll();
  const draw = bottom => view.draw(() => { if (bottom) scroll(); });
  function consume(line) {
    if (!line.trim() || end !== null) return;
    const o = JSON.parse(line);
    if (o.error) throw Error(o.error);
    const bottom = atBottom();
    if (o.mcpServer) {
      const {name, url, toolCount} = o.mcpServer, connected = Number.isInteger(toolCount);
      // The list of tools in the settings window belongs to the server it was read from.
      Object.assign(server, {name, url, configured: Boolean(url), connected}, url === server.url ? {} : {tools: []},
        connected ? {toolCount, checkedAt: '', connectionError: ''} : {});
      controls();
    }
    if (o.state) setPhase(phaseText(o));
    if (o.notice) { reply.notices.push(String(o.notice)); view.showNotices(); }
    if (o.memory) chat.memory = o.memory;
    if (o.usage) { chat.used = o.usage.used; meter(); }
    if (Array.isArray(o.images)) {
      // Also a picture of an earlier message, when it was not read at that time.
      for (const m of chat.messages) {
        const news = (m.images || []).map(p => [p, o.images.find(x => x.id === p.id)]).filter(([, x]) => x);
        for (const [p, x] of news) {
          delete p.error;
          if (x.description) p.description = x.description; else if (x.error) p.error = x.error;
        }
        if (news.length) pictureViews.get(m)?.();
      }
    }
    if (o.reason || o.text) {
      if (first === null) first = elapsed();
      phase = o.text ? stages.generating : stages.thinking;
      if (o.reason && think) {
        reply.reason += o.reason;
        view.more.hidden = false;
        view.why.textContent = reply.reason;
      }
      if (o.text) { reply.content += o.text; draw(bottom); }
    }
    if (o.trim > 0) { reply.content = reply.content.slice(0, -o.trim); draw(bottom); }
    if (o.tool) {
      const t = o.tool;
      let entry = activeCalls.get(t.id);
      if (!entry) {
        entry = {data:{at: reply.content.length}, render: view.addStep()};
        reply.calls.push(entry.data);
        activeCalls.set(t.id, entry);
      }
      for (const k of ['name','status','args','result','remote','server']) if (Object.hasOwn(t,k) && t[k] !== undefined) entry.data[k] = t[k];
      entry.render(t.writing ? {...entry.data, writing: t.writing} : entry.data);
      const step = describeStep(entry.data), what = step.title + (step.target ? ' · ' + (step.target.length > 60 ? step.target.slice(0, 59) + '…' : step.target) : '');
      if (t.status === 'writing') setPhase(what + (t.writing?.lines > 1 ? ' · ' + plural(t.writing.lines, 'line') : ''));
      else if (t.status === 'running') setPhase(what);
    }
    if (o.done) {
      end = elapsed();
      tokens = Number.isSafeInteger(o.tokens) && o.tokens > 0 ? o.tokens : 0;
      speed = o.speed > 0 ? o.speed : 0;
      truncated = o.truncated;
    } else if (performance.now() - saved > 8000) { keep(); saved = performance.now(); }
    if (bottom) scroll();
  }
  try {
    if (statusQuestion) {
      setPhase('Checking MCP connection…');
      const answer = await checkChatMcp(tools, mcp, session.signal);
      session.signal.throwIfAborted();
      reply.content = answer;
      end = elapsed();
      return;
    }
    const customPre = getCustomPrecontext();
    const r = await call('chat', {
      messages, ...settings, chatId: window.DoryHistory?.id(current), autonomous: tools && $('autonomous').checked, think, tools, computer, overflow: $('overflow').value, memory: chat.memory, mcp, mcpURL:mcp && !choosing ? server.url : undefined, ...(customPre !== null ? {precontext: customPre} : {})
    }, session.signal);
    if (!r.ok) throw Error(r.status === 403 ? 'Reload the chat window to reconnect.' : await r.text());
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    for (;;) {
      const {value, done} = await reader.read();
      session.signal.throwIfAborted();
      if (done) { consume(buf); break; }
      const parts = (buf + value).split('\n');
      buf = parts.pop();
      for (const line of parts) consume(line);
    }
    if (end === null) throw Error('The connection to Dory was lost during this reply. Send “carry on” to continue.');
  } catch (e) {
    error = session.signal.aborted ? 'Stopped by the user.' : e.message === 'Failed to fetch' ? 'Reopen Dory Chat from the desktop to reconnect.' :
      e instanceof TypeError ? 'The connection to Dory was lost during this reply. Send “carry on” to continue.' : e.message;
    session.abort();
  } finally {
    clearInterval(timer);
    if (leaving) return;               // the chat was saved as it stood; nothing may be taken back now
    const seconds = end ?? elapsed(), stopped = error === 'Stopped by the user.';
    const bottom = atBottom();
    say(stopped ? 'Stopped.' : error, Boolean(error) && !stopped);
    delete reply.pending;
    if (reply.content || reply.calls.length) {
      for (const entry of activeCalls.values()) if (['running','writing'].includes(entry.data.status)) {
        entry.data.status = 'stopped'; entry.render(entry.data);
      }
      if (error) reply.error = error;
      if (tokens && seconds > 0) reply.speed = (tokens / seconds).toFixed(2) + ' tok/s send to done';
      reply.stats = statusQuestion ? 'MCP connection check · ' + seconds.toFixed(2) + ' s send to done' : [
        speed ? speed.toFixed(1) + ' tok/s while writing' : '', settingsText(settings),
        tokens ? tokens.toLocaleString('en-GB') + ' tokens' : '', reply.calls.length ? plural(reply.calls.length, 'step') : '',
        first !== null ? first.toFixed(2) + ' s to first token' : '',
        seconds.toFixed(2) + ' s total', truncated ? 'Cut short' : ''
      ].filter(Boolean).join(' · ');
      view.finish();
      keep();
    } else {
      view.cancel();
      view.row.remove();
      userView.row.remove();
      chat.messages.splice(-2);
      if (!chat.messages.length) {
        removeChat(chat);
        current = null;
        $('welcome').hidden = false;
      }
      prompt.value = input + (prompt.value ? '\n' + prompt.value : '');
      DoryPictures.put(pictures);
      resize();
      keep();
    }
    busy = null;
    controls();
    sidebar();
    if (!document.activeElement?.closest('#historySearch,#historyResults')) prompt.focus();
    if (bottom) scroll();
  }
}

let jetsonConfigBusy = false;

function formatJetsonSummary(data) {
  const parts = [];
  const label = data.quant ? data.quant.toUpperCase() : (data.model ? fileName(data.model) : '');
  if (label) parts.push(label);
  if (Number.isInteger(data.ctx) && data.ctx > 0) parts.push(Math.round(data.ctx / 1024) + 'K ctx');
  if (Number.isInteger(data.loops)) {
    const vl = Number.isInteger(data.virtual_layers) ? ' (' + data.virtual_layers + ' layers)' : '';
    parts.push('K=' + data.loops + vl);
  }
  if (data.busy) parts.push('busy');
  return parts.join(' · ');
}

function setJetsonConfigMsg(text, err = false) {
  const el = $('jetsonConfigMessage');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('err', Boolean(err));
}

function populateJetsonDialog(data) {
  const statusEl = $('jetsonStatus');
  const modelSel = $('jetsonModel');
  const ctxSel = $('jetsonCtx');
  const loopsSel = $('jetsonLoops');
  const applyBtn = $('jetsonApply');
  if (!statusEl) return;
  if (!data || !data.reachable) {
    statusEl.textContent = data?.error || 'Jetson API is unreachable over the loopback SSH tunnel.';
    if (applyBtn) applyBtn.disabled = true;
    return;
  }
  const summary = formatJetsonSummary(data) || 'Connected';
  statusEl.textContent = 'Active: ' + summary + ' · ' + (data.endpoint || 'http://127.0.0.1:8080/v1/chat/completions');
  if (modelSel && Array.isArray(data.available_models) && data.available_models.length) {
    const prev = modelSel.value;
    modelSel.replaceChildren(...data.available_models.map(m => {
      const opt = document.createElement('option');
      opt.value = m.quant;
      opt.textContent = (m.label || m.quant.toUpperCase()) + (m.size_gib ? ' · ' + m.size_gib + ' GiB' : '');
      return opt;
    }));
    if (data.quant && [...modelSel.options].some(o => o.value === data.quant)) modelSel.value = data.quant;
    else if ([...modelSel.options].some(o => o.value === prev)) modelSel.value = prev;
  } else if (modelSel && data.quant && [...modelSel.options].some(o => o.value === data.quant)) {
    modelSel.value = data.quant;
  }
  if (ctxSel && Number.isInteger(data.ctx) && [...ctxSel.options].some(o => Number(o.value) === data.ctx)) {
    ctxSel.value = String(data.ctx);
  }
  if (loopsSel && Number.isInteger(data.loops) && [...loopsSel.options].some(o => Number(o.value) === data.loops)) {
    loopsSel.value = String(data.loops);
  }
  if (applyBtn) applyBtn.disabled = jetsonConfigBusy || Boolean(data.busy) || !data.control_available;
  if (data.busy) {
    setJetsonConfigMsg('Jetson is currently busy processing a request. Wait until idle before applying a safe restart.', true);
  } else if (!data.control_available) {
    setJetsonConfigMsg(data.control_note || 'Safe server restart control is not installed on the Jetson endpoint.', true);
  } else {
    setJetsonConfigMsg(data.control_note || 'Ready. Changing model, context, or loops performs a safe restart when idle.');
  }
}

async function refreshJetsonStatus() {
  const statusEl = $('jetsonStatus');
  if (statusEl) statusEl.textContent = 'Checking Jetson status…';
  setJetsonConfigMsg('');
  try {
    const r = await call('jetson/status', {includeControl: true});
    const data = await r.json().catch(() => ({}));
    populateJetsonDialog(data);
    return data;
  } catch {
    populateJetsonDialog({reachable: false, error: 'Could not check Jetson status.'});
    return null;
  }
}

async function openJetsonConfig() {
  const dlg = $('jetsonConfig');
  if (!dlg || busy || managing) return;
  if (!dlg.open) dlg.showModal();
  await refreshJetsonStatus();
}

async function applyJetsonConfig() {
  if (jetsonConfigBusy || busy || managing) return;
  const model = $('jetsonModel')?.value;
  const ctx = Number($('jetsonCtx')?.value);
  const loops = Number($('jetsonLoops')?.value);
  const applyBtn = $('jetsonApply');
  const refreshBtn = $('jetsonRefresh');
  jetsonConfigBusy = true;
  if (applyBtn) applyBtn.disabled = true;
  if (refreshBtn) refreshBtn.disabled = true;
  setJetsonConfigMsg('Checking idle status and applying Jetson settings (safe restart if changed)…');
  try {
    const r = await call('jetson/configure', {model, ctx, loops, allow_restart: true});
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.error) {
      setJetsonConfigMsg(data.error || 'Could not update Jetson settings.', true);
      return;
    }
    const summary = formatJetsonSummary(data);
    if (data.unchanged) {
      setJetsonConfigMsg('No restart needed — Jetson already runs ' + summary + '.');
    } else {
      const loadNote = Number.isInteger(data.load_ms) ? ' in ' + (data.load_ms / 1000).toFixed(1) + ' s' : '';
      setJetsonConfigMsg('Verified safe restart' + loadNote + ': ' + summary + '.');
      say('Jetson updated: ' + summary + '.');
    }
    await refreshJetsonStatus();
  } catch (e) {
    setJetsonConfigMsg(e?.message || 'Could not update Jetson settings.', true);
  } finally {
    jetsonConfigBusy = false;
    if (refreshBtn) refreshBtn.disabled = false;
    if (applyBtn && !$('jetsonStatus')?.textContent.includes('unreachable')) {
      const msgEl = $('jetsonConfigMessage');
      if (!msgEl?.classList.contains('err')) applyBtn.disabled = false;
    }
  }
}

async function consultJetson() {
  if (busy || managing || $('config').open || $('jetsonConfig')?.open) return;
  if (DoryPictures.busy()) return say('One moment: the picture is still being prepared.');
  const input = prompt.value.trim();
  if (!input) {
    say('Checking Jetson tunnel…');
    try {
      const r = await call('jetson/status', {});
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.reachable) {
        return say(data.error || 'Jetson tunnel is not reachable at http://127.0.0.1:8080/v1/chat/completions.', true);
      }
      const summary = formatJetsonSummary(data);
      const modelName = summary ? ' (' + summary + ')' : (data.model ? ' (' + fileName(data.model) + ')' : '');
      say('Jetson reachable at ' + data.endpoint + modelName + '. Type a prompt and click Jetson BF16 to consult it, or click the sliders to configure.');
    } catch {
      say('Could not check Jetson status.', true);
    }
    return;
  }
  const start = performance.now(), elapsed = () => (performance.now() - start) / 1000;
  const think = $('think').checked;
  const session = busy = new AbortController();
  if (!current) current = {id:chatId(), messages:[]};
  const chat = current;
  chats = [chat, ...chats.filter(c => c !== chat)];
  const user = {role:'user', content:input};
  chat.messages.push(user);
  const rawJetson = chat.messages
    .filter(m => !m.displayOnly && typeof m.content === 'string' && m.content.trim())
    .map(({role, content}) => ({role, content: content.trim().slice(0, 24000)}));
  const jetsonMessages = [];
  let chars = 0;
  for (let i = rawJetson.length - 1; i >= 0 && jetsonMessages.length < 32; i--) {
    const m = rawJetson[i];
    if (jetsonMessages.length && chars + m.content.length > 36000) break;
    jetsonMessages.unshift(m);
    chars += m.content.length;
  }
  const reply = {role:'assistant', content:'', reason:'', calls:[], notices:[], pending:true};
  chat.messages.push(reply);
  const keep = () => { chat.at = Date.now(); save(); };
  keep();
  $('welcome').hidden = true;
  const userView = message(user);
  sidebar();
  prompt.value = '';
  resize();
  controls();
  const view = message(reply);
  let error = '', tokens = 0, speed = 0, modelLabel = '', metaSummary = '';
  const update = () => say('Consulting Jetson · ' + elapsed().toFixed(1) + ' s');
  update();
  const timer = setInterval(update, 250);
  scroll();
  try {
    const r = await call('jetson/consult', {messages: jetsonMessages, reasoning: think}, session.signal);
    const data = await r.json().catch(() => ({}));
    session.signal.throwIfAborted();
    if (!r.ok || data.error) throw Error(data.error || (r.status === 403 ? 'Reload the chat window to reconnect.' : 'Jetson consultation failed.'));
    reply.content = String(data.reply || '');
    if (data.reasoning && think) {
      reply.reason = String(data.reasoning);
      view.more.hidden = false;
      view.why.textContent = reply.reason;
    }
    tokens = Number.isSafeInteger(data.usage?.completion_tokens) ? data.usage.completion_tokens : 0;
    speed = Number(data.tokens_per_second) > 0 ? Number(data.tokens_per_second) : 0;
    modelLabel = data.model ? fileName(data.model) : 'BF16';
    metaSummary = formatJetsonSummary(data);
  } catch (e) {
    error = session.signal.aborted ? 'Stopped by the user.' : e.message === 'Failed to fetch' ? 'Reopen Dory Chat from the desktop to reconnect.' : e.message;
    session.abort();
  } finally {
    clearInterval(timer);
    if (leaving) return;
    const seconds = elapsed(), stopped = error === 'Stopped by the user.';
    const bottom = atBottom();
    say(stopped ? 'Stopped.' : error, Boolean(error) && !stopped);
    delete reply.pending;
    if (reply.content) {
      if (error) reply.error = error;
      if (tokens && seconds > 0) reply.speed = (tokens / seconds).toFixed(2) + ' tok/s send to done';
      reply.stats = [
        'Jetson (127.0.0.1:8080)',
        metaSummary || modelLabel,
        speed ? speed.toFixed(1) + ' tok/s while writing' : '',
        tokens ? tokens.toLocaleString('en-GB') + ' tokens' : '',
        seconds.toFixed(2) + ' s total'
      ].filter(Boolean).join(' · ');
      view.finish();
      keep();
    } else {
      view.cancel();
      view.row.remove();
      userView.row.remove();
      chat.messages.splice(-2);
      if (!chat.messages.length) {
        removeChat(chat);
        current = null;
        $('welcome').hidden = false;
      }
      prompt.value = input + (prompt.value ? '\n' + prompt.value : '');
      resize();
      keep();
    }
    busy = null;
    controls();
    sidebar();
    if (!document.activeElement?.closest('#historySearch,#historyResults')) prompt.focus();
    if (bottom) scroll();
  }
}

// Settings expose public metadata only. Login fields are write-only.
const config = $('config'), url = $('serverUrl'), label = $('serverName'), token = $('serverToken');
const loginMethod = $('serverAuth'), username = $('serverUsername'), password = $('serverPassword');
const savedMethod = () => server.authentication || (server.hasToken ? 'Bearer' : 'None');
function configControls() {
  const same = server.configured && url.value.trim() === server.url;
  const method = loginMethod.value;
  const keeping = same && server.hasToken && method === savedMethod();
  $('bearerFields').hidden = method !== 'Bearer';
  $('basicFields').hidden = method !== 'Basic';
  token.placeholder = keeping ? 'Saved — leave blank to keep it' : 'Paste an access token';
  username.placeholder = keeping ? 'Saved — leave blank to keep it' : 'Username';
  password.placeholder = keeping ? 'Saved — leave blank to keep it' : 'Password';
  $('credentialHint').textContent = method === 'None' ?
    'This connection will use no login details.' : keeping ?
    'Your login is saved. Saving keeps it; fill these fields only to replace it.' :
    'Enter the login for this server. Your details are stored on this computer.';
  for (const field of [label, url, token, loginMethod, username, password]) field.disabled = configBusy;
  const edited = !same || label.value.trim() !== server.name || method !== savedMethod() ||
    Boolean(token.value || username.value || password.value);
  $('disconnect').disabled = configBusy || !server.configured;
  $('testConfig').disabled = configBusy || !server.configured || edited;
  $('testConfig').title = edited ? 'Save and connect to apply these changes' : 'Check the saved connection again';
  $('saveConfig').disabled = configBusy || !url.value.trim();
  for (const button of $('presets').querySelectorAll('button')) button.disabled = configBusy;
}
function populateConfig() {
  const {configured, connected, name, tools} = server;
  const checked = server.checkedAt ? new Date(server.checkedAt) : null;
  const stamp = checked && Number.isFinite(checked.getTime()) ?
    'Checked ' + checked.toLocaleTimeString('en-GB', {hour:'2-digit',minute:'2-digit',second:'2-digit'}) : '';
  $('connection').textContent = !configured ? 'Choose a connection below' :
    [connected ? 'Connected' : server.connectionError ? 'Connection failed' : 'Ready to connect',
      name || server.url, connected ? (tools.length || server.toolCount || 0) + ' tools available' : '', stamp].filter(Boolean).join(' · ');
  $('connection').classList.toggle('connected', connected);
  label.value = name || '';
  url.value = server.url || '';
  loginMethod.value = savedMethod();
  token.value = username.value = password.value = '';
  $('toolList').hidden = !tools.length;
  $('toolSummary').textContent = 'Available tools (' + tools.length + ')';
  $('toolList').querySelector('ul').replaceChildren(...tools.map(t => make('li', '', t)));
  configControls();
}
function profileTitle(p) {
  if (p.label) return String(p.label);
  if (p.id === 'primary' || p.id === 'cloud') return 'Cloud · Private SG';
  if (p.id === 'local') return 'Local · MSI (SG4)';
  if (p.id === 'read') return 'Cloud · Read-only';
  return p.name || 'Saved connection';
}
function savePayload() {
  if (!url.reportValidity() || !url.value.trim()) return null;
  const method = loginMethod.value;
  const same = server.configured && url.value.trim() === server.url && savedMethod() === method;
  const payload = {name:label.value.trim(),url:url.value.trim(),token:''};
  if (method === 'None') payload.clearToken = true;
  else if (method === 'Bearer') {
    payload.token = token.value.trim();
    payload.authScheme = 'Bearer';
    if (!payload.token && !(same && server.hasToken)) throw Error('Enter an access token or choose No login.');
  } else if (method === 'Basic') {
    payload.authScheme = 'Basic';
    if (username.value || password.value) {
      if (!username.value || !password.value) throw Error('Enter both the username and password, or leave both blank to keep your saved login.');
      if (username.value.includes(':')) throw Error('The username cannot contain a colon.');
      const bytes = new TextEncoder().encode(username.value + ':' + password.value);
      payload.token = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''));
    } else if (!(same && server.hasToken)) throw Error('Enter the username and password for this connection.');
  } else throw Error('Choose a login method.');
  return payload;
}
async function mcpAction(action, preset) {
  if (configBusy || busy) return;
  const note = $('configMessage');
  let payload = action === 'preset' ? {id:preset} : {};
  if (action === 'save') {
    try { payload = savePayload(); }
    catch (e) { note.textContent = e.message; note.classList.add('error'); return; }
    if (!payload) return;
  }
  if (action === 'remove' && !confirm('Disconnect this server and remove its active saved login? Your other saved profiles will remain available.')) return;
  const keepMcp = $('mcp').checked;
  configBusy = true;
  choosing = ['save','preset','remove'].includes(action);
  configControls();
  note.classList.remove('error');
  note.textContent = {preset:'Connecting to the selected profile…',status:'Checking connection…',save:'Saving and connecting…',test:'Checking connection…',remove:'Disconnecting…'}[action];
  try {
    const r = await call('mcp/' + action, payload);
    const metadata = await r.json();
    if (!r.ok || metadata.error) throw Error(metadata.error || 'Could not update this connection.');
    server = {
      configured:metadata.configured === true,connected:metadata.connected === true,
      name:String(metadata.name || ''),url:String(metadata.url || ''),hasToken:metadata.hasToken === true,
      authentication:String(metadata.authentication || (metadata.hasToken ? 'Bearer' : 'None')),
      checkedAt:metadata.checkedAt || '',connectionError:metadata.connectionError || '',
      tools:Array.isArray(metadata.tools) ? metadata.tools.filter(t => typeof t === 'string') : []
    };
    const choices = $('presets');
    const available = Array.isArray(metadata.presets) ? metadata.presets : [];
    choices.hidden = !available.length;
    choices.replaceChildren(...available.map(p => {
      const b = make('button', '', profileTitle(p));
      b.title = p.description || p.url;
      b.setAttribute('aria-pressed',String(server.url === p.url));
      b.onclick = () => mcpAction('preset',p.id);
      return b;
    }));
    populateConfig();
    if (server.connectionError) {
      note.textContent = (action === 'save' || action === 'preset' ? 'Settings saved. ' : '') + server.connectionError;
      note.classList.add('error');
    } else note.textContent = action === 'remove' ? 'Disconnected.' : server.connected ?
      (action === 'save' ? 'Saved and connected. ' : 'Connection verified. ') + 'Your saved login is kept.' : '';
  } catch (e) {
    if (['test','save','preset','status'].includes(action)) {
      server.connected = false;
      server.tools = [];
      server.connectionError = 'Connection could not be verified.';
      $('connection').textContent = 'Connection could not be verified';
      $('connection').classList.remove('connected');
    }
    const message = e instanceof SyntaxError ? 'MCP settings unavailable. Reopen Dory Chat.' : e.message;
    note.textContent = payload.token ? message.split(payload.token).join('•••') : message;
    note.classList.add('error');
  } finally {
    delete payload.token;
    token.value = username.value = password.value = '';
    configBusy = choosing = false;
    configControls();
    controls();
  }
}
$('settings').onclick = () => {
  if (busy || managing) return;
  populateConfig();
  config.showModal();
  if (!configBusy) mcpAction('status');
};
$('closeConfig').onclick = () => config.close();
config.onclose = () => { token.value = username.value = password.value = ''; };
$('saveConfig').onclick = () => mcpAction('save');
$('testConfig').onclick = () => mcpAction('test');
$('disconnect').onclick = () => mcpAction('remove');
for (const field of [token,url,label,username,password]) field.oninput = () => {
  $('configMessage').textContent = '';
  configControls();
};
loginMethod.onchange = () => {
  token.value = username.value = password.value = '';
  $('configMessage').textContent = '';
  configControls();
};


async function manage(action) {
  if (busy || managing) return;
  const warm = action === 'warm';
  managing = true;
  controls();
  if (small()) document.body.classList.add('closed');
  say(warm ? 'Warming up ' + (MODELS[modelSettings().model] || 'model') + '…' : 'Releasing model…');
  try {
    const r = await call(action, warm ? modelSettings() : {});
    const detail = await r.text();
    if (!r.ok) throw Error(detail || 'Unable to change model state. Try again.');
    say(warm ? (detail && detail !== 'ok' ? detail : 'Dory is ready.') : 'Model unloaded. It will load on the next message.');
  } catch (e) { say(e.message === 'Failed to fetch' ? 'Reopen Dory Chat to reconnect.' : e.message, true); }
  finally { managing = false; controls(); }
}
$('new').onclick = () => openChat(null);
$('hide').onclick = $('shade').onclick = () => document.body.classList.add('closed');
$('menu').onclick = () => document.body.classList.remove('closed');
$('release').onclick = () => manage('unload');
$('warm').onclick = () => manage('warm');
$('model').onchange = () => {
  const m = $('model').value;
  if ((m === 'ouro14' || m === 'ouro14q5') && Number($('ctx').value) > 32768) { $('ctx').value = '8192'; rememberSetting('ctx'); }
  else if ((m === 'ouro14fp16' || m === 'ouro26fp16') && Number($('ctx').value) > 8192) { $('ctx').value = '4096'; rememberSetting('ctx'); }
  else if ((m === 'ouro26' || m === 'ouro26q5') && Number($('ctx').value) > 16384) { $('ctx').value = '4096'; rememberSetting('ctx'); }
  else if (!isOuro(m) && Number($('ctx').value) === 4096) { $('ctx').value = '8192'; rememberSetting('ctx'); }
  rememberSetting('model'); updateHeading(); meter(); showSizes();
  say({q4: '4-bit Dory: the fastest and smallest version.', q5: '5-bit Dory: a little more exact than 4-bit, and a little slower.', q6: '6-bit Dory: Q6_K weights in a 3.43 GB file.', q7: '7-bit Dory: imatrix mixed Q8_0/Q6_K weights in a 3.77 GB file.', q8: '8-bit Dory: full Q8_0 weights in a 4.39 GB file.', q9: '9-bit Dory: imatrix Q8_0 + lossless F16 (output.weight & all loop tensors) in a 4.90 GB file (9.52 bpw).', bf: '16-bit Dory: full BF16 with Rattle recurrent-first GPU placement (all 24 looped layers on RTX 2060).', ouro14: 'Ouro-1.4B-Thinking (ByteDance): 4-bit W4G64 native CUDA kernels on RTX 2060 (1–8 passes, 4K–64K ctx) with full Tools, Computer, Autonomous & SG MCP access.', ouro14q5: 'Ouro-1.4B-Thinking (ByteDance): 5-bit W5G64 native CUDA kernels (half the error of 4-bit, ~0.999 cosine accuracy, 1–8 passes, 4K–64K ctx) on RTX 2060 with full Tools/Computer/SG MCP access.', ouro14fp16: 'Ouro-1.4B-Thinking (ByteDance): unquantized FP16 weights converted from BF16 checkpoint (RTX 2060 sm_75 lacks native hardware BF16) + INT8 KV, with automatic CPU offload if VRAM is tight and full Tools/Computer/SG MCP access.', ouro26: 'Ouro-2.6B-Thinking (ByteDance): 48-layer 4-bit W4G64 native CUDA kernels on RTX 2060 (1–8 passes, 4K–64K ctx) with full Tools, Computer, Autonomous & SG MCP access.', ouro26q5: 'Ouro-2.6B-Thinking (ByteDance): 48-layer 5-bit W5G64 native CUDA kernels (~2.08 GB, fits 48/48 layers on RTX 2060, ~0.999 cosine accuracy) with full Tools, Computer, Autonomous & SG MCP access.', ouro26fp16: 'Ouro-2.6B-Thinking (ByteDance): unquantized FP16 weights converted from BF16 checkpoint (5.0 GiB total) with GPU-streamed prefill + hybrid RTX 2060 GPU/AVX2 CPU decode + INT8 KV and full Tools/Computer/SG MCP access.', jbf: 'Jetson AGX Orin 64GB API: full 16-bit BF16 over local tunnel (127.0.0.1:8080/8081) with streaming, tools and MCP.', jq8: 'Jetson AGX Orin 64GB API: 8-bit Q8_0 over local tunnel (127.0.0.1:8080/8081).', jq6: 'Jetson AGX Orin 64GB API: 6-bit Q6_K over local tunnel (127.0.0.1:8080/8081).', jq5: 'Jetson AGX Orin 64GB API: 5-bit Q5_K_M over local tunnel (127.0.0.1:8080/8081).', jq4: 'Jetson AGX Orin 64GB API: 4-bit Q4_K_M over local tunnel (127.0.0.1:8080/8081).', jq3: 'Jetson AGX Orin 64GB API: 3-bit Q3_K_M compact GGUF over local tunnel (127.0.0.1:8080/8081).', jdpk: 'Jetson AGX Orin 64GB API: non-GGUF DoryPack-W4G64 SM-87 CUDA fastest accurate engine over local tunnel (127.0.0.1:8080/8081).', jdpk3: 'Jetson AGX Orin 64GB API: non-GGUF 3-bit DoryPack-W3G64 SM-87 CUDA ultra-fast engine over local tunnel (127.0.0.1:8080/8081).'}[m]);
};
$('loops').onchange = () => {
  rememberSetting('loops'); meter(); showSizes();
  const m = $('model').value, n = Number($('loops').value);
  const who = isOuro(m) ? 'Ouro' : 'Dory';
  say(who + ' uses ' + $('loops').selectedOptions[0].text + ' from the next message.' + (isOuro(m) && n > 4 ? ' (Passes 5–8 extrapolate beyond Ouro’s 4 trained steps and use more KV memory.)' : ''));
};
if ($('earlyExit')) $('earlyExit').onchange = () => {
  rememberSetting('earlyExit'); meter();
  const v = Number($('earlyExit').value);
  say(v >= 1 ? 'Ouro runs all selected passes (early exit off).' : 'Ouro adaptive early exit set to ' + v + ' (exits earlier via Ouro’s gate on easier tokens).');
};
$('ctx').onchange = () => {
  rememberSetting('ctx'); meter();
  const n = Number($('ctx').value), s = sizes.find(x => x.ctx === n), who = isOuro($('model').value) ? 'Ouro' : 'Dory';
  const note = s?.kvFitsGpu === false ? ' At this context size, full KV exceeds RTX 2060 VRAM (~' + (s.estMiB / 1024).toFixed(1) + ' GB est.) and spills safely to CPU RAM.' :
    slower(n) ? ' At this size it no longer fits fully on the graphics card, so replies are slower.' : '';
  say(who + ' can see up to ' + n.toLocaleString('en-GB') + ' tokens at once from the next message.' + note);
};
$('overflow').onchange = () => { rememberSetting('overflow'); meter(); say({summary:'When the context is full, Dory summarises the older messages and carries on.', middle:'When the context is full, Dory keeps your first message and the newest ones.', truncate:'When the context is full, Dory leaves out the oldest messages.', off:'Dory stops when the context is full.'}[$('overflow').value]); };
prompt.oninput = resize;
send.onclick = submit;
if ($('consultJetson')) $('consultJetson').onclick = consultJetson;
if ($('jetsonSettings')) $('jetsonSettings').onclick = openJetsonConfig;
if ($('closeJetsonConfig')) $('closeJetsonConfig').onclick = () => $('jetsonConfig')?.close();
if ($('jetsonRefresh')) $('jetsonRefresh').onclick = () => refreshJetsonStatus();
if ($('jetsonApply')) $('jetsonApply').onclick = applyJetsonConfig;
if ($('jetsonConfig')) $('jetsonConfig').onclick = e => { if (e.target === $('jetsonConfig')) $('jetsonConfig').close(); };
// ---- Precontext (editable system prompt + reset to lean default) ------------------------------------------
let lastDefaultPrecontext = 'You are Dory. Tools are switched off.';
function getCustomPrecontext() {
  try {
    const v = localStorage.getItem('dory.precontext');
    return v !== null && v.trim() ? v.trim() : null;
  } catch { return null; }
}
function syncPrecontextButton() {
  const btn = $('precontextBtn');
  if (!btn) return;
  const custom = getCustomPrecontext() !== null;
  btn.classList.toggle('custom', custom);
  btn.textContent = custom ? 'Precontext · Custom' : 'Precontext';
}
function updatePrecontextMeta(text, isCustom) {
  const el = $('precontextMeta');
  if (!el) return;
  const s = String(text || '').trim();
  const est = s ? Math.max(1, Math.ceil(s.length / 2.9)) : 0;
  el.textContent = (isCustom ? 'Custom precontext' : 'Lean default') + ' · ~' + est.toLocaleString('en-GB') + ' tokens (' + s.length.toLocaleString('en-GB') + ' chars)';
}
async function fetchDefaultPrecontext() {
  try {
    const tools = $('tools').checked;
    const r = await call('precontext/default', {model: $('model').value, tools, computer: tools && $('computer').checked, mcp: tools && $('mcp').checked});
    if (r.ok) {
      const d = await r.json();
      if (typeof d.defaultText === 'string') lastDefaultPrecontext = d.defaultText;
    }
  } catch {}
  return lastDefaultPrecontext;
}
async function openPrecontextDialog() {
  const dlg = $('precontextDialog'), boxEl = $('precontextText'), msgEl = $('precontextMessage');
  if (!dlg || !boxEl || busy || managing) return;
  if (msgEl) msgEl.textContent = '';
  const def = await fetchDefaultPrecontext();
  const custom = getCustomPrecontext();
  boxEl.value = custom !== null ? custom : def;
  updatePrecontextMeta(boxEl.value, custom !== null);
  if (!dlg.open) dlg.showModal();
  boxEl.focus();
}
function savePrecontextEdit() {
  const dlg = $('precontextDialog'), boxEl = $('precontextText'), msgEl = $('precontextMessage');
  if (!boxEl) return;
  const val = boxEl.value.trim();
  try {
    if (!val || val === lastDefaultPrecontext.trim()) {
      localStorage.removeItem('dory.precontext');
      boxEl.value = lastDefaultPrecontext;
      syncPrecontextButton();
      updatePrecontextMeta(lastDefaultPrecontext, false);
      say('Using lean default precontext.');
    } else {
      localStorage.setItem('dory.precontext', val);
      syncPrecontextButton();
      updatePrecontextMeta(val, true);
      say('Saved custom precontext (~' + Math.max(1, Math.ceil(val.length / 2.9)) + ' tokens).');
    }
  } catch {
    if (msgEl) msgEl.textContent = 'Could not save precontext in browser storage.';
    return;
  }
  dlg?.close();
}
async function resetPrecontextToDefault() {
  const boxEl = $('precontextText'), msgEl = $('precontextMessage');
  try { localStorage.removeItem('dory.precontext'); } catch {}
  const def = await fetchDefaultPrecontext();
  if (boxEl) boxEl.value = def;
  syncPrecontextButton();
  updatePrecontextMeta(def, false);
  if (msgEl) msgEl.textContent = 'Reset to lean default precontext.';
  say('Reset precontext to lean default.');
}
if ($('precontextBtn')) $('precontextBtn').onclick = openPrecontextDialog;
if ($('closePrecontext')) $('closePrecontext').onclick = () => $('precontextDialog')?.close();
if ($('precontextDialog')) $('precontextDialog').onclick = e => { if (e.target === $('precontextDialog')) $('precontextDialog').close(); };
if ($('savePrecontext')) $('savePrecontext').onclick = savePrecontextEdit;
if ($('resetPrecontext')) $('resetPrecontext').onclick = resetPrecontextToDefault;
if ($('precontextText')) $('precontextText').oninput = () => {
  const v = $('precontextText').value.trim();
  updatePrecontextMeta(v, Boolean(v) && v !== lastDefaultPrecontext.trim());
  if ($('precontextMessage')) $('precontextMessage').textContent = '';
};
syncPrecontextButton();
if ($('browseChats')) $('browseChats').onclick = openAllChats;
if ($('closeAllChats')) $('closeAllChats').onclick = () => $('allChatsDialog')?.close();
if ($('allChatsDialog')) $('allChatsDialog').onclick = e => { if (e.target === $('allChatsDialog')) $('allChatsDialog').close(); };
if ($('allChatsFilter')) $('allChatsFilter').oninput = renderAllChats;
if ($('allChatsSort')) $('allChatsSort').onchange = renderAllChats;
if ($('allChatsLoadKept')) $('allChatsLoadKept').onclick = async () => {
  await window.DoryHistory?.bringBack?.();
  renderAllChats();
};
prompt.onkeydown = e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (!busy) submit();
  }
};
window.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && String(e.key || '').toLowerCase() === 'k') {
    e.preventDefault();
    openAllChats();
    return;
  }
  if (e.key !== 'Escape' || config.open || $('jetsonConfig')?.open || $('allChatsDialog')?.open || $('precontextDialog')?.open) return;
  if (busy) { busy.abort(); }
  else if (small()) document.body.classList.add('closed');
});
// Closing or reloading the window in the middle of a reply keeps what is there, and Dory stops at once: nobody could see or stop it.
window.addEventListener('pagehide', () => {
  if (!busy) return;
  if (current) { current.at = Date.now(); save(); }
  leaving = true;
  busy.abort();
});
window.addEventListener('pageshow', e => { if (e.persisted && leaving) location.reload(); });
window.matchMedia('(max-width: 840px)').addEventListener('change', e => document.body.classList.toggle('closed', e.matches));
document.querySelectorAll('[data-prompt]').forEach(btn => {
  btn.onclick = () => { prompt.value = btn.dataset.prompt; resize(); prompt.focus(); };
});
DoryPictures.start({
  strip: $('attached'), button: $('attach'), input: $('pictureFile'), target: prompt, drop: document.body, say,
  changed: () => { if (!DoryPictures.busy() && $('activity').textContent.startsWith('One moment')) say(''); },
  post: blob => fetch('/picture', {method: 'POST', headers: {'Content-Type': blob.type, 'X-Dory': key}, body: blob})
});
let rememberedChat = null;
try { const id = localStorage.getItem('dory.activeChat'); rememberedChat = chats.find(c => c.id === id) || null; } catch {}
openChat(rememberedChat);
const workersUi = window.DoryWorkers?.start({ call, onUnload: () => manage('unload'), onNotify: (msg, bad) => say(msg, bad) });
if ($('cleanZombies')) $('cleanZombies').onclick = async () => {
  const b = $('cleanZombies');
  if (b.disabled) return;
  b.disabled = true;
  try {
    if (workersUi?.closeZombies) await workersUi.closeZombies();
    else {
      const r = await call('workers/close', {mode: 'zombies'});
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw Error(d.error || 'Could not close zombie workers.');
      say(d.closed?.length ? 'Closed ' + d.closed.length + ' zombie worker(s).' : 'No zombie workers found.');
    }
  } catch (e) { say(e.message || 'Could not close zombie workers.', true); }
  finally { b.disabled = false; }
};
window.DoryHistory?.start({ chats: () => chats, current: () => current, open: openChat, refresh: () => { save(); sidebar(); }, onKeptChange: () => { updateChatCounts(); if ($('allChatsDialog')?.open) renderAllChats(); }, call, box, flow });
const initialMcpStatus = mcpAction('status');
// The saved server is known at once. The full check above, which may have to wait for a silent server, goes on beside it.
const savedMcpStatus = call('mcp/status', {saved: true}).then(r => r.json()).then(saved => {
  if (saved.configured !== true) return initialMcpStatus;
  if (!server.configured) Object.assign(server, {configured: true, name: String(saved.name || ''), url: String(saved.url || '')});
  controls();
}).catch(() => initialMcpStatus);
updateHeading();
showSizes();
function alive() {
  call('alive').catch(() => { if (!busy && !managing) say('Connection lost. Reopen Dory Chat from the desktop.', true); });
}
alive();
setInterval(alive, 30000);


