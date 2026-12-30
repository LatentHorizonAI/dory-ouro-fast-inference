'use strict';

// The app alone supplies a private, pre-created absolute directory and user
// approval for create_note. Model arguments never select a workspace or policy.
const fs = require('node:fs/promises');
const { constants: C } = require('node:fs');
const path = require('node:path');
const { TextDecoder } = require('node:util');

const NOTE_BYTES = 8192;
const MAX_ENTRIES = 512;
const MAX_NOTES = 64;
const MAX_MATCHES = 20;
const MAX_LINE = 180;
const nameSpec = {
  type: 'string', maxLength: 96,
  description: 'Simple filename ending in .txt or .md; letters, digits, spaces, hyphens and underscores. No paths.'
};
const definitions = [
  ['calculate', 'Evaluate decimal arithmetic. Use + - * / % ^, parentheses, pi, e, sqrt, abs, floor, ceil, round, sin, cos, tan, ln or log10. Angles in radians. Double precision.',
    { expression: { type: 'string', maxLength: 512 } }],
  ['get_time', 'Return the current date and time. Defaults to London.',
    { zone: { type: 'string', maxLength: 64, description: 'Time zone such as Europe/London, America/New_York, UTC or local.' } }, []],
  ['list_files', 'List available .txt and .md notes in the agent workspace.', {}],
  ['read_file', 'Read a UTF-8 text note in the agent workspace.', { name: nameSpec }],
  ['search_files', 'Find literal text in workspace notes, ignoring case. Returns matching lines.',
    { query: { type: 'string', minLength: 1, maxLength: 128 } }],
  ['create_note', 'Create one new plain text or Markdown note in the agent workspace. Never replaces a file.',
    { name: nameSpec, content: { type: 'string', minLength: 1, maxLength: NOTE_BYTES, description: 'Up to 8192 UTF-8 bytes.' } }]
];
const tools = definitions.map(([name, description, properties, required = Object.keys(properties)]) => ({
  type: 'function', function: {
    name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false }
  }
}));

function validate(name, input) {
  const def = definitions.find(d => d[0] === name);
  if (!def) throw new Error('Unknown tool.');
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(input))) {
    throw new Error('Tool arguments must be a JSON object.');
  }
  const [, , fields, required = Object.keys(fields)] = def;
  const args = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    const value = Object.getOwnPropertyDescriptor(input, key).value;
    if (!Object.hasOwn(fields, key) || typeof value !== 'string') throw new Error('Invalid tool argument.');
    const field = fields[key];
    if (value.length > field.maxLength || value.length < field.minLength ||
        (field.enum && !field.enum.includes(value))) throw new Error('Invalid argument: ' + key);
    args[key] = value;
  }
  for (const key of required) if (!Object.hasOwn(args, key)) throw new Error('Missing argument: ' + key);
  return args;
}

// A small expression grammar. There is no JavaScript evaluation or property lookup
// on names outside this allowlist. Bound both input size and recursion depth.
function calculate(source) {
  const funcs = {
    sqrt: Math.sqrt, abs: Math.abs, floor: Math.floor, ceil: Math.ceil,
    round: Math.round, sin: Math.sin, cos: Math.cos, tan: Math.tan,
    ln: Math.log, log10: Math.log10
  };
  const input = source.trim();
  const lexer = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[a-zA-Z][a-zA-Z0-9]*|\*\*|[()+*/%^\-]|\s+/y;
  let offset = 0, count = 0, token;
  function invalid() { throw new Error('Invalid arithmetic expression.'); }
  function advance() {
    while (offset < input.length) {
      lexer.lastIndex = offset;
      const m = lexer.exec(input);
      if (!m) invalid();
      offset = lexer.lastIndex;
      if (/^\s/.test(m[0])) continue;
      if (++count > 256) throw new Error('Expression is too complex.');
      token = m[0];
      return;
    }
    token = '';
  }
  function take(t) {
    if (token !== t) return false;
    advance();
    return true;
  }
  function finite(x) {
    if (!Number.isFinite(x)) throw new Error('Arithmetic result is outside the finite real numbers.');
    return x;
  }
  function expr(min, depth) {
    if (depth > 48) throw new Error('Expression is too deeply nested.');
    let x;
    const first = token;
    if (take('+')) x = expr(3, depth + 1);
    else if (take('-')) x = -expr(3, depth + 1);
    else if (take('(')) {
      x = expr(0, depth + 1);
      if (!take(')')) invalid();
    } else if (/^[0-9.]/.test(first)) {
      x = finite(Number(first));
      advance();
    } else if (take('pi')) x = Math.PI;
    else if (take('e')) x = Math.E;
    else if (Object.hasOwn(funcs, first)) {
      advance();
      if (!take('(')) invalid();
      x = finite(funcs[first](expr(0, depth + 1)));
      if (!take(')')) invalid();
    } else invalid();
    for (;;) {
      const op = token;
      const prec = op === '+' || op === '-' ? 1 :
        op === '*' || op === '/' || op === '%' ? 2 : op === '^' || op === '**' ? 4 : -1;
      if (prec < min) return x;
      advance();
      const y = expr(prec === 4 ? prec : prec + 1, depth + 1);
      if ((op === '/' || op === '%') && y === 0) throw new Error('Division by zero.');
      if (op === '+') x += y;
      else if (op === '-') x -= y;
      else if (op === '*') x *= y;
      else if (op === '/') x /= y;
      else if (op === '%') x %= y;
      else x **= y;
      finite(x);
    }
  }
  advance();
  const result = expr(0, 0);
  if (token) invalid();
  return { result: result === 0 ? 0 : result };
}

