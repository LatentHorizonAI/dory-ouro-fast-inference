'use strict';
// Dory knows Linux commands better than Windows PowerShell 5.1 and cmd, which refuse or misread many of them.
// prepare() turns the common ones into what Windows understands, so a small slip does not cost a whole step.
// Rules: only change what Windows would refuse or misread, never change a command that deletes something,
// and when anything looks unusual leave the text exactly as it is.
const fs = require('node:fs');
const path = require('node:path').win32;

const HIDDEN = '\u0001';

// The same text with everything inside quotes and comments hidden (quote marks stay), so that words and signs
// can be found safely. null when the quotes or brackets do not match.
function maskPowerShell(text) {
  const out = text.split(''), n = text.length;
  const hide = (a, b) => { for (let i = a; i < b; i++) out[i] = HIDDEN; };
  // Every reader gets the position of its first character and returns the position after its last one, or -1.
  function single(i) {
    for (let e = i + 1; ; e += 2) {
      e = text.indexOf("'", e);
      if (e < 0) return -1;
      if (text[e + 1] !== "'") return e + 1;
    }
  }
  function double(i) {
    for (i++; i < n;) {
      const c = text[i];
      if (c === '`') i += 2;
      else if (c === '"') { if (text[i + 1] !== '"') return i + 1; i += 2; }
      else if (c === '$' && text[i + 1] === '(') { i = code(i + 2, ')', false); if (i < 0) return -1; }
      else i++;
    }
    return -1;
  }
  function here(i) {
    const quote = text[i + 1], open = /^@["'][ \t]*\r?\n/.exec(text.slice(i, i + 80));
    if (!open) return -1;
    const end = text.indexOf('\n' + quote + '@', i + open[0].length - 1);
    return end < 0 ? -1 : end + 3;
  }
  function code(i, close, show) {
    while (i < n) {
      const c = text[i];
      let e = 0, inner = 1;
      if (c === '`') { if (show) hide(i, Math.min(n, i + 2)); i += 2; continue; }
      if (c === "'") e = single(i);
      else if (c === '"') e = double(i);
      else if (c === '@' && (text[i + 1] === '"' || text[i + 1] === "'") && /^@["'][ \t]*\r?\n/.test(text.slice(i, i + 80))) { e = here(i); inner = 0; }
      else if (c === '<' && text[i + 1] === '#') { e = text.indexOf('#>', i + 2); e = e < 0 ? -1 : e + 2; inner = 0; }
      else if (c === '#' && (i === 0 || /[\s;({|&]/.test(text[i - 1]))) { e = text.indexOf('\n', i); if (e < 0) e = n; inner = 0; }
      else if (c === '(' || c === '{') { i = code(i + 1, c === '(' ? ')' : '}', show); if (i < 0) return -1; continue; }
      else if (c === ')' || c === '}') return c === close ? i + 1 : -1;
      else { i++; continue; }
      if (e < 0) return -1;
      if (show) hide(i + inner, e - inner);
      i = e;
    }
    return close ? -1 : i;
  }
  return code(0, '', true) < 0 ? null : out.join('');
}
// cmd only knows double quotes, and ^ in front of a sign.
function maskCmd(text) {
  let out = '', inside = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') { inside = !inside; out += c; }
    else if (!inside && c === '^') { out += HIDDEN + (i + 1 < text.length ? HIDDEN : ''); i++; }
    else out += inside ? HIDDEN : c;
  }
  return inside ? null : out;
}

// A && B || C, which PowerShell 5.1 does not know. Each part runs only if the one before it allows it.
// Returns null when the chain sits somewhere it cannot be rewritten safely.
const next = part => (part.includes('#') ? '\n' : ';') + '$dory_ok=(Test-DoryOk $? 1);';
function chains(text, mask) {
  const closing = i => { let depth = 0; for (; i < mask.length; i++) { if ('({'.includes(mask[i])) depth++; else if (')}'.includes(mask[i]) && !--depth) return i; } return -1; };
  const has = (a, b) => /&&|\|\|/.test(mask.slice(a, b));
  function piece(a, b) {
    let out = '', from = a;
    for (let i = a; i < b; i++) {
      if (mask[i] !== '(' && mask[i] !== '{') continue;
      const e = closing(i);
      if (has(i, e)) {
        if (mask[i] === '(') return null;
        const inner = list(i + 1, e);
        if (inner === null) return null;
        out += text.slice(from, i + 1) + inner;
        from = e;
      }
      i = e;
    }
    return out + text.slice(from, b);
  }
  function list(a, b) {
    let out = '', start = a, parts = [], signs = [];
    const finish = i => {
      const last = piece(start, i);
      if (last === null) return false;
      if (!signs.length) { out += last; return true; }
      parts.push(last);
      if (parts.some(p => !p.trim())) return false;
      out += parts[0] + next(parts[0]);
      signs.forEach((sign, k) => { out += 'if(' + (sign === '&&' ? '' : '!') + '$dory_ok){' + parts[k + 1] + next(parts[k + 1]) + '}'; });
      // The outcome of the whole chain, as the next statement and the exit code see it.
      out += 'if(!$dory_ok){Get-Variable dory_none -ErrorAction Ignore}';
      parts = []; signs = [];
      return true;
    };
    for (let i = a; i < b; i++) {
      const two = mask.slice(i, i + 2), c = mask[i];
      if (c === '(' || c === '{') i = closing(i);
      else if (two === '&&' || two === '||') {
        const p = piece(start, i);
        if (p === null) return null;
        parts.push(p); signs.push(two); start = i + 2; i++;
      } else if (c === ';' || c === '\n') {
        // A line may end with && and go on below.
        if (c === '\n' && (signs.length && !mask.slice(start, i).trim() || /[|,]\s*$/.test(mask.slice(start, i)))) continue;
        if (!finish(i)) return null;
        out += c; start = i + 1;
      }
    }
    return finish(b) ? out : null;
  }
  return list(0, text.length);
}

// Small stand-ins for Linux programs (shell-habits.ps1). Each is added only when the command uses it and
// Windows has no such program.
const PROGRAMS = {};
for (const part of fs.readFileSync(__dirname + '/shell-habits.ps1', 'utf8').replace(/\r\n/g, '\n').split(/^#== /m).slice(1)) {
  const end = part.indexOf('\n');
  PROGRAMS[part.slice(0, end).trim()] = part.slice(end + 1).trim() + '\n';
}

const found = new Map();
// Is this a real program on PATH? The python3 in WindowsApps only opens the Microsoft Store.
function hasProgram(name, env, existsFn) {
  const list = Object.entries(env || {}).find(([k]) => k.toUpperCase() === 'PATH')?.[1] || '', key = name + '\n' + list;
  if (!found.has(key)) found.set(key, list.split(';').some(d => d.trim() && !/\\WindowsApps\\?$/i.test(d.trim()) && ['.exe', '.cmd', '.bat'].some(e => { try { return existsFn(path.join(d.trim().replace(/^"|"$/g, ''), name + e)); } catch { return false; } })));
  return found.get(key);
}

// Quotes inside code given to another program: python -c "print(\"hi\")" or python -c 'print("hi")'.
// PowerShell 5.1 ends the text at the first inner quote, or drops the inner quotes. A program needs \" to see one.
// The space at the end makes PowerShell 5.1 pass the text as one piece even when a space follows an inner quote.
const INLINE = /((?:^|[;|&({\n])[ \t]*(?:&[ \t]*)?(?:"[^"\n]*\\|'[^'\n]*\\|[^\s"';|&]*\\)?(?:python[0-9.]*|pythonw|py|node|git|ruby|perl|php|powershell|pwsh)(?:\.exe)?["']?[ \t](?:[^;|\n"']|"[^"\n]*"|'[^'\n]*')*?-(?:c|e|m|p|[Cc]ommand|-eval|-print)[ \t]+)(?:"((?:[^"\\`]|\\[\s\S]|`[\s\S])*)"|'((?:[^']|'')*)')(?=$|[\s;|&)}])/g;
const inlineCode = text => text.replace(INLINE, (all, before, double, single) => {
  if (double !== undefined) return /["]/.test(double) ? before + '"' + double.replace(/(?:\\|`|\\`)"/g, '\\`"') + ' "' : all;
  return single.includes('"') ? before + "'" + single.replace(/(\\*)"/g, (x, b) => b.length % 2 ? x : b + '\\"') + " '" : all;
});

// powershell -Command "..." typed into a shell. On the way to that second PowerShell the inner quotes get lost, and
// names like $x are filled in too early. When it is the whole command, the text inside can run directly.
const NESTED = /^\s*(?:&\s*)?(?:powershell|(pwsh))(?:\.exe)?(?:\s+-(?:nop(?:rofile)?|nol(?:ogo)?|noni(?:nteractive)?|sta|(?:ep|ex\w*)\s+\w+|w(?:in\w*)?\s+hidden))*(?:\s+-c(?:ommand)?)?\s+(?:"((?:[^"\\`]|\\[\s\S]|`[\s\S])+)"|'((?:[^']|'')+)')\s*;?\s*$/i;
function inside(command, shell, env, existsFn) {
  const m = NESTED.exec(command);
  if (!m || m[1] && hasProgram('pwsh', env, existsFn)) return null;
  let text = m[2] ?? m[3].replaceAll("''", "'"), odd = false;
  if (shell === 'cmd') {
    // cmd fills in %NAME% everywhere.
    const values = new Map(Object.entries(env || {}).map(([k, v]) => [k.toUpperCase(), v]));
    text = text.replace(/%([A-Za-z_]\w*)%/g, (x, k) => values.get(k.toUpperCase()) ?? x).replace(/\\"/g, '"');
  } else if (m[2] === undefined) text = text.replace(/\\"/g, '"');
  else {
    // Inside "..." the first PowerShell also fills in names that stand in single quotes.
    text = text.replace(/[\\`]"(?:(?![\\`]")[\s\S])*[\\`]"|'((?:[^']|'')*)'/g, (x, s) => {
      if (s === undefined || !/(?<!`)\$[\w{(]/.test(s)) return x;
      if (/["`]/.test(s)) odd = true;
      return '`"' + s.replaceAll("''", "'") + '`"';
    }).replace(/\\"|`([\s\S])/g, (x, c) => c === undefined ? '"' : /[0abefuv]/.test(c) ? (odd = true, x) : ({ n: '\n', r: '\r', t: '\t' })[c] ?? c);
  }
  return odd || !text.trim() || maskPowerShell(text) === null ? null : text;
}

const START = '(?<=(?:^|[;|&({=\\n])[ \\t]*)';           // where a command can begin
const FIRST = '(?<=(?:^|[;&({=\\n]|\\|\\|)[ \\t]*)';         // the same, but not after a pipe
// A file name or an option, as it looks in the mask. Not a (...) or a $name, which can hold anything.
const WORD = '(?:"' + HIDDEN + '*"|\'' + HIDDEN + '*\'|(?:\\$[\\w:]+[\\\\/])?[^\\s"\'`$;|&(){}<>,@]+)';
const at = (words, after = '(?![\\w.:\\\\/-])') => new RegExp(START + '(?:' + words + ')' + after, 'gi');

function powershell(command, { homeDir, moved, env, existsFn }) {
  let text = command.replace(/\r\n/g, '\n');
  const extra = [];
  if (/\\"|`"|'[^'\n]*"/.test(text)) text = inlineCode(text);
  let mask = maskPowerShell(text);
  if (mask === null) return { text: command, extra };
  // Find with the mask, change the text at the same place.
  const sub = (re, fn) => {
    const hits = [...mask.matchAll(re)];
    if (!hits.length) return;
    let out = '', from = 0;
    for (const m of hits) { const old = text.slice(m.index, m.index + m[0].length), now = fn(old, m); out += text.slice(from, m.index) + now; from = m.index + old.length; }
    const next = out + text.slice(from), nextMask = maskPowerShell(next);
    if (nextMask !== null) { text = next; mask = nextMask; }
  };
  const inText = (re, fn) => { const next = text.replace(re, fn), nextMask = maskPowerShell(next); if (next !== text && nextMask !== null) { text = next; mask = nextMask; } };

  sub(new RegExp(START + '((?:cd|chdir))[ \\t]+/d(?=[ \\t])', 'gi'), (old, m) => m[1]);
  sub(new RegExp(START + '(?:mkdir|md)[ \\t]+(?:-p|--parents)(?=[ \\t])', 'gi'), () => 'New-DoryFolder');
  sub(new RegExp(START + '(?:ls|dir)(?:[ \\t]+-[alhtrRSsF1]*[la][alhtrRSsF1]*)+(?![\\w-])', 'g'), old => 'Get-ChildItem -Force' + (/-\w*R/.test(old) ? ' -Recurse' : ''));
  sub(new RegExp(START + 'dir(?=(?:[ \\t]+[^\\s;|&/]+)*[ \\t]+/[a-z](?:[:\\s/]|$))', 'gi'), old => 'cmd /c ' + old);
  sub(new RegExp('(?<=(?:^|[;&({=\\n])[ \\t]*)where(?=[ \\t]+[\\w.*?-]+[ \\t]*(?:$|[;|&)}\\n]))', 'gi'), () => 'where.exe');
  sub(/(?<=>[ \t]*)\/dev\/null(?![\w/])/g, () => '$null');
  if (!hasProgram('python3', env, existsFn)) sub(at('python3'), () => 'python');
  // diff is Compare-Object here, which looks at the two names and not into the files. fc is Format-Custom.
  sub(new RegExp(FIRST + '(diff|cmp)((?:[ \\t]+' + WORD + ')+)(?=[ \\t]*(?:$|[;|&)}\\n>]|\\d>))', 'g'), (old, m) => {
    if (hasProgram(m[1], env, existsFn)) return m[1] + '.exe' + old.slice(m[1].length);
    // In quotes an option like -r reaches the function as a word.
    let out = '', from = m[1].length;
    for (const o of m[0].matchAll(/(?<=[ \t])-\S*/g)) { out += old.slice(from, o.index) + "'" + o[0] + "'"; from = o.index + o[0].length; }
    return 'Compare-DoryFile' + out + old.slice(from);
  });
  sub(new RegExp(FIRST + 'fc(?=[ \\t]+' + WORD + ')', 'gi'), () => 'fc.exe');
  for (const [name, code] of Object.entries(PROGRAMS)) {
    if (name === 'files') continue;
    if (name === 'find' ? new RegExp(START + 'find[ \\t][^;|\\n]*-(?:i?name|type|maxdepth)\\b', 'i').test(mask) : at(name).test(mask) && !hasProgram(name, env, existsFn)) extra.push(code);
  }
  // sc is Set-Content here. Asking about a Windows service is meant for sc.exe.
  sub(new RegExp(START + 'sc(?=[ \\t]+(?:query|queryex|qc|qdescription)\\b)', 'gi'), () => 'sc.exe');
  // PowerShell 5.1 starts UTF-8 files with three extra bytes, which Python and Node trip over.
  const writes = new RegExp(START + '(set-content|sc|add-content|ac|out-file)(?=[ \\t]+[^\\s=])', 'gi');
  if (mask.search(writes) >= 0) {
    sub(writes, old => ({ 'set-content': 'Set-DoryContent', sc: 'Set-DoryContent', 'add-content': 'Add-DoryContent', ac: 'Add-DoryContent' })[old.toLowerCase()] || 'Out-DoryFile');
    extra.push(PROGRAMS.files);
  }
  // What a program prints as errors is returned separately anyway. With 2>&1 PowerShell 5.1 would call a good run a failure.
  sub(/(?<=(?:^|[;&|{\n])[^;|\n>]*)[ \t]*2>&1(?=[ \t]*(?:$|[;}\n]|&&|\|\|))/g, () => '');
  // ~ and %NAME% reach a program as they are, so write them the PowerShell way.
  sub(/(?<=^|[\s(=,;])~(?=[\\/])/g, () => '$HOME');
  inText(/(?<=(?:^|[\s(=,;])")~(?=[\\/])/g, () => '$HOME');
  inText(/(?<=(?:^|[\s(=,;])')~(?=[\\/])/g, () => homeDir.replace(/'/g, "''"));
  const names = new Set(Object.keys(env || {}).map(k => k.toUpperCase()));
  sub(/%([A-Za-z_]\w*)%/g, (old, m) => names.has(m[1].toUpperCase()) ? '$env:' + m[1] : old);
  inText(/"[^"\n]*%[A-Za-z_]\w*%[^"\n]*"/g, old => old.replace(/%([A-Za-z_]\w*)%/g, (x, k) => names.has(k.toUpperCase()) ? '${env:' + k + '}' : x));
  inText(movedPattern(homeDir, moved), (old, start, name) => movedPath(old, name, moved));
  if (/&&|\|\|/.test(mask)) { const next = chains(text, mask); if (next !== null) text = next; }
  return { text, extra };
}

// C:\Users\Name\Desktop when Windows really keeps that folder somewhere else (OneDrive).
const literal = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function movedPattern(homeDir, moved) {
  const names = Object.keys(moved || {});
  if (!names.length) return /(?!)/g;
  return new RegExp('(\\$HOME|\\$\\{HOME\\}|\\$env:USERPROFILE|\\$\\{env:USERPROFILE\\}|%USERPROFILE%|' + literal(homeDir).replace(/\\\\/g, '[\\\\/]+') + ')[\\\\/]+(' + names.join('|') + ')(?![\\w.-])', 'gi');
}
function movedPath(old, name, moved) {
  const real = moved[Object.keys(moved).find(k => k.toLowerCase() === name.toLowerCase())];
  if (/\s/.test(real)) return old;
  // Keep the way it was written: / or, inside program code, \\\\.
  return !old.includes('\\') ? real.replaceAll('\\', '/') : old.includes('\\\\') ? real.replaceAll('\\', '\\\\') : real;
}

function cmd(command, { homeDir, moved, env, existsFn }) {
  let text = command, mask = maskCmd(text);
  if (mask === null) return { text };
  const sub = (re, fn) => {
    let out = '', from = 0;
    for (const m of mask.matchAll(re)) { const old = text.slice(m.index, m.index + m[0].length); out += text.slice(from, m.index) + fn(old, m); from = m.index + old.length; }
    text = out + text.slice(from); mask = maskCmd(text) ?? mask;
  };
  const begin = '(?<=(?:^|[&|(\\n])[ \\t@]*)';
  // cmd would create a folder called "-p".
  sub(new RegExp(begin + '(?:mkdir|md)[ \\t]+(?:-p|--parents)[ \\t]+([^&|)\\n]+)', 'gi'), (old, m) => {
    const list = text.slice(m.index + m[0].length - m[1].length, m.index + m[0].length).match(/"[^"]*"|[^\s"]+/g) || [];
    return '(' + list.map(d => d.replaceAll('/', '\\')).map(d => 'if not exist ' + d + ' mkdir ' + d).join(' & ') + ')' + (/\s$/.test(old) ? ' ' : '');
  });
  if (!hasProgram('python3', env, existsFn)) sub(new RegExp(begin + 'python3(?![\\w.-])', 'gi'), () => 'python');
  sub(/(?<=>[ \t]*)\/dev\/null(?![\w/])/g, () => 'nul');
  text = text.replace(/(^|[\s=,;("])~(?=[\\/])/g, '$1%USERPROFILE%').replace(movedPattern(homeDir, moved), (old, start, name) => movedPath(old, name, moved));
  return { text };
}
// Words that exist in PowerShell (or above) but not in cmd, and signs that only cmd understands.
const NOT_CMD = new RegExp('(?:^|[&|(\\n])[ \\t]*(?:cat|ls|cp|mv|pwd|head|tail|grep|touch|which|wc|sleep|diff|cmp|sha256sum|md5sum|Get-\\w+|Set-\\w+|New-\\w+|Test-\\w+|Select-\\w+|Write-\\w+)(?![\\w.-])', 'i');
const ONLY_CMD = /%\w|\^|[ \t]\/[a-z?](?:[\s:]|$)|(?:^|[&|(\n])[ \t]*@?(?:set|setlocal|call|goto|for|if|echo\.|type|copy|del|erase|move|ren|rd|rmdir)(?![\w-])|\bnul\b/i;
const onlyCmd = mask => ONLY_CMD.test(mask.replace(/\b(?:cd|chdir)[ \t]+\/d\b/gi, 'cd')) || mask.replace(/"[^"]*"/g, '').includes(HIDDEN);   // ^ hides the sign after it

// To cmd single quotes are ordinary letters: python -c 'print(1)' would print nothing, git commit -m 'two words' would fail.
const SINGLE = /((?:^|[&|(\n])[ \t]*(?:python[0-9.]*|py|node|git|ruby|perl|php|powershell|pwsh)(?:\.exe)?[ \t](?:[^\n'"&|]|"[^"\n]*")*?-(?:c|e|m|p|command|-eval|-print)[ \t]+)'(?:[^'\n]|'')*'/gi;

// -> {shell, text, extra: PowerShell functions the text needs, changed}
function prepare(command, { shell = 'powershell', homeDir, moved = {}, env = process.env, existsFn = fs.existsSync } = {}) {
  const o = { homeDir, moved, env, existsFn };
  try {
    const nested = inside(command, shell, env, existsFn);
    if (nested !== null) return { shell: 'powershell', ...powershell(nested, o), changed: true };
    if (shell === 'cmd') {
      const mask = maskCmd(command), plain = mask?.replace(SINGLE, '$1');
      if (mask !== null && (NOT_CMD.test(plain) || plain !== mask) && !onlyCmd(plain)) shell = 'powershell';
      else { const { text } = cmd(command, o); return { shell: 'cmd', text, extra: [], changed: text !== command }; }
    }
    const { text, extra } = powershell(command, o);
    return { shell: 'powershell', text, extra, changed: text !== command };
  } catch { return { shell, text: command, extra: [], changed: false }; }
}

// cd on its own: the folder it names, or null. A new command starts in the home folder again, so the caller remembers it.
function onlyChangesFolder(command) {
  const m = /^\s*(?:cd|chdir|sl|set-location|pushd)\s+(?:\/d\s+)?(?:-(?:Literal)?Path\s+)?(?:"([^"`$]+)"|'([^']+)'|([^\s"'`$;|&(){}<>,]+))\s*;?\s*$/i.exec(command);
  return m ? m[1] || m[2] || m[3] : null;
}

module.exports = { prepare, onlyChangesFolder, maskPowerShell, maskCmd };
