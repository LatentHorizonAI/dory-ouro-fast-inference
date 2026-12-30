'use strict';
// Finds words in saved chats. The page uses it for the search box and the server uses it
// for Dory's search_previous_chats tool, so both find the same things.
// It accepts misspelt words, on either side, because chats are typed quickly.
(function (root, make) {
  const api = make();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DoryChatSearch = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  // Words that say little about a chat. They still count a bit, and count fully
  // when a search has nothing else.
  const COMMON = new Set((
    'a an the i im ive id you u ur we us me my mine your yours our it its he she they them his her their ' +
    'is are was were be been am do did does done doing to of in on at for and or but not no yes yeah that this these those ' +
    'what whats when where which who how why can could would should will shall may might have has had having with about from as so if ' +
    'then than there here some any all please pls plz ok okay oh lol also just again too very really ' +
    'earlier before previous previously last past ago time said say says saying tell told talk talked talking spoke discuss discussed ' +
    'chat chats conversation conversations message messages remember recall find found search look looked show give get got want wants need user ' +
    // The quick spellings of the same words.
    'wat wats wot dat dats dis da wen wer wheres whos hows theres hav hv abt bout wud cud shud thats dont doesnt didnt cant wont isnt make made thing things stuff something').split(' '));

  // Same length in and out, so a position in the folded text is a position in the original.
  const PLAIN = /^[\x00-\x7f]*$/;
  function foldChar(ch) {
    if (ch === '\u2018' || ch === '\u2019' || ch === '\u02bc') return "'";
    if (ch === '\u00a0') return ' ';
    const accented = (ch >= '\u00c0' && ch <= '\u024f') || (ch >= '\u0370' && ch <= '\u04ff') || (ch >= '\u1e00' && ch <= '\u1fff');
    const base = accented ? ch.normalize('NFD')[0] : ch, low = base.toLowerCase();
    return low.length === 1 ? low : base;
  }
  const fold = text => (PLAIN.test(text) ? text : text.replace(/[^\x00-\x7f]/g, foldChar)).toLowerCase();

  const WORD = /[\p{L}\p{N}]+/gu;
  // The first part of a text, with "…" when something was left out.
  const cut = (text, most) => text.length > most ? text.slice(0, most - 1).replace(/[\ud800-\udbff]$/, '').trimEnd() + '…' : text;
  const textOf = m => typeof m.text === 'string' ? m.text : typeof m.content === 'string' ? m.content : '';
  // The pictures of a message, with their name and what Dory was told they show.
  const picsOf = m => { const list = m.pics || m.images; return Array.isArray(list) ? list.filter(p => p && typeof p === 'object') : []; };
  const picLine = p => ['Picture', p.name, p.description].filter(x => typeof x === 'string' && x).join(' · ');

  // Things that look like passwords or sign-in keys are left out of the copy on the disk and of Dory's answers.
  // The chat in the page keeps them. Every pattern has limits, so that no text can make it slow.
  const GONE = '[key left out]';
  const KEYS = [
    /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g,
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{18,}|hf_[A-Za-z0-9]{20,}|xox[abeoprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{30,})/g,
    /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    /\bAIza[0-9A-Za-z_-]{30,}/g,
    /(?:(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,2000}|(?<=[-_])eyJ[A-Za-z0-9_-]{8,300})\.[A-Za-z0-9_-]{8,8000}\.[A-Za-z0-9_-]{5,2000}/g
  ];
  // token=..., "api_key": "...", password is ...  The value must look like one: 8 or more signs with a digit.
  const NAMED = /((?:token|secret|passw(?:or)?d|(?<![A-Za-z])pwd|passcode|signature|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key)["']?(?:\s?[=:]\s?|\s+is\s+)["']?)((?=[^\s"'&<>,;)]{0,200}\d)(?:[^\s"'&<>,;)]|&(?![\w.-]{1,60}=)){8,})/gi;
  // Paths, placeholders and program code such as crypto.randomBytes(32), process.env.KEY_1 or $DB_PASSWORD stay.
  const CODE = /^(?:[/~.\\{<([]|[A-Za-z]:[\\/]|[$%](?:[A-Z_][A-Z0-9_]*\b|[{(])|(?:process|crypto|os|env|self|this|config|settings|secrets|args|req|request|options|opts|params|ctx|window|document|localStorage)\.|(?:[A-Za-z_]+|(?:sha|md|hash|base)\d+)[[(])/;
  function hideKeys(text) {
    let out = text;
    for (const key of KEYS) out = out.replace(key, GONE);
    // sk-... keys have dashes and underscores inside, so look for digits and capitals to tell them from ordinary words.
    out = out.replace(/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{20,}/g, key => /\d/.test(key) && (/[A-Z]/.test(key) || key.replace(/\D/g, '').length > 3) ? GONE : key);
    return out.replace(/\b([Bb]earer|Basic)\s+[A-Za-z0-9._~+/=-]{20,}/g, '$1 ' + GONE)
      // https://name:password@host and https://token@host
      .replace(/(:\/\/[^\s/:@]{0,100}:)[^\s/]{1,200}@/g, '$1' + GONE + '@')
      .replace(/(:\/\/)(?=[^\s/:@]{0,200}\d)[A-Za-z0-9_.-]{20,200}@/g, '$1' + GONE + '@')
      .replace(NAMED, (all, key, value) => CODE.test(value) ? all : key + GONE)
      // --password ... and curl -u name:...
      .replace(/(\s--?(?:pass(?:word|wd)?|token|secret|api-?key)[ =]["']?)[^\s"'&|;${%<-][^\s"'&|;]{3,}/gi, '$1' + GONE)
      .replace(/(\s(?:-u|--user)[ =]["']?[^\s:"']{1,100}:)(?!\d{1,6}(?:\s|$)|[$%{<])[^\s"']{1,200}/g, '$1' + GONE)
      .replace(/(\b(?:set-)?cookie:\s?)(?=[^\r\n]{0,200}=)[^\r\n]{8,4000}/gi, '$1' + GONE);
  }

  // One short line for a tool Dory used, for example "write_pc_file ~/Desktop/clock.pyw".
  // Long contents, results and anything named like a secret are left out.
  function stepLine(call) {
    if (!call || typeof call.name !== 'string' || !call.name) return '';
    const parts = [];
    for (const [key, value] of Object.entries(call.args && typeof call.args === 'object' ? call.args : {})) {
      if (/content|token|secret|passw|pwd|^pass$|auth|bearer|cookie|credential|(?:api|access|private).?key|^key$/i.test(key) || !['string', 'number'].includes(typeof value)) continue;
      const line = cut(hideKeys(String(value).slice(0, 2000).trim().split(/[\r\n]/, 1)[0]), 100);
      if (line && parts.length < 3) parts.push(line);
    }
    return [call.name, ...parts].join(' ').slice(0, 260);
  }
  const stepsOf = m => Array.isArray(m.tools) ? m.tools.filter(x => typeof x === 'string') :
    Array.isArray(m.calls) ? m.calls.map(stepLine).filter(Boolean) : [];
  const fullText = m => [textOf(m), ...stepsOf(m), ...picsOf(m).map(picLine)].join('\n');

  const cache = new WeakMap();
  function read(chat) {
    const messages = Array.isArray(chat.messages) ? chat.messages : [];
    let size = 0;
    for (const m of messages) {
      size += textOf(m).length + (m.calls?.length || m.tools?.length || 0);
      for (const p of picsOf(m)) size += 1 + (p.description?.length || 0);
    }
    const key = messages.length + ':' + size, old = cache.get(chat);
    if (old && old.key === key) return old;
    const texts = messages.map(fullText), folded = texts.map(fold), words = new Map();
    const add = (word, i) => {
      const at = words.get(word);
      if (!at) words.set(word, [i]);
      else if (at[at.length - 1] !== i) at.push(i);
    };
    folded.forEach((text, i) => {
      let last = null;
      for (const m of text.matchAll(WORD)) {
        const word = m[0];
        if (word.length <= 64) add(word, i);
        // "5-bit", "5 bit" and "chat.js" are also found as "5bit" and "chatjs". Two numbers never become one.
        if (last && m.index === last.end + 1 && !(/\d$/.test(last.word) && /^\d/.test(word)) &&
          (/[-_./]/.test(text[last.end]) || (text[last.end] === ' ' && word.length <= 4 && /\d$/.test(last.word) && !COMMON.has(word))) &&
          last.word.length + word.length <= 40) add(last.word + word, i);
        last = { word, end: m.index + word.length };
      }
    });
    const made = { key, texts, folded, words };
    cache.set(chat, made);
    return made;
  }

  // Which letters a word has, as bits. Words that differ in too many letters need no closer look.
  function letters(s) { let m = 0; for (let i = 0; i < s.length; i++) m |= 1 << (s.charCodeAt(i) & 31); return m; }
  function ones(n) { let c = 0; for (; n; n &= n - 1) c++; return c; }
  // Letters added, missing, changed or swapped, counted up to a limit.
  function distance(a, b, limit) {
    if (Math.abs(a.length - b.length) > limit) return limit + 1;
    let before = null, row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const next = [i];
      let low = i;
      for (let j = 1; j <= b.length; j++) {
        let v = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, before[j - 2] + 1);
        next.push(v);
        if (v < low) low = v;
      }
      if (low > limit) return limit + 1;
      before = row;
      row = next;
    }
    return row[b.length];
  }

  const DIGIT = /\d/, NUMBER = /^\d+$/;
  // How well a word in a chat fits a word in the search, from 0 to 1. Below .65 is a guess at a typing slip.
  function quality(term, word, typing, a = letters(term), b = letters(word)) {
    if (term === word) return 1;
    const n = term.length, share = n / word.length;
    if (word.startsWith(term)) {
      if (NUMBER.test(term) && DIGIT.test(word[n])) return typing && n > 1 ? .7 : 0;
      if (n >= 3 || NUMBER.test(term)) return .68 + .25 * share;
      return typing && n === 2 ? .66 : 0;
    }
    if (n >= (PLAIN.test(term) ? 3 : 2) && word.includes(term)) return .65 + .15 * share;
    if (DIGIT.test(term) || DIGIT.test(word)) return 0;
    // battery, batteries
    if (n > 4 && word.length > 4 && ((term.endsWith('ies') && term.slice(0, -3) + 'y' === word) || (word.endsWith('ies') && word.slice(0, -3) + 'y' === term))) return .9;
    if (word.length >= 4 && n - word.length <= 3 && term.startsWith(word)) return .7;
    const room = n < 4 ? 0 : n < 8 ? 1 : 2;
    if (!room) return 0;
    // One slip changes at most one letter on each side.
    const near = ones(a & ~b) <= room && ones(b & ~a) <= room;
    if (near && (n > 5 || term[0] === word[0])) {
      const d = distance(term, word, room);
      if (d <= room) return d === 1 ? .6 : .48;
    }
    if (typing && n >= 5 && word.length > n && distance(term, word.slice(0, n), 1) <= 1) return .45;
    return 0;
  }

  function split(query) {
    const text = fold(String(query ?? '').slice(0, 400)), found = [...text.matchAll(WORD)];
    const typed = found.length && found.at(-1).index + found.at(-1)[0].length === text.length;
    let words = found.map((m, i) => ({ word: m[0].slice(0, 64), typing: Boolean(typed) && i === found.length - 1 }));
    // A lone letter is usually the rest of "don't" or "Scott's".
    if (words.length > 1) words = words.filter(w => w.word.length > 1 || DIGIT.test(w.word) || !PLAIN.test(w.word));
    const seen = new Set();
    words = words.filter(w => !seen.has(w.word) && seen.add(w.word)).slice(0, 24);
    const all = words.every(w => COMMON.has(w.word));
    for (const w of words) { w.common = !all && COMMON.has(w.word); w.bits = letters(w.word); }
    // Eight main words say enough. More would make a pasted line slow to search.
    let main = 0;
    return words.filter(w => w.common || ++main <= 8);
  }

  // Search chats. strict = every main word must be somewhere in the chat, unless no chat has them all.
  function search(chats, query, { limit = 20, strict = false, quotes = 2, width = 150 } = {}) {
    const terms = split(query);
    if (!terms.length || !chats.length) return { terms: terms.map(t => t.word), results: [], close: false, total: 0 };
    const pairs = terms.slice(1).map((t, i) => terms[i].word + t.word);
    const fits = new Map();
    function fit(word) {
      let row = fits.get(word);
      if (row) return row;
      const bits = letters(word);
      row = terms.map(t => quality(t.word, word, t.typing, t.bits, bits));
      // "hack athon" also finds "hackathon".
      pairs.forEach((pair, i) => {
        if (pair.length < 4 || row[i] >= .9 && row[i + 1] >= .9) return;
        const q = quality(pair, word, false);
        if (q >= .9) { row[i] = Math.max(row[i], .85); row[i + 1] = Math.max(row[i + 1], .85); }
      });
      if (!row.some(Boolean)) row = NONE;
      fits.set(word, row);
      return row;
    }
    const top = new Float64Array(terms.length);
    const scans = chats.map((chat, order) => {
      const index = read(chat), found = [];
      for (const [word, at] of index.words) {
        const row = fit(word);
        if (row === NONE) continue;
        found.push({ word, at, row });
        for (let t = 0; t < terms.length; t++) if (row[t] > top[t]) top[t] = row[t];
      }
      return { chat, order, index, found };
    });
    // "airfryer" also finds "air fryer", when no chat has it as one word.
    terms.forEach((t, i) => {
      if (top[i] >= .65 || t.word.length < 6 || DIGIT.test(t.word)) return;
      for (const s of scans) for (let k = 3; k <= t.word.length - 3; k++) {
        const a = t.word.slice(0, k), b = t.word.slice(k), first = s.index.words.get(a), second = s.index.words.get(b);
        const at = first && second ? first.filter(m => s.index.folded[m].includes(a + ' ' + b)) : [];
        if (!at.length) continue;
        const row = terms.map((_, j) => j === i ? .85 : 0);
        s.found.push({ word: a, at, row }, { word: b, at, row });
        top[i] = .85;
      }
    });
    // A guess at a short word ("film" for "firm") only counts when nothing fits it better.
    const least = terms.map((t, i) => t.word.length <= 5 && top[i] >= .65 ? .65 : 0);
    const holders = new Float64Array(terms.length);
    for (const s of scans) {
      s.best = new Float64Array(terms.length);
      s.rows = new Map();
      for (const { word, at, row } of s.found) for (let t = 0; t < terms.length; t++) {
        const q = row[t];
        if (!q || q < least[t]) continue;
        if (q > s.best[t]) s.best[t] = q;
        for (const i of at) {
          let m = s.rows.get(i);
          if (!m) s.rows.set(i, m = { fit: new Float64Array(terms.length), words: new Map() });
          if (q > m.fit[t]) m.fit[t] = q;
          const known = m.words.get(word);
          if (known === undefined || terms[t].common < known) m.words.set(word, terms[t].common);
        }
      }
      for (let t = 0; t < terms.length; t++) if (s.best[t]) holders[t]++;
    }
    const weight = terms.map((t, i) => (t.common ? .12 : 1) * Math.log(1.6 + chats.length / (holders[i] + .5)));
    const total = weight.reduce((a, b) => a + b, 0);
    const cover = row => { let sum = 0; for (let t = 0; t < terms.length; t++) sum += weight[t] * row[t]; return sum / total; };
    const phrase = terms.length > 1 ? fold(String(query)).trim().replace(/\s+/g, ' ') : '';
    const ranked = [];
    for (const s of scans) {
      if (!s.rows.size) continue;
      const main = terms.filter((t, i) => !t.common && s.best[i]).length;
      if (!main) continue;
      const hits = [...s.rows].map(([i, m]) => ({ i, words: m.words, score: cover(m.fit) + (phrase && s.index.folded[i].replace(/\s+/g, ' ').includes(phrase) ? .4 : 0) }))
        .sort((a, b) => b.score - a.score || a.i - b.i);
      const title = s.rows.get(0);
      ranked.push({
        chat: s.chat, order: s.order, hits, index: s.index, all: main === terms.filter(t => !t.common).length, cover: cover(s.best),
        score: .65 * hits[0].score + .35 * cover(s.best) + (title ? .12 * cover(title.fit) : 0)
      });
    }
    const complete = ranked.some(r => r.all), most = Math.max(0, ...ranked.map(r => r.cover));
    // A whole sentence has many words that are in no chat. The best chat still counts then, as a close one.
    const kept = ranked.filter(r => complete && strict ? r.all : r.all || (r.cover >= Math.min(.3, most) && r.cover >= most * .55));
    const step = r => Math.round(r.score * 20);
    kept.sort((a, b) => step(b) - step(a) || (b.chat.updated || 0) - (a.chat.updated || 0) || a.order - b.order);
    return {
      terms: terms.map(t => t.word), close: !complete, total: kept.length,
      results: kept.slice(0, limit).map(r => ({
        chat: r.chat, score: r.score,
        hits: r.hits.slice(0, quotes).map(h => ({
          index: h.i, role: r.chat.messages[h.i].role, words: mainWords(h.words),
          ...quote(r.index.texts[h.i], r.index.folded[h.i], mainWords(h.words), width)
        }))
      }))
    };
  }
  const NONE = [];
  function mainWords(words) {
    const main = [...words].filter(([, common]) => !common).map(([w]) => w);
    return main.length ? main : [...words.keys()];
  }

  // Every place where one of these words stands in the text. Joined words such as "5bit" are found in "5-bit" too.
  function places(folded, words, most = 400) {
    if (!words.length) return [];
    const list = words.slice().sort((a, b) => b.length - a.length).slice(0, 40)
      .map(w => [...w].map(c => c.replace(/[\\^$.*+?()[\]{}|]/, '\\$&')).join(w.length <= 40 ? '(?:(?<!\\d)[-_./]|[-_./](?!\\d)|(?<=\\d) (?!\\d))?' : ''));
    const find = new RegExp('(?<![\\p{L}\\p{N}])(?:' + list.join('|') + ')(?![\\p{L}\\p{N}])', 'gu');
    const out = [];
    for (const m of folded.matchAll(find)) {
      out.push([m.index, m.index + m[0].length]);
      if (out.length >= most) break;
    }
    return out;
  }

  const tidy = s => s.replace(/\*\*|__|`+/g, '').replace(/^[ \t]*(?:#{1,6}|>)[ \t]+/gm, '').replace(/\s+/g, ' ');
  // A short piece of the text around the best group of matches, with their positions in it.
  function quote(text, folded, words, width) {
    const marks = places(folded, words);
    let from = 0, best = -1;
    for (let i = 0; i < marks.length; i++) {
      const kinds = new Set();
      for (let j = i; j < marks.length && marks[j][1] - marks[i][0] <= width; j++) kinds.add(folded.slice(...marks[j]));
      if (kinds.size > best) { best = kinds.size; from = marks[i][0]; }
    }
    let a = Math.max(0, from - Math.floor(width * .3)), b = Math.min(text.length, a + width);
    if (b === text.length) a = Math.max(0, b - width);
    // Start and end between words where one is close.
    if (a > 0) { const gap = text.slice(a, a + 18).search(/\s/); if (gap >= 0 && a + gap < from) a += gap + 1; }
    if (b < text.length) { const gap = text.slice(b - 18, b).search(/\s\S*$/); if (gap >= 0) b = b - 18 + gap; }
    // Never cut a picture character in two.
    const half = i => /[\ud800-\udbff][\udc00-\udfff]/.test(text.slice(i - 1, i + 1));
    if (a > 0 && half(a)) a++;
    if (half(b)) b--;
    let out = a > 0 ? '…' : '';
    const at = [];
    let cursor = a;
    const put = s => { const t = tidy(s); out += /\s$/.test(out) || !out || out === '…' ? t.replace(/^\s/, '') : t; };
    for (const [x, y] of marks) {
      if (x < a || y > b) continue;
      put(text.slice(cursor, x));
      const start = out.length;
      put(text.slice(x, y));
      at.push([start, out.length]);
      cursor = y;
    }
    put(text.slice(cursor, b));
    out = out.trimEnd() + (b < text.length ? '…' : '');
    return { quote: out, marks: at };
  }

  function title(chat, most = 80) {
    const first = chat.messages?.find(m => m.role === 'user') || chat.messages?.[0];
    const line = first ? textOf(first).trim().replace(/\s+/g, ' ') : '';
    return line ? cut(line, most) : first && picsOf(first).length ? 'Picture' : 'New chat';
  }

  const dayOf = d => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12).getTime();
  // "today 04:10", "yesterday 21:14 (Sat 26 Dec 2026)", "3 days ago (Thu 24 Dec 2026)".
  function when(ms, now = Date.now()) {
    if (!Number.isFinite(ms)) return '';
    const d = new Date(ms), days = Math.round((dayOf(new Date(now)) - dayOf(d)) / 86400000);
    const clock = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    const day = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).replace(',', '');
    return days === 0 ? 'today ' + clock : days === 1 ? 'yesterday ' + clock + ' (' + day + ')' :
      days > 1 && days < 31 ? days + ' days ago (' + day + ')' : day;
  }
  function shortDate(ms, now = Date.now()) {
    if (!Number.isFinite(ms)) return '';
    const d = new Date(ms), today = new Date(now), days = Math.round((dayOf(today) - dayOf(d)) / 86400000);
    if (days === 0) return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    if (days === 1) return 'Yesterday';
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(d.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }) });
  }

  return { search, title, cut, hideKeys, when, shortDate, stepLine, stepsOf, picsOf, textOf, fold, places, distance, quality };
});