// Accepts zone names (Asia/Tokyo) and plain city names (Tokyo, New York).
function zoneName(zone) {
  const wanted = zone.trim().replace(/\s+/g, '_').toLowerCase();
  if (!wanted) return 'Europe/London';
  if (wanted === 'local') return undefined;
  try { return new Intl.DateTimeFormat('en-GB', { timeZone: wanted }).resolvedOptions().timeZone; } catch {}
  const city = Intl.supportedValuesOf('timeZone').find(z => z.toLowerCase().split('/').at(-1) === wanted.split('/').at(-1));
  if (!city) throw new Error('Unknown time zone: ' + zone + '. Use a name such as Europe/Paris, America/New_York or UTC.');
  return city;
}
function time(zone = 'Europe/London') {
  const now = new Date();
  zone = zoneName(zone);
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, timeZoneName: 'short',
    day: '2-digit', month: 'long', year: 'numeric', weekday: 'long',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  });
  return { zone: format.resolvedOptions().timeZone, time: format.format(now), iso: now.toISOString() };
}

function simpleName(name) {
  // No paths, aliases with '~', device names, streams, control chars or dotfiles.
  return name.length <= 96 && /^[a-z0-9][a-z0-9 _-]*\.(?:txt|md)$/i.test(name) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]) *\./i.test(name);
}

function sameObject(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}
function safeFile(s) {
  return s.isFile() && !s.isSymbolicLink() && s.nlink === 1n && s.size <= BigInt(NOTE_BYTES);
}
const info = file => fs.lstat(file, { bigint: true });

async function rootInfo(workspace) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace) || /[\0\r\n]/.test(workspace) ||
      /^[\\/]{2}/.test(workspace) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(workspace))) {
    throw new Error('A dedicated local workspace is required.');
  }
  const root = path.parse(workspace).root;
  const folder = path.resolve(workspace);
  if (folder === root) throw new Error('A dedicated local workspace is required.');
  let current = root, last;
  for (const part of folder.slice(root.length).split(path.sep)) {
    current = path.join(current, part);
    last = await info(current);
    if (!last.isDirectory() || last.isSymbolicLink()) throw new Error('Workspace cannot contain links.');
  }
  return { folder, last };
}

async function checkRoot(root) {
  if (!sameObject(root.last, (await rootInfo(root.folder)).last)) throw new Error('Workspace changed.');
}

async function inventory(root, signal) {
  await checkRoot(root);
  const files = [];
  let seen = 0;
  const dir = await fs.opendir(root.folder);
  for await (const entry of dir) {
    signal?.throwIfAborted();
    if (++seen > MAX_ENTRIES) return { files, truncated: true };
    if (!entry.isFile() || !simpleName(entry.name)) continue;
    const file = path.join(root.folder, entry.name);
    const s = await info(file);
    if (!safeFile(s)) continue;
    if (files.length >= MAX_NOTES) return { files, truncated: true };
    files.push({ name: entry.name, bytes: Number(s.size) });
  }
  files.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  return { files, truncated: false };
}

async function read(root, name, signal) {
  await checkRoot(root);
  signal?.throwIfAborted();
  const file = path.join(root.folder, name);
  const before = await info(file);
  if (!safeFile(before)) throw new Error('Only regular workspace notes of at most 8192 bytes can be read.');
  const handle = await fs.open(file, C.O_RDONLY | (C.O_NOFOLLOW || 0) | (C.O_NONBLOCK || 0));
  try {
    const start = await handle.stat({ bigint: true });
    if (!safeFile(start) || !sameObject(before, start)) throw new Error('Note changed.');
    const buffer = Buffer.alloc(NOTE_BYTES + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      signal?.throwIfAborted();
      const chunk = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
      if (!chunk.bytesRead) break;
      bytes += chunk.bytesRead;
    }
    const [end, current] = await Promise.all([handle.stat({ bigint: true }), info(file)]);
    if (bytes > NOTE_BYTES || [end, current].some(s => !safeFile(s) || !sameObject(s, start) ||
        s.size !== BigInt(bytes) || s.ctimeNs !== start.ctimeNs || s.mtimeNs !== start.mtimeNs)) {
      throw new Error('Note changed during read.');
    }
    await checkRoot(root);
    signal?.throwIfAborted();
    let content;
    try { content = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytes)); }
    catch { throw new Error('This note is not valid UTF-8.'); }
    if (content.includes('\0')) throw new Error('This note contains binary data.');
    return { name, content, bytes };
  } finally {
    await handle.close();
  }
}

async function search(root, query, signal) {
  const needle = query.trim().toLowerCase();
  if (!needle || /[\r\n\0]/.test(query)) throw new Error('Enter a nonempty, single-line search query.');
  const { files, truncated } = await inventory(root, signal);
  const matches = [];
  for (const { name } of files) {
    const { content } = await read(root, name, signal);
    const lines = content.split(/\r\n?|\n/);
    for (let i = 0; i < lines.length; ++i) {
      const position = lines[i].toLowerCase().indexOf(needle);
      if (position === -1) continue;
      if (matches.length >= MAX_MATCHES) return { matches, truncated: true };
      const start = Math.max(0, position - 25);
      const text = lines[i].slice(start, start + MAX_LINE);
      matches.push({ name, line: i + 1, text });
    }
  }
  return { matches, truncated };
}

async function create(root, name, content, signal) {
  const data = Buffer.from(content, 'utf8');
  if (!content.trim() || content.includes('\0') || data.length > NOTE_BYTES || data.toString('utf8') !== content) {
    throw new Error('Provide nonempty UTF-8 text of at most 8192 bytes.');
  }
  await checkRoot(root);
  signal?.throwIfAborted();
  const file = path.join(root.folder, name);
  // Exclusive creation is the commit point. Once started, finish this small write
  // even on cancellation. Never unlink a path on error or retry the operation.
  const handle = await fs.open(file, 'wx', 0o600);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!safeFile(opened) || opened.size !== 0n) throw new Error('Creation failed.');
    await checkRoot(root);
    await handle.writeFile(data);
    await handle.sync();
    const after = await info(file);
    if (!safeFile(after) || !sameObject(opened, after) || after.size !== BigInt(data.length)) {
      throw new Error('Note changed during creation.');
    }
    return { name, bytes: data.length, created: true };
  } finally {
    await handle.close();
  }
}

async function execute(name, args, { workspace, signal } = {}) {
  signal?.throwIfAborted();
  const input = validate(name, args);
  if (name === 'calculate') return calculate(input.expression);
  if (name === 'get_time') return time(input.zone);
  if ('name' in input && !simpleName(input.name)) throw new Error('Invalid note filename. Use a simple .txt or .md name.');
  try {
    const root = await rootInfo(workspace);
    switch (name) {
      case 'list_files': return await inventory(root, signal);
      case 'read_file': return await read(root, input.name, signal);
      case 'search_files': return await search(root, input.query, signal);
      case 'create_note': return await create(root, input.name, input.content, signal);
      default: throw new Error('Unknown tool.');
    }
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    if (e?.code === 'EEXIST') throw new Error('A note with this name already exists.');
    if (e?.code === 'ENOENT') throw new Error('Workspace or note not found.');
    if (e?.code) throw new Error('Workspace access failed. Check the note before retrying.');
    throw e;
  }
}

module.exports = { tools, execute };

