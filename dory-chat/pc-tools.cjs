'use strict';
// Files, commands and programs on this Windows PC for Dory (not limited to a sandbox folder).
// Combines with computer-tools.cjs through withHost(existing).
// Results are written for a small model: the outcome and the error come first, long output keeps its start
// and end, and every error says what to do next (Scott, 2026-12-27: tool use must not fail all the time).
const cp = require('node:child_process');
const crypto = require('node:crypto');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const pathMod = require('node:path');
const vm = require('node:vm');
const habits = require('./shell-habits.cjs');

const winPath = pathMod.win32;
const MAX_WRITE_BYTES = 262144;
const MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_RETURN_CHARS = 12000;
const SANDBOX_NOTE_TOOLS = new Set(['list_files', 'read_file', 'search_files', 'create_note']);
const DATA_DIR = pathMod.join(os.homedir(), '.dory-gui-ai-framework');
const BACKUP_DIR = pathMod.join(os.homedir(), 'Dory Workspace', 'Replaced files');

const filePath = { type: 'string', minLength: 1, maxLength: 512, description: 'Full path, or a short one such as ~/Desktop/name.pyw.' };

const definitions = [
  [
    'write_pc_file',
    'Save a text or code file anywhere on this PC. Creates missing folders and checks the syntax of Python, JSON, JavaScript and HTML. To change part of a file use edit_pc_file.',
    {
      path: filePath,
      content: { type: 'string', maxLength: 262144, description: 'The complete text or source code.' },
      overwrite: { type: 'boolean', description: 'true replaces an existing file. A backup is kept.' },
      append: { type: 'boolean', description: 'true adds the content to the end of the file.' }
    },
    ['path', 'content']
  ],
  [
    'edit_pc_file',
    'Change part of a text or code file: replaces old_text with new_text and leaves the rest alone.',
    {
      path: filePath,
      old_text: { type: 'string', minLength: 1, maxLength: 65536, description: 'The lines to replace, copied exactly from the file.' },
      new_text: { type: 'string', maxLength: 131072, description: 'The new lines. Leave empty to delete.' },
      replace_all: { type: 'boolean', description: 'true replaces every match.' }
    },
    ['path', 'old_text', 'new_text']
  ],
  [
    'read_pc_file',
    'Read a text or code file. A long file comes in parts; continue with start_line.',
    {
      path: filePath,
      start_line: { type: 'integer', minimum: 1, maximum: 10000000, description: 'First line, default 1.' },
      end_line: { type: 'integer', minimum: 1, maximum: 10000000, description: 'Last line.' }
    },
    ['path']
  ],
  [
    'list_pc_dir',
    'List the files and folders in one folder on this PC, not what is inside its subfolders.',
    {
      path: { type: 'string', maxLength: 512, description: 'Folder, default the home folder.' },
      pattern: { type: 'string', maxLength: 128, description: 'Only names containing this text, or a pattern such as *.py.' },
      sort: { type: 'string', enum: ['name', 'newest'], description: 'Order, default name.' },
      offset: { type: 'integer', minimum: 0, maximum: 1000000, description: 'Skip this many entries.' },
      limit: { type: 'integer', minimum: 1, maximum: 150, description: 'Entries to return, default 60.' }
    },
    []
  ],
  [
    'run_cli',
    'Run a PowerShell command on this PC and return its output. For Python, Node, git, installs, system information and searching in many files, e.g. Get-ChildItem -Recurse -File | Select-String word. It runs hidden and cannot answer prompts. To open a program with a window use launch_app. Never run wsl.',
    {
      command: { type: 'string', minLength: 1, maxLength: 65536, description: 'The command or script.' },
      shell: { type: 'string', enum: ['powershell', 'cmd'], description: 'Default powershell.' },
      cwd: { type: 'string', maxLength: 512, description: 'Working folder, default the home folder.' },
      timeout_ms: { type: 'integer', minimum: 1000, maximum: 600000, description: 'Time limit, default 30000.' }
    },
    ['command']
  ],
  [
    'launch_app',
    "Open something on the user's screen: a .pyw or .py program, .html page, .exe, folder, document, web address, or an installed app by its name, such as notepad or chrome. Reports the window title, or the error if the program stops at once.",
    {
      path: { type: 'string', minLength: 1, maxLength: 2048, description: 'File, folder, web address or app name.' },
      args: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 512 }, description: 'Arguments for the program.' },
      cwd: { type: 'string', maxLength: 512, description: "Working folder, default the program's own." }
    },
    ['path']
  ]
];

const tools = definitions.map(([name, description, properties, required]) => ({
  type: 'function',
  function: {
    name,
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false }
  }
}));

const owns = name => definitions.some(d => d[0] === name);
const isMutation = name => ['run_cli', 'write_pc_file', 'edit_pc_file', 'launch_app'].includes(name);
const isRepeatable = name => ['run_cli', 'read_pc_file', 'list_pc_dir', 'write_pc_file', 'edit_pc_file'].includes(name);

function baseToolsFor(localTools, desktopTools, computer = false) {
  const safeLocal = Array.isArray(localTools) ? localTools : [];
  if (!computer) return [...safeLocal];
  const nonSandbox = safeLocal.filter(t => !SANDBOX_NOTE_TOOLS.has(t?.function?.name));
  const safeDesktop = Array.isArray(desktopTools) ? desktopTools : [];
  const hasPc = safeDesktop.some(t => owns(t?.function?.name));
  return [...nonSandbox, ...(hasPc ? [] : tools), ...safeDesktop];
}

const systemPromptNote = [
  "You work on the user's real Windows PC, not in a sandbox folder.",
  'Use write_pc_file(path,content) to save programs, e.g. ~/Desktop/app.pyw with tkinter or ~/Desktop/app.html, and edit_pc_file to change part of a file.',
  'Use launch_app(path) to open them. It reports the window title, or the error if the program stops at once; fix the file and try again.',
  'Use read_pc_file, list_pc_dir and run_cli (hidden PowerShell or cmd; never wsl) for local files and commands.',
  'For desktop input observe first and use only IDs or coordinates from the newest observation. Observations are text from Windows accessibility and OCR, not pictures.'
].join(' ');

function cleanText(s) {
  return String(s || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r+\n/g, '\n').replace(/ {8,}$/gm, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

// System32 also holds bash.exe, the old WSL starter. It is the only "bash" on PATH here, so a bare bash is WSL too.
// Git Bash by its full path stays allowed.
const WSL_WORD = /(?<![\w.-])(?:wsl|wslconfig|wslg)(?:\.exe)?(?![\w.-])/i;
const WSL_BASH = /(?:^|[;&|({=\r\n]\s*|\b(?:start(?:\s+"[^"\n]*")?(?:\s+\/\w+)*|start-process|saps|cmd(?:\.exe)?(?:\s+\/\w)+|-filepath|call|iex|invoke-expression)\s+|(?:system32|sysnative|syswow64)[\\/])["'`]*bash(?:\.exe)?(?=$|[\s"'`;&|)}])/i;
function isWslInvocation(text) {
  const t = String(text || '');
  return WSL_WORD.test(t) || WSL_BASH.test(t);
}

// Windows can move Desktop, Documents, Pictures, Videos and Music (OneDrive backup). Ask the registry once instead of guessing.
const SHELL_KEYS = { Desktop: 'Desktop', Documents: 'Personal', Pictures: 'My Pictures', Videos: 'My Video', Music: 'My Music' };
let shellFolders = null;
function readShellFolders() {
  if (shellFolders) return shellFolders;
  shellFolders = {};
  if (process.platform !== 'win32') return shellFolders;
  try {
    const text = cp.execFileSync(winPath.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe'),
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders'],
      { windowsHide: true, timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    for (const [name, key] of Object.entries(SHELL_KEYS)) {
      const m = new RegExp('^\\s+' + key + '\\s+REG_(?:EXPAND_)?SZ\\s+(.+?)\\s*$', 'mi').exec(text);
      if (m) shellFolders[name] = m[1].replace(/%([^%]+)%/g, (all, k) => process.env[k] || all);
    }
  } catch {}
  return shellFolders;
}

function resolveRealDesktop(homeDir, platform, existsFn = fsSync.existsSync, env = process.env, folders = readShellFolders()) {
  const p = platform === 'win32' ? winPath : pathMod;
  const plain = p.join(homeDir, 'Desktop');
  if (platform !== 'win32') return plain;
  if (folders.Desktop) return folders.Desktop;
  if (existsFn(plain)) return plain;
  const oneDriveBases = [
    env?.OneDrive,
    env?.OneDriveConsumer,
    env?.OneDriveCommercial,
    p.join(homeDir, 'OneDrive')
  ].filter(Boolean);
  for (const base of oneDriveBases) {
    const candidate = p.join(base, 'Desktop');
    if (existsFn(candidate)) return candidate;
  }
  return plain;
}

// Folders that Windows keeps somewhere else while the plain one does not exist: {Desktop: 'C:\\Users\\Name\\OneDrive\\Desktop'}.
function movedFolders(homeDir, platform, existsFn, env, folders = readShellFolders()) {
  if (platform !== 'win32') return {};
  return Object.fromEntries(Object.entries({ ...folders, Desktop: resolveRealDesktop(homeDir, platform, existsFn, env, folders) })
    .filter(([name, real]) => { const plain = winPath.join(homeDir, name); return real && real.toLowerCase() !== plain.toLowerCase() && !existsFn(plain); }));
}

function resolvePcPath(rawPath, {
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  existsFn = fsSync.existsSync,
  folders = readShellFolders()
} = {}) {
  const p = platform === 'win32' ? winPath : pathMod;
  // Small models often wrap a path in quotes or backticks.
  const trimmed = String(rawPath || '').trim().replace(/^(["'`])(.*)\1$/s, '$2').trim();
  if (!trimmed) return homeDir;
  if (trimmed.includes('\0')) throw Error('Invalid path (NUL byte).');

  const desktopDir = resolveRealDesktop(homeDir, platform, existsFn, env, folders);
  const envMap = {
    USERPROFILE: homeDir,
    HOME: homeDir,
    DESKTOP: desktopDir,
    TEMP: env?.TEMP || env?.TMP || os.tmpdir(),
    TMP: env?.TMP || env?.TEMP || os.tmpdir(),
    LOCALAPPDATA: env?.LOCALAPPDATA || p.join(homeDir, 'AppData', 'Local'),
    APPDATA: env?.APPDATA || p.join(homeDir, 'AppData', 'Roaming')
  };

  let expanded = trimmed.replace(/^~(?=$|[\\/])/, homeDir);
  expanded = expanded.replace(/^\$HOME(?=$|[\\/])/i, homeDir);
  // An unknown name must fail. Left as it is, it would become a real folder called "%NAME%".
  const value = name => {
    const upper = name.toUpperCase();
    if (Object.hasOwn(envMap, upper)) return envMap[upper];
    const key = Object.keys(env || {}).find(k => k.toUpperCase() === upper);
    if (!key || !env[key]) throw Error('Unknown variable in path: ' + name + '. Use a full path or ~\\.');
    return env[key];
  };
  expanded = expanded.replace(/%([A-Za-z_][A-Za-z0-9_()]*)%/g, (m, k) => value(k));
  expanded = expanded.replace(/^\$(?:env:([A-Za-z_][A-Za-z0-9_]*)|\{env:([^}]+)\})(?=$|[\\/])/i, (m, a, b) => value(a || b));

  if (platform === 'win32') {
    expanded = expanded.replaceAll('/', '\\');
    if (expanded.startsWith('\\') || /^[a-z]:(?!\\)/i.test(expanded) ||
        /[\x00-\x1f<>"|?*:]/.test(expanded.replace(/^[A-Za-z]:/, ''))) {
      throw Error('Use a full Windows path such as ' + homeDir + '\\file.txt or ~\\file.txt, without wildcards.');
    }
    const parts = expanded.split('\\');
    if (parts.some(part => /^(?:con|nul|aux|prn|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part) ||
        (!['', '.', '..'].includes(part) && !/^[A-Za-z]:$/.test(part) && /[ .]$/.test(part)))) {
      throw Error('Invalid Windows file name.');
    }
  }
  let resolved = p.resolve(homeDir, expanded);
  if (platform === 'win32') {
    // C:\Users\<user>\Desktop\x -> the Desktop that Windows really shows. Same for the other moved folders.
    // Something that already exists in the plain folder stays reachable there.
    for (const [name, real] of Object.entries({ ...folders, Desktop: desktopDir })) {
      const plain = winPath.join(homeDir, name), low = resolved.toLowerCase(), lowPlain = plain.toLowerCase();
      if (!real || real.toLowerCase() === lowPlain) continue;
      if (low === lowPlain) { resolved = real; break; }
      if (!low.startsWith(lowPlain + '\\')) continue;
      const rest = resolved.slice(plain.length + 1);
      if (!existsFn(winPath.join(plain, rest.split('\\')[0]))) resolved = winPath.join(real, rest);
      break;
    }
    const user = /^[A-Za-z]:\\Users\\[^\\]+/i.exec(resolved);
    if (user && !resolved.toLowerCase().startsWith(homeDir.toLowerCase()) && !existsFn(user[0])) {
      throw Error('There is no folder ' + user[0] + ' on this PC. The user folder is ' + homeDir + ' (write ~\\).');
    }
  }
  return resolved;
}

function parseBoundedInt(v, min, max, key) {
  if (typeof v === 'string' && /^\d{1,7}$/.test(v.trim())) v = Number(v.trim());
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw Error(`Invalid integer argument: ${key} (must be ${min}..${max}).`);
  }
  return v;
}

function validate(name, input) {
  const spec = definitions.find(d => d[0] === name);
  if (!spec) throw Error('Unknown PC tool: ' + name);
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(input))) {
    throw Error('Invalid PC tool arguments.');
  }
  const [, , props, required] = spec;
  const args = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    const v = Object.getOwnPropertyDescriptor(input, key).value;
    if (!Object.hasOwn(props, key)) throw Error('Unknown argument: ' + String(key));
    if (v === undefined || v === null) continue;
    const schema = props[key];
    if (schema.type === 'integer') {
      args[key] = parseBoundedInt(v, schema.minimum ?? 0, schema.maximum ?? 1000000, key);
    } else if (schema.type === 'boolean') {
      if (typeof v === 'string' && ['true', 'false'].includes(v.trim().toLowerCase())) {
        args[key] = v.trim().toLowerCase() === 'true';
      } else if (typeof v === 'boolean') {
        args[key] = v;
      } else {
        throw Error('Argument must be a boolean: ' + key);
      }
    } else if (schema.type === 'array') {
      if (!Array.isArray(v) || (schema.maxItems && v.length > schema.maxItems)) {
        throw Error('Invalid array argument: ' + key);
      }
      args[key] = v.map((item, idx) => {
        if (typeof item !== 'string' || item.includes('\0') || (schema.items?.maxLength && item.length > schema.items.maxLength)) {
          throw Error(`Invalid array item ${key}[${idx}]`);
        }
        return item;
      });
    } else {
      if (typeof v !== 'string') throw Error('Argument must be a string: ' + key);
      if (schema.minLength && v.length < schema.minLength) throw Error('Argument too short: ' + key);
      if (schema.maxLength && v.length > schema.maxLength) throw Error('Argument too long: ' + key);
      if (schema.enum && !schema.enum.includes(v)) throw Error('Invalid value for ' + key);
      if (key !== 'content' && v.includes('\0')) throw Error('Invalid NUL byte in ' + key);
      args[key] = v;
    }
  }
  for (const k of required) {
    if (!Object.hasOwn(args, k)) throw Error('Missing required argument: ' + k);
  }
  return args;
}

// taskkill finds the programs through the shell that started them, so the shell must still be alive when it looks.
// Never call child.kill() before taskkill has finished: that leaves python, node or ping running.
function killTreeWin(root, child) {
  if (!child || child.exitCode != null || child.signalCode != null) return; // ended: Windows may have given its number to another program
  const last = () => { try { child.kill(); } catch {} };
  if (!Number.isInteger(child.pid) || child.pid <= 0) return last();
  try {
    const killer = cp.spawn(winPath.join(root, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true, shell: false, stdio: 'ignore'
    });
    killer.once('error', last);
    killer.once('close', last);
  } catch { last(); }
}

// When this process ends (the supervisor restarts it on every file change) Windows stops the shell but not the
// programs the shell started. Stop them here, while the shell is still alive.
const running = new Set();
process.on('exit', () => {
  const taskkill = winPath.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  for (const child of running) {
    try { cp.spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 }); } catch {}
  }
});

const QUIET_FAIL = 47110815;                                // exit code only this file uses, see runCli

// PowerShell adds bookkeeping to every error. Keep the message, the line and the marked code.
function plainError(text, changed) {
  text = text.replace(/\b(Set|Add)-DoryContent\b/g, '$1-Content').replace(/\bOut-DoryFile\b/g, 'Out-File').replace(/\bCompare-DoryFile\b/g, 'diff');
  text = text.replace(/ \n(?=[^\s+])/g, ' ');              // long messages arrive wrapped
  // A program that printed to its error stream. Only what it printed matters.
  text = text.replace(/(^|\n)[^\n:]+ : ([^\n]*(?:\n(?!At line:)[^\n]*){0,40})\nAt line:\d+ char:\d+\n(?:\+[^\n]*\n)+\s+\+ CategoryInfo[^\n]*\n(?:[^\n]*\n)?\s+\+ FullyQualifiedErrorId : NativeCommandError[^\n]*(?:\n[ \t]*(?=\n|$))?/g, '$1$2');
  const out = [];
  let skip = false;
  for (const line of text.split('\n')) {
    if (/^\s+\+ (?:CategoryInfo|FullyQualifiedErrorId)\s*:/.test(line)) { skip = true; continue; }
    if (skip && /^\s*(?:\+|At line:|At \S+:\d+)/.test(line)) skip = false;
    else if (skip && /^\s{2,}\S/.test(line)) continue;    // the rest of a wrapped bookkeeping line
    skip = false;
    // The marked code would show the command as it was adjusted for Windows, not as Dory wrote it.
    if (changed && /^(?:\+ |At line:1 char:)/.test(line)) continue;
    if (line.trim()) out.push(line);
  }
  return out.join('\n').replace(/[^\n]*\bNonInteractive mode\. Read and Prompt functionality is not available\./g,
    'The command asked a question, and nobody can answer it here. Pass the value it wants, or add -Recurse, -Force or -Confirm:$false.')
    .replace(/^Exception calling "Create" with "1" argument\(s\): "/, 'The script has a syntax error. ')
    .replace(/"?\nAt line:1 char:\d+\n\+ [^\n]*scriptblock\]::Create[^\n]*\n\+[ ~]*/g, '').trim();
}

// Keep the start and the end of a stream. Errors and totals are usually last.
function capture(head, tail) {
  const first = [];
  let last = [], firstSize = 0, lastSize = 0, total = 0;
  return {
    push(chunk) {
      total += chunk.length;
      if (firstSize < head) {
        const take = chunk.subarray(0, head - firstSize);
        first.push(take); firstSize += take.length;
        chunk = chunk.subarray(take.length);
      }
      if (!chunk.length) return;
      last.push(chunk); lastSize += chunk.length;
      while (lastSize - last[0].length >= tail) lastSize -= last.shift().length;
    },
    read() {
      let end = Buffer.concat(last);
      if (end.length > tail) end = end.subarray(end.length - tail);
      const lost = total - firstSize - end.length, start = Buffer.concat(first);
      if (!lost) return { text: cleanText(Buffer.concat([start, end]).toString('utf8')).trimEnd(), lost };
      const a = start.toString('utf8').replace(/ï¿½+$/, ''), b = end.toString('utf8').replace(/^ï¿½+/, '');
      return { text: cleanText(a + '\nâ€¦[' + lost.toLocaleString('en-GB') + ' bytes left out]â€¦\n' + b).trimEnd(), lost };
    }
  };
}

// Several lines for cmd run as a script file, so every line counts on its own, as if typed one after the other.
// In a file % must be doubled unless it names a variable. %%i means the script was written for a file already.
const CMD_NAMES = new Set(['CD', 'DATE', 'TIME', 'RANDOM', 'ERRORLEVEL', 'CMDEXTVERSION', 'CMDCMDLINE']);
function batchText(text, env) {
  if (/%%~?[a-z]*[A-Za-z]/.test(text) && /\bfor\b/i.test(text)) return text;
  const names = new Set([...Object.keys(env || {}).map(k => k.toUpperCase()), ...CMD_NAMES, ...[...text.matchAll(/\bset\s+(?:\/[ap]\s+)?"?([A-Za-z_][\w.-]*)\s*[-+*\/]?=/gi)].map(m => m[1].toUpperCase())]);
  return text.replace(/%%|%([A-Za-z_][\w()#$.-]*)(:[^%\n]*)?%|%/g, (all, name) => all === '%%' || (name && names.has(name.toUpperCase())) ? all : all.replaceAll('%', '%%'));
}
// These never end by themselves. A longer time limit does not help.
const SERVES = /\bhttp\.server\b|\b(?:flask|django-admin|manage\.py)\b.*\b(?:run|runserver)\b|\b(?:uvicorn|gunicorn|live-server|http-server|nodemon)\b|\b(?:npm|yarn|pnpm)\s+(?:run\s+)?(?:start|dev|serve)\b|\bstreamlit\s+run\b/i;
const IS_SERVING = /\b(?:serving (?:http|at|on)|running on (?:http|local)|listening (?:on|at)|local:\s+http)|https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d+/i;

async function runCli(args, {
  signal,
  homeDir = os.homedir(),
  platform = process.platform,
  sysRoot = process.env.SystemRoot || 'C:\\Windows',
  env = process.env,
  existsFn = fsSync.existsSync,
  statFn = fs.stat,
  spawner = cp.spawn,
  graceMs = 1500,
  place = null          // {cwd}: where a cd on its own has moved to during this reply
} = {}) {
  signal?.throwIfAborted();
  const command = args.command.trim();
  if (!command) throw Error('The command is empty.');
  if (isWslInvocation(command)) {
    return {
      ok: false,
      exitCode: 1,
      blocked: 'wsl',
      stdout: '',
      stderr: 'WSL is not installed on this Windows PC and invoking wsl opens a popup window. Use native PowerShell/cmd locally, or SG MCP remote_exec for Linux.'
    };
  }
  const timeoutMs = args.timeout_ms ?? 30000;
  let cwd = place?.cwd || homeDir;
  const folder = async raw => {
    const full = resolvePcPath(raw, { homeDir, platform, env, existsFn });
    let st;
    try { st = await statFn(full); } catch { throw Error('Working directory not found: ' + full + '. Leave cwd out, or create the folder first.'); }
    if (!st.isDirectory()) throw Error('Working directory is not a folder: ' + full);
    return full;
  };
  if (args.cwd && args.cwd.trim()) cwd = await folder(args.cwd);
  if (platform !== 'win32') throw Error('run_cli requires Windows.');
  // Every command is a new shell, so a cd on its own would be lost. Remember it for the next commands.
  const goTo = place && habits.onlyChangesFolder(command);
  if (goTo) {
    const target = /^(?:~|[$%]|[A-Za-z]:|[\\/])/.test(goTo) ? goTo : winPath.join(cwd, goTo);
    place.cwd = await folder(target);
    return { ok: true, exitCode: 0, cwd: place.cwd, note: 'The next commands start in this folder.' };
  }
  const ready = habits.prepare(command, { shell: args.shell || 'powershell', homeDir, moved: movedFolders(homeDir, platform, existsFn, env), env, existsFn });
  const shellName = ready.shell;

  let exe, argv, script = null, shellEnv = {}, batch = null;
  if (shellName === 'cmd') {
    // cmd /c runs only the first line, so longer scripts go through a file that is deleted afterwards.
    let line = ready.text.trim();
    if (/[\r\n]/.test(line) || line.length > 7800 || /\bfor\b.*%%/i.test(line)) {
      batch = pathMod.join(os.tmpdir(), 'dory-' + crypto.randomBytes(6).toString('hex') + '.cmd');
      await fs.writeFile(batch, '@echo off\r\nchcp 65001>nul\r\n' + batchText(line, env).replace(/\r?\n/g, '\r\n') + '\r\n');
      line = '"' + batch + '"';
    }
    exe = winPath.join(sysRoot, 'System32', 'cmd.exe');
    // The first cmd switches the hidden console to UTF-8, so the second one prints every letter correctly.
    // The command travels in a variable, so its quotes and & signs reach the second cmd exactly as written.
    argv = ['/d', '/v:on', '/s', '/c', '"chcp 65001>nul & cmd /d /v:off /s /c "!DORY_COMMAND!""'];
    shellEnv = { DORY_COMMAND: line };
  } else {
    exe = winPath.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    // The script goes in through standard input: no length limit, no quoting trouble, right line numbers in errors.
    // -Command (not -EncodedCommand) keeps errors as plain text instead of XML.
    // Three parts: the command as Windows understands it, as Dory wrote it, and the helpers it needs.
    script = [ready.text, command, ready.extra.join('')].join('\0');
    argv = ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', [
      "$ErrorActionPreference='Continue'", "$ProgressPreference='SilentlyContinue'",
      // Wide enough that paths in messages and tables are not cut or wrapped.
      'try{$Host.UI.RawUI.BufferSize=[Management.Automation.Host.Size]::new(200,3000)}catch{}',
      '$OutputEncoding=[Text.UTF8Encoding]::new($false)', '[Console]::OutputEncoding=$OutputEncoding',
      // Text files read or written by the command are UTF-8. PowerShell 5.1 would use UTF-16 for > and an old code page otherwise.
      "foreach($c in 'Out-File','Set-Content','Add-Content','Export-Csv','Get-Content','Select-String'){$PSDefaultParameterValues[$c+':Encoding']='utf8'}",
      // Without this Windows asks a question before it shows a web page.
      "$PSDefaultParameterValues['Invoke-WebRequest:UseBasicParsing']=$true",
      '$dory=[IO.StreamReader]::new([Console]::OpenStandardInput(),$OutputEncoding).ReadToEnd().Split([char]0)',
      'if($dory[2]){. ([scriptblock]::Create($dory[2]))}',
      // $? is false when a program printed to its error stream inside 2>&1, even if it ended well.
      'function Test-DoryOk($q,$chain){$none=$global:dory_empty;$global:dory_empty=$false;if($none -and $chain){return $false};$q -or ($LASTEXITCODE -eq 0 -and $Error.Count -and "$($Error[0].FullyQualifiedErrorId)" -like \'NativeCommandError*\')}',
      // End with the exit code of the last program, as a normal prompt would report it. QUIET_FAIL: a cmdlet failed.
      "$dory_end=[char]10+'if(!(Test-DoryOk $?)){exit $(if($LASTEXITCODE){$LASTEXITCODE}else{" + QUIET_FAIL + "})}'",
      // If the adjusted command cannot be read, use the original, so the error is about what Dory wrote.
      '$dory_run=$null;try{$dory_run=[scriptblock]::Create($dory[0]+$dory_end)}catch{}',
      'if(!$dory_run){$dory_run=[scriptblock]::Create($dory[1]+$dory_end)}',
      'if($dory_run){& $dory_run}else{exit 1}'
    ].join(';')];
  }

  const started = Date.now();
  return new Promise((resolve, reject) => {
    let settled = false, timedOut = false, exited = null, grace = null;
    const out = capture(8192, 16384), err = capture(3072, 5120);

    const child = spawner(exe, argv, {
      cwd,
      windowsHide: true,
      shell: false,
      windowsVerbatimArguments: shellName === 'cmd',
      stdio: [script === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      env: { ...env, NO_COLOR: '1', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', ...shellEnv }
    });
    if (child.pid) running.add(child);
    child.once('exit', () => running.delete(child));
    if (script !== null) { child.stdin.on('error', () => {}); child.stdin.end(script); }

    const settle = (failure, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(grace);
      signal?.removeEventListener('abort', onAbort);
      if (batch) fs.rm(batch, { force: true, maxRetries: 5, retryDelay: 400 }).catch(() => {});
      if (failure) reject(failure); else resolve(value);
    };
    const report = background => {
      if (settled) return;
      const stdout = out.read(), stderr = err.read();
      // A cmdlet that failed without a word was told to keep quiet (-ErrorAction SilentlyContinue). That is no failure.
      const code = exited === QUIET_FAIL ? stderr.text.trim() ? 1 : 0 : exited;
      const serves = timedOut && (SERVES.test(command) || IS_SERVING.test(stdout.text + '\n' + stderr.text));
      const problem = shellName === 'powershell' ? plainError(stderr.text, ready.changed) : stderr.text;
      settle(null, {
        ok: code === 0 && !timedOut,
        exitCode: code,
        ...(timedOut ? { timedOut, error: 'Still running after ' + Math.round(timeoutMs / 1000) + ' seconds, so it was stopped. ' + (serves ?
          'It is a server, which never ends by itself. Start it in the background, for example: Start-Process python -ArgumentList "-m http.server 8000" -WorkingDirectory "C:\\folder" -WindowStyle Hidden. Then open its address with launch_app.' :
          'For a longer job set timeout_ms (up to 600000). To open a program with a window use launch_app.') } : {}),
        stderr: problem,
        stdout: stdout.text,
        ...(background ? { background: true, note: 'The command finished, but a program it started is still running.' } : {}),
        ...(stdout.lost || stderr.lost ? { truncated: true } : {}),
        ...(shellName === 'cmd' ? { shell: 'cmd' } : {}),
        cwd,
        durationMs: Date.now() - started
      });
      if (background) {
        // Keep emptying the pipe so that program is not blocked, without keeping this app alive for it.
        for (const pipe of [child.stdout, child.stderr]) { pipe.removeAllListeners?.('data'); pipe.on?.('error', () => {}); pipe.resume?.(); pipe.unref?.(); }
      }
    };
    const onAbort = () => {
      if (settled) return;
      killTreeWin(sysRoot, child);
      settle(signal.reason || Object.assign(new Error('CLI command cancelled.'), { name: 'AbortError' }));
    };
    const timer = setTimeout(() => {
      if (settled || exited !== null) return;
      timedOut = true;
      killTreeWin(sysRoot, child);
      // Answer even when the process will not go or something else holds its output open.
      grace = setTimeout(() => report(false), 4000);
    }, timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.once('error', e => settle(Error('Failed to start local shell: ' + String(e.message || e))));
    child.once('exit', code => {
      exited = code;
      if (!settled && !timedOut) grace = setTimeout(() => report(true), graceMs);
    });
    child.once('close', code => { exited = exited ?? code; report(false); });
  });
}

// ---- Text files ---------------------------------------------------------------------------------------------
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
// Which files Dory wrote or changed, and in which reply: path -> {hash, reply, theirs}. The caller keeps the map.
// theirs: the user's file, which Dory only changed. It stays the user's, and its first version has been kept.
const ownKey = p => p.toLowerCase();
function whose(ownFiles, reply, fullPath, bytes) {
  const entry = ownFiles?.get(ownKey(fullPath)), known = !!entry && entry.hash === sha(bytes);
  return { own: known && !entry.theirs, thisReply: known && entry.reply === reply };
}
// As an editor counts them: a line break at the very end does not start another line.
const lineCount = text => text === '' ? 0 : text.split(/\r\n|\r|\n/).length - (/[\r\n]$/.test(text) ? 1 : 0);

// Files on this PC can be UTF-8, UTF-16 (older PowerShell) or the old Windows code page.
const ansi = new TextDecoder('windows-1252');
let ansiBytes = null;
// part: only the start of the file was read, so its last letter may be cut in half.
function decodeText(buf, name, part = false) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return { text: buf.subarray(2).toString('utf16le'), encoding: 'utf-16' };
  if (buf[0] === 0xfe && buf[1] === 0xff) return { text: Buffer.from(buf.subarray(2, buf.length - buf.length % 2)).swap16().toString('utf16le'), encoding: 'utf-16be' };
  if (buf.includes(0)) throw Error('This is not a text file (it contains binary data): ' + name);
  const bom = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  try { return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bom ? buf.subarray(3) : buf, { stream: part }), encoding: bom ? 'utf-8-bom' : 'utf-8' }; }
  catch { return { text: ansi.decode(buf), encoding: 'windows-1252' }; }
}
function encodeText(text, encoding) {
  if (encoding === 'utf-16') return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  if (encoding === 'utf-16be') return Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]);
  if (encoding === 'utf-8-bom') return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]);
  if (encoding === 'windows-1252') {
    ansiBytes ||= new Map(Array.from({ length: 256 }, (_, i) => [ansi.decode(Uint8Array.of(i)), i]));
    const out = [...text].map(c => ansiBytes.get(c));
    if (!out.includes(undefined)) return Buffer.from(out);     // otherwise save as UTF-8 so no letter is lost
  }
  return Buffer.from(text, 'utf8');
}
// Windows PowerShell reads a script without a mark as the old code page, where a dash or a tick ends a text.
// cmd can lose labels in a script with bare line feeds.
function forDisk(text, ext, encoding = 'utf-8') {
  if (['.bat', '.cmd'].includes(ext)) text = text.replace(/\r?\n/g, '\r\n');
  if (['.ps1', '.psm1', '.psd1'].includes(ext) && encoding === 'utf-8' && /[^\x00-\x7f]/.test(text)) encoding = 'utf-8-bom';
  return encodeText(text, encoding);
}
// The line end a text uses most.
const lineEnd = text => { const all = text.split('\n').length - 1, windows = text.split('\r\n').length - 1; return windows && windows * 2 >= all ? '\r\n' : '\n'; };
// Small models often wrap a whole file in a markdown code block. The fence is not part of the program.
// In a file written in parts it opens in the first part and closes in the last.
function withoutFence(content, ext, part = '') {
  if (['.md', '.markdown', '.txt'].includes(ext)) return content;
  const m = /^\s*```[\w+#.-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```\s*$/.exec(content);
  if (m && !/^```/m.test(m[1])) return m[1] + '\n';
  if (!part || (content.match(/^[ \t]*```/gm) || []).length !== 1) return content;
  return part === 'first' ? content.replace(/^\s*```[\w+#.-]*[ \t]*\r?\n/, '') : content.replace(/\n[ \t]*```\s*$/, '\n');
}
// Does this text write the file again from the start, or does it go on where the file ends?
function startsOver(old, text) {
  const lines = s => s.split('\n').map(x => x.trim()).filter(x => x.length > 3);
  const first = lines(text).slice(0, 12), there = new Set(lines(old).slice(0, 60));
  return first.length > 0 && first.filter(x => there.has(x)).length * 2 >= first.length;
}
// Before Dory changes a file it did not write itself, keep the old version where the user can find it.
async function keepBackup(fullPath, dir) {
  await fs.mkdir(dir, { recursive: true });
  const now = new Date(), stamp = new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 23).replace(/:/g, '.').replace('T', ' ');
  const target = pathMod.join(dir, stamp + ' ' + winPath.basename(fullPath).slice(-150));
  await fs.copyFile(fullPath, target, fsSync.constants.COPYFILE_EXCL);
  return target;
}
// How alike two file names are: 0 not at all, 3 the same apart from the ending.
function likeness(a, b) {
  if (a === b) return 3;
  if (Math.min(a.length, b.length) >= 3 && (a.includes(b) || b.includes(a))) return 2;
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 2) return 0;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length] <= 2 ? 1 : 0;
}
// What is near a wrong path, so the next call can be right.
async function nearby(fullPath, p) {
  const dir = p.dirname(fullPath), stem = s => s.toLowerCase().replace(/(?<=.)\.[^.]*$/, ''), wanted = stem(p.basename(fullPath));
  const names = await fs.readdir(dir).catch(() => null);
  if (!names) return ' The folder ' + dir + ' does not exist either.';
  if (!names.length) return ' The folder ' + dir + ' is empty.';
  const close = names.map(n => [likeness(stem(n), wanted), n]).filter(x => x[0]).sort((a, b) => b[0] - a[0]).map(x => x[1]);
  const shown = (close.length ? close : names).slice(0, 12), more = close.length ? 0 : names.length - shown.length;
  return ' ' + (close.length ? 'Similar names' : 'The folder ' + dir + ' contains') + ': ' + shown.join(', ') + (more ? ' and ' + more + ' more' : '') + '.';
}

// ---- Syntax check after saving. Nothing is executed: Python parses the file, JavaScript is only compiled. ----
function checkScript(code, line = 1) {
  try { new vm.Script(code, { filename: 'dory-check.js', lineOffset: line - 1 }); return null; }
  catch (e) {
    if (!(e instanceof SyntaxError) && e?.name !== 'SyntaxError') return null;
    const at = /dory-check\.js:(\d+)/.exec(String(e.stack || ''));
    return { line: at ? Number(at[1]) : line, message: 'JavaScript error: ' + e.message };
  }
}
// Node often leaves out where the mistake is. The longest start that is only incomplete ends right there.
function jsonErrorAt(text) {
  const onlyIncomplete = end => {
    try { JSON.parse(text.slice(0, end)); return true; }
    catch (e) { return /end of JSON|Unterminated string/i.test(e.message) || Number(/position (\d+)/.exec(e.message)?.[1]) === end; }
  };
  let low = 0, high = text.length;
  while (low < high) { const mid = (low + high + 1) >> 1; if (onlyIncomplete(mid)) low = mid; else high = mid - 1; }
  return low;
}
// Some programs allow comments and a last comma in their .json files.
const COMMENTS_OK = /(?:^|[\\/])(?:settings|keybindings|launch|tasks|extensions|[jt]sconfig[\w.-]*|devcontainer|\.eslintrc)\.json$/i;
const parses = s => { try { JSON.parse(s); return true; } catch { return false; } };
const plainJson = s => s.replace(/"(?:[^"\\\n]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\/|,(?=(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*[}\]])/g, m => m[0] === '"' ? m : '');
// before: the text before an edit. pythonFile: where Python can read this version, normally the file itself.
async function checkSource(fullPath, text, { before, pythonFile = fullPath, ...opts } = {}) {
  const ext = winPath.extname(fullPath).toLowerCase();
  if (ext === '.py' || ext === '.pyw') {
    const r = await checkPythonAst(pythonFile, opts);
    return r.ok ? null : r.starts ? { line: r.line, message: r.error, starts: true } : { line: r.line, message: r.error.replace(/ on line \d+/, '') };
  }
  if (ext === '.json') {
    try { JSON.parse(text); return null; }
    catch (e) {
      if (parses(plainJson(text)) && (COMMENTS_OK.test(fullPath) || (before !== undefined && !parses(before) && parses(plainJson(before))))) return null;
      const line = text.slice(0, jsonErrorAt(text)).split('\n').length;
      return { line, message: 'JSON error: ' + e.message.replace(/, (?:\.\.\.)?"[\s\S]*" is not valid JSON$/, '').replace(/ in JSON at position.*$/, '') };
    }
  }
  if (ext === '.js' || ext === '.cjs') return /^\s*(?:import\s[\w*{"']|export\s)/m.test(text) ? null : checkScript(text.replace(/^#!.*/, ''));
  if (ext === '.html' || ext === '.htm') {
    const open = /<script\b([^>]*)>/gi;
    for (let m; (m = open.exec(text));) {
      const start = m.index + m[0].length, end = text.slice(start).search(/<\/script\s*>/i);
      const line = text.slice(0, start).split('\n').length;
      if (end < 0) return { line, message: 'The <script> that starts on line ' + line + ' is never closed.' };
      open.lastIndex = start + end;
      const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(m[1])?.[1].toLowerCase();
      if (/\bsrc\s*=/i.test(m[1]) || (type && !['text/javascript', 'application/javascript'].includes(type))) continue;
      const bad = checkScript(text.slice(start, start + end), line);
      if (bad) return bad;
    }
  }
  return null;
}
function around(text, line, before = 2, after = 2) {
  const lines = text.split(/\r\n|\r|\n/), from = Math.max(1, line - before), to = Math.min(lines.length, line + after);
  return lines.slice(from - 1, to).map((s, i) => (from + i) + ': ' + s.slice(0, 200)).join('\n');
}
// The saved result plus what is wrong with the file, if anything.
async function withCheck(result, fullPath, text, { more = false, before, theirs = false, ...opts }) {
  const bad = await checkSource(fullPath, text, { before, ...opts }).catch(() => null);
  if (!bad) return result;
  if (bad.starts) {
    // One finding can have lines of code below it that Dory can take over.
    const each = s => s.split(/\n(?=line \d+: )/), title = s => s.split('\n')[0].replace(/^line \d+: | (?:Write these lines there instead|Save the picture in the same way here)\b.*$/g, '');
    let found = each(bad.message);
    // What was wrong in the user's file before the change is not the change's fault.
    if (theirs && before !== undefined && result.backup) {
      const was = await checkSource(fullPath, before, { pythonFile: result.backup, ...opts }).catch(() => null);
      const old = new Set(was?.starts ? each(was.message).map(title) : []);
      found = found.filter(s => !old.has(title(s)));
      if (!found.length) return result;
    }
    const list = found.join('\n');
    if (more) return { ...result, note: 'Not complete yet:\n' + list + '\nThat is fine if more parts follow with append:true. Otherwise fix it with edit_pc_file.' };
    if (theirs) return { ...result, note: 'Something in this program may not work:\n' + list + '\nFix it only if your change caused it or the user wants that.' };
    return { ...result, ok: false, saved: true, error: 'Saved. Python can read the program, but something in it cannot work:\n' + list + '\nFix it with edit_pc_file before you open the program.',
      lines_near_error: around(text, Math.max(1, Number(/^line (\d+)/.exec(found[0])?.[1]) || bad.line), 1, 1) };
  }
  const total = lineCount(text.trimEnd()), line = Math.min(total, Math.max(1, bad.line || 1));
  const what = bad.message.slice(0, 400).replace(/[\s.]+$/, '');
  // The user's file may have had this mistake all along. That is not the edit's fault, and maybe not a mistake at all.
  if (theirs && before !== undefined && result.backup) {
    const was = await checkSource(fullPath, before, { pythonFile: result.backup, ...opts }).catch(() => null);
    if (was?.message === bad.message) return { ...result, note: 'The file already had this mistake before the change (now on line ' + line + '): ' + what + '. Only fix it if the user wants that.' };
  }
  // Something still open, or a mistake at the very end, usually means that the rest of the file is missing.
  const cut = line >= total - 1 || /never closed|unexpected EOF|unterminated|unexpected end|end of JSON|expected an indented block/i.test(what);
  if (more && cut) return { ...result, note: 'The file is not complete yet (line ' + line + ': ' + what + '). That is fine if more parts follow with append:true.' };
  return {
    ...result, ok: false, saved: true,
    error: 'Saved, but the file has a mistake on line ' + line + '. ' + what + '. ' +
      (cut ? 'If the file is unfinished, add the rest with append:true. Otherwise fix it with edit_pc_file.' : 'Fix it with edit_pc_file.'),
    lines_near_error: around(text, line)
  };
}

async function writePcFile(args, {
  signal,
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  existsFn = fsSync.existsSync,
  backupDir = BACKUP_DIR,
  ownFiles = null,
  reply = '',
  unfinished = false,     // the first part of a file whose writing was cut off
  ...rest
} = {}) {
  signal?.throwIfAborted();
  const fullPath = resolvePcPath(args.path, { homeDir, platform, env, existsFn });
  const p = platform === 'win32' ? winPath : pathMod;
  const ext = p.extname(fullPath).toLowerCase(), size = Buffer.byteLength(args.content);
  if (args.content.includes('\0') || Buffer.from(args.content, 'utf8').toString('utf8') !== args.content) throw Error('Use valid UTF-8 text (no NUL bytes or lone surrogates).');
  if (size > MAX_WRITE_BYTES) throw Error('The content is larger than ' + MAX_WRITE_BYTES + ' bytes. Write it in parts with append:true.');
  if (/[\\/]\s*$/.test(args.path)) throw Error('This path is a folder. Add a file name, for example ' + p.join(fullPath, 'app.pyw') + '.');
  await fs.mkdir(p.dirname(fullPath), { recursive: true });
  signal?.throwIfAborted();

  let mode = 'create', backup = null, theirs = false, append = args.append === true, old = Buffer.alloc(0);
  if (append || unfinished) {
    const there = await fs.stat(fullPath).catch(() => null);
    if (there?.isDirectory()) throw Error('This path is a folder. Add a file name.');
    if (there?.size > 64 * 1024 * 1024) throw Error('This file is too large to change here. Use run_cli with Add-Content.');
    if (there) old = await fs.readFile(fullPath);
  }
  // A cut-off call may not have said yet where its text belongs. Never lose the parts that are already saved.
  if (unfinished && args.append === undefined && old.length) append = whose(ownFiles, reply, fullPath, old).own && !startsOver(old.toString('utf8'), args.content);
  const content = withoutFence(args.content, ext, append ? 'later' : unfinished ? 'first' : '');
  const buf = forDisk(content, ext);
  let expected = buf;
  if (append) {
    mode = 'append';
    const { own, thisReply } = whose(ownFiles, reply, fullPath, old), { text: was, encoding } = old.length ? decodeText(old, fullPath) : { text: '', encoding: 'utf-8' };
    theirs = old.length > 0 && !own;
    // Dory's calls drop the last line break, so put one between the parts. Encoding and line ends stay as they are.
    const gap = was && !was.endsWith('\n') && !/^\r?\n/.test(content) ? '\n' : '';
    expected = forDisk(was + (gap + content).replace(/\r?\n/g, was ? lineEnd(was) : '\n'), ext, encoding);
    if (theirs && !thisReply) backup = await keepBackup(fullPath, backupDir);
    if (expected.subarray(0, old.length).equals(old)) await fs.appendFile(fullPath, expected.subarray(old.length));
    else await fs.writeFile(fullPath, expected);
  } else {
    try { await fs.writeFile(fullPath, buf, { flag: 'wx' }); }
    catch (e) {
      if (e.code === 'EISDIR') throw Error('This path is a folder. Add a file name.');
      if (e.code !== 'EEXIST') throw e;
      const there = await fs.stat(fullPath);
      if (there.isDirectory()) throw Error('This path is a folder. Add a file name.');
      if (there.size > 256 * 1024 * 1024) throw Error('File already exists and is too large to replace safely: ' + fullPath + '. Choose a new name.');
      const current = await fs.readFile(fullPath), { own, thisReply } = whose(ownFiles, reply, fullPath, current);
      // Dory may improve its own file without asking. Anything else needs overwrite:true.
      if (args.overwrite !== true && !own) {
        throw Error('File already exists and was not changed: ' + fullPath + ' (' + current.length + ' bytes). Use edit_pc_file to change part of it, or choose a new name. Use overwrite:true only if the user wants it replaced.');
      }
      if (!buf.length && current.length) throw Error('The content is empty, so the file was not changed.');
      mode = 'write';
      if ((!thisReply || unfinished) && current.length && !current.equals(buf)) backup = await keepBackup(fullPath, backupDir);
      await fs.writeFile(fullPath, buf);
    }
  }

  const verified = await fs.readFile(fullPath);
  if (!expected.equals(verified)) throw Error('Readback verification differed from the written bytes.');
  const sha256 = sha(verified);
  ownFiles?.set(ownKey(fullPath), { hash: sha256, reply, theirs });
  const { text } = decodeText(verified, fullPath);
  const result = { ok: true, path: fullPath, mode, lines: lineCount(text), bytes: verified.length, writtenBytes: append ? verified.length - old.length : verified.length, totalBytes: verified.length, ...(backup ? { backup } : {}), sha256 };
  if (unfinished) return result;
  return withCheck(result, fullPath, text, { more: mode === 'append', signal, env, existsFn, homeDir, ...rest });
}

// Find old_text in the file. Exact first; then ignoring spaces at line ends; then ignoring indentation,
// because small models often lose the leading spaces of the first line.
const LETTER = /[\w\u00c0-\u024f\u0370-\u052f]/;
function findText(text, old) {
  let exact = [];
  for (let i = text.indexOf(old); i >= 0 && exact.length < 2000; i = text.indexOf(old, i + old.length)) exact.push(i);
  // "speed = 5" must not match inside "max_speed = 50".
  if (old.length < 80 && !old.trim().includes('\n')) {
    exact = exact.filter(i => !(LETTER.test(old[0]) && LETTER.test(text[i - 1] || ' ')) && !(LETTER.test(old.at(-1)) && LETTER.test(text[i + old.length] || ' ')));
  }
  if (exact.length) return { exact };
  if (!old.trim()) return {};
  const lines = text.split('\n'), want = old.replace(/^\n+|\n+$/g, '').split('\n');
  const starts = [];
  let offset = 0;
  for (const l of lines) { starts.push(offset); offset += l.length + 1; }
  for (const loose of [s => s.trimEnd(), s => s.trim()]) {
    const wanted = want.map(loose), hits = [];
    for (let i = 0; i + want.length <= lines.length; i++) if (wanted.every((w, k) => loose(lines[i + k]) === w)) hits.push(i);
    if (hits.length) return { lines, want, starts, hits };
  }
  return {};
}
const indent = s => /^[ \t]*/.exec(s)[0];

async function editPcFile(args, {
  signal,
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  existsFn = fsSync.existsSync,
  backupDir = BACKUP_DIR,
  ownFiles = null,
  reply = '',
  ...rest
} = {}) {
  signal?.throwIfAborted();
  const fullPath = resolvePcPath(args.path, { homeDir, platform, env, existsFn }), p = platform === 'win32' ? winPath : pathMod;
  let st;
  try { st = await fs.stat(fullPath); } catch { throw Error('File not found: ' + fullPath + '.' + await nearby(fullPath, p)); }
  if (!st.isFile()) throw Error('Path is not a regular file: ' + fullPath);
  if (st.size > MAX_READ_BYTES) throw Error('This file is too large to edit here. Use run_cli.');
  const bytes = await fs.readFile(fullPath), { text: original, encoding } = decodeText(bytes, fullPath);
  const unix = s => s.replace(/\r\n/g, '\n');
  const text = unix(original), old = unix(args.old_text), next = unix(args.new_text);
  if (old === next) throw Error('old_text and new_text are the same, so there is nothing to change.');

  const found = findText(text, old);
  let parts, count = 1;                // parts: [from, to, new text]
  const where = list => list.slice(0, 8).join(', ') + (list.length > 8 ? 'â€¦' : '');
  if (found.exact) {
    count = found.exact.length;
    if (count > 1 && args.replace_all !== true) {
      throw Error('old_text appears ' + count + ' times (lines ' + where(found.exact.map(i => text.slice(0, i).split('\n').length)) + '). Include more lines around the one you mean, or set replace_all:true.');
    }
    parts = found.exact.map(i => [i, i + old.length, next]);
  } else if (found.hits) {
    const { lines, want, starts, hits } = found;
    if (hits.length > 1) throw Error('old_text appears ' + hits.length + ' times (lines ' + where(hits.map(i => i + 1)) + '). Include more lines around the one you mean.');
    const i = hits[0], real = lines.slice(i, i + want.length);
    // Carry the indentation over: the same shift for all lines, or for the first line only.
    const lost = real.map((s, k) => s.trim() && indent(s).startsWith(indent(want[k])) ? indent(s).slice(indent(want[k]).length) : s.trim() ? null : '');
    const used = real.map((s, k) => s.trim() ? lost[k] : undefined).filter(x => x !== undefined);
    if (used.includes(null) || !(used.every(x => x === used[0]) || used.slice(1).every(x => x === ''))) {
      throw Error('The indentation of old_text does not match the file. These are the exact lines:\n' + real.join('\n') + '\nCopy them into old_text and use the same indentation in new_text.');
    }
    const all = used.every(x => x === used[0]);
    const body = next.replace(/^\n+|\n+$/g, '').split('\n').map((s, k) => s.trim() && (all || k === 0) ? used[0] + s : s).join('\n');
    parts = [[starts[i], starts[i] + real.join('\n').length + (next.trim() ? 0 : 1), next.trim() ? body : '']];
  } else {
    // Show the closest place, so Dory can copy the real lines.
    const lines = text.split('\n'), key = old.split('\n').map(s => s.trim()).filter(Boolean).sort((a, b) => b.length - a.length)[0] || '';
    const words = new Set(key.toLowerCase().match(/\w+/g) || []);
    let best = -1, score = 0;
    lines.forEach((s, i) => { const n = (s.toLowerCase().match(/\w+/g) || []).filter(w => words.has(w)).length / Math.max(1, words.size); if (n > score) { score = n; best = i; } });
    throw Error('old_text was not found in ' + p.basename(fullPath) + '.' + (score >= 0.4 ? ' The closest part of the file is:\n' + around(text, best + 1, 3, 5) + '\nCopy the exact lines, without the line numbers.' : ' Read the file with read_pc_file and copy the exact lines.'));
  }

  signal?.throwIfAborted();
  const { own, thisReply } = whose(ownFiles, reply, fullPath, bytes);
  const backup = thisReply ? null : await keepBackup(fullPath, backupDir);
  // Every line keeps the line end it has; new lines get the one the file uses most.
  const returns = [], eol = lineEnd(original);
  for (let i = original.indexOf('\r\n'); i >= 0; i = original.indexOf('\r\n', i + 2)) returns.push(i - returns.length);
  const place = i => { let low = 0, high = returns.length; while (low < high) { const mid = (low + high) >> 1; if (returns[mid] < i) low = mid + 1; else high = mid; } return i + low; };
  const join = (source, spot, fresh) => { let out = '', from = 0; for (const [a, b, s] of parts) { out += source.slice(spot(from), spot(a)) + fresh(s); from = b; } return out + source.slice(spot(from)); };
  const changed = join(text, i => i, s => s), at = parts[0][0];
  const output = forDisk(join(original, place, s => s.replace(/\n/g, eol)), p.extname(fullPath).toLowerCase(), encoding);
  await fs.writeFile(fullPath, output);
  if (!output.equals(await fs.readFile(fullPath))) throw Error('Readback verification differed from the written bytes.');
  ownFiles?.set(ownKey(fullPath), { hash: sha(output), reply, theirs: !own });
  const line = changed.slice(0, at).split('\n').length;
  return withCheck({
    ok: true, path: fullPath, changed: count > 1 ? count + ' places' : 'line ' + line + (lineCount(next) > 1 ? ' to ' + (line + lineCount(next) - 1) : ''),
    lines: lineCount(changed), bytes: output.length, ...(backup ? { backup } : {})
  }, fullPath, changed, { before: text, theirs: !own, signal, env, existsFn, homeDir, ...rest });
}

async function readPcFile(args, {
  signal,
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  existsFn = fsSync.existsSync,
  maxChars = MAX_RETURN_CHARS
} = {}) {
  signal?.throwIfAborted();
  const fullPath = resolvePcPath(args.path, { homeDir, platform, env, existsFn });
  let st;
  try { st = await fs.stat(fullPath); } catch { throw Error('File not found: ' + fullPath + '.' + await nearby(fullPath, platform === 'win32' ? winPath : pathMod)); }
  if (st.isDirectory()) throw Error('This is a folder: ' + fullPath + '. Use list_pc_dir.');
  if (!st.isFile()) throw Error('Path is not a regular file: ' + fullPath);
  const startLine = args.start_line ?? 1;
  if (args.end_line !== undefined && args.end_line < startLine) {
    throw Error('Invalid line range: end_line (' + args.end_line + ') must be >= start_line (' + startLine + ').');
  }
  const handle = await fs.open(fullPath, 'r');
  let bytes;
  try {
    const buf = Buffer.alloc(Math.min(st.size, MAX_READ_BYTES));
    let offset = 0;
    while (offset < buf.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    bytes = buf.subarray(0, offset);
  } finally { await handle.close(); }
  const partOfFile = st.size > MAX_READ_BYTES;
  const { text } = decodeText(bytes, fullPath, partOfFile), lines = text.split(/\r\n|\r|\n/);
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  if (text === '') return { path: fullPath, bytes: st.size, totalLines: 0, content: '', note: 'The file is empty.' };
  if (startLine > lines.length) {
    return { path: fullPath, bytes: st.size, totalLines: lines.length, startLine, endLine: startLine, content: '', truncated: partOfFile, note: 'The file ends at line ' + lines.length + '.' };
  }
  // Return whole lines, and say exactly where to go on.
  const wantEnd = Math.min(lines.length, args.end_line ?? lines.length), out = [];
  let size = 0, end = startLine - 1, clipped = false;
  while (end < wantEnd) {
    const line = lines[end];
    const cost = JSON.stringify(line).length;
    if (out.length && size + cost > maxChars) break;
    if (!out.length && cost > maxChars) { out.push(line.slice(0, Math.floor(maxChars * line.length / cost))); clipped = true; end++; break; }
    out.push(line); size += cost; end++;
  }
  const more = end < lines.length || partOfFile;
  return {
    path: fullPath, bytes: st.size, totalLines: lines.length, startLine, endLine: end,
    content: out.join('\n'), truncated: more || clipped,
    ...(end < wantEnd ? { next: 'Lines ' + (end + 1) + ' to ' + lines.length + ' are not shown. Call again with start_line ' + (end + 1) + '.' } : {}),
    ...(clipped ? { note: 'Line ' + startLine + ' is ' + lines[startLine - 1].length + ' characters long, so only its start is shown.' } : {})
  };
}

async function listPcDir(args, {
  signal,
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  existsFn = fsSync.existsSync
} = {}) {
  signal?.throwIfAborted();
  const p = platform === 'win32' ? winPath : pathMod;
  const fullPath = resolvePcPath(args.path || homeDir, { homeDir, platform, env, existsFn });
  let st;
  try { st = await fs.stat(fullPath); } catch { throw Error('There is no folder ' + fullPath + ' yet. write_pc_file creates it when it saves a file there.' + await nearby(fullPath, p)); }
  if (!st.isDirectory()) throw Error('Path is not a directory: ' + fullPath + '. Use read_pc_file for a file.');
  const limit = args.limit ?? 60, offset = args.offset ?? 0, newest = args.sort === 'newest';
  // "." and "**/*" are meant as "everything", and "**/*.py" as "every .py file".
  const asked = (args.pattern || '').trim().toLowerCase(), deep = /[\\/]/.test(asked), last = asked.split(/[\\/]/).pop();
  const filter = /^(?:\.|\.?\*+|\*\.\*)?$/.test(last) ? '' : last;
  const glob = /[*?]/.test(filter) ? new RegExp('^' + filter.replace(/[.+^$()[\]{}|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$') : null;
  const fits = d => !filter || (glob ? glob.test(d.name.toLowerCase()) : d.name.toLowerCase().includes(filter));
  const everything = await fs.readdir(fullPath, { withFileTypes: true }), matched = everything.filter(fits);
  const folders = filter || deep ? everything.filter(d => d.isDirectory()).map(d => d.name).sort((a, b) => a.localeCompare(b)) : [];
  const kind = d => d.isDirectory() ? 'dir' : d.isFile() ? 'file' : 'other';
  let sorted;
  if (newest) {
    const times = new Map();
    for (const d of matched.slice(0, 20000)) {
      signal?.throwIfAborted();
      try { times.set(d.name, (await fs.stat(p.join(fullPath, d.name))).mtimeMs); } catch { times.set(d.name, 0); }
    }
    sorted = matched.sort((a, b) => (times.get(b.name) || 0) - (times.get(a.name) || 0));
  } else sorted = matched.sort((a, b) => (kind(a) === 'dir') === (kind(b) === 'dir') ? a.name.localeCompare(b.name) : kind(a) === 'dir' ? -1 : 1);
  const items = [];
  for (const d of sorted.slice(offset, offset + limit)) {
    signal?.throwIfAborted();
    const item = { name: d.name, type: kind(d) };
    if (d.isFile() || newest) try {
      const s = await fs.stat(p.join(fullPath, d.name));
      if (d.isFile()) item.bytes = s.size;
      if (newest) item.modified = new Date(s.mtimeMs - new Date(s.mtimeMs).getTimezoneOffset() * 60000).toISOString().slice(0, 16).replace('T', ' ');
    } catch {}
    items.push(item);
  }
  const end = offset + items.length;
  return {
    path: fullPath,
    totalMatched: matched.length,
    returned: items.length,
    truncated: end < matched.length,
    ...(end < matched.length ? { next: 'There are ' + (matched.length - end) + ' more. Call again with offset ' + end + '.' } : {}),
    ...(!everything.length ? { note: 'This folder is empty.' } : folders.length ? { note: (matched.length ? '' : 'Nothing here matches ' + args.pattern + '. ') + 'Subfolders were not searched: ' + folders.slice(0, 12).join(', ') + (folders.length > 12 ? ' and ' + (folders.length - 12) + ' more' : '') + '.' } : !matched.length ? { note: 'Nothing here matches ' + args.pattern + '.' } : {}),
    items
  };
}

async function findPythonExe(sysRoot, gui = true, existsFn = fsSync.existsSync, env = process.env) {
  const exeName = gui ? 'pythonw.exe' : 'python.exe';
  const pyLauncher = gui ? 'pyw.exe' : 'py.exe';
  const localApp = env?.LOCALAPPDATA || '';
  const progFiles = env?.ProgramFiles || 'C:\\Program Files';
  // Dynamic newest Python3x scan first (matches MSI & future Python versions)
  const scanBases = [
    ...(localApp ? [winPath.join(localApp, 'Programs', 'Python')] : []),
    progFiles
  ];
  for (const base of scanBases) {
    const dirs = await fs.readdir(base, { withFileTypes: true }).catch(() => []);
    const pyDirs = dirs
      .filter(e => e.isDirectory() && /^Python3[0-9]{1,2}$/i.test(e.name))
      .sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }));
    for (const entry of pyDirs) {
      const candidate = winPath.join(base, entry.name, exeName);
      if (existsFn(candidate)) return candidate;
    }
  }
  const fallbacks = [
    winPath.join(progFiles, 'Python312', exeName),
    winPath.join(progFiles, 'Python313', exeName),
    winPath.join(progFiles, 'Python311', exeName),
    winPath.join(sysRoot, pyLauncher),
    exeName
  ];
  for (const c of fallbacks) {
    if (!c.includes('\\') || existsFn(c)) return c;
  }
  return exeName;
}

function findEdgeExe(existsFn = fsSync.existsSync) {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ];
  for (const c of candidates) {
    if (existsFn(c)) return c;
  }
  return null;
}

// python-check.py only reads the program. It also finds what shows no sooner than a click: a button whose function
// takes the wrong number of values, a name that nothing sets, a forgotten "nonlocal".
const PYTHON_CHECK = pathMod.join(__dirname, 'python-check.py');
async function checkPythonAst(scriptPath, { signal, sysRoot = process.env.SystemRoot || 'C:\\Windows', env = process.env, existsFn = fsSync.existsSync, execFileFn = cp.execFile, homeDir = os.homedir(), folders } = {}) {
  const pyExe = await findPythonExe(sysRoot, false, existsFn, env);
  // A program that saves to ~/Desktop fails where OneDrive keeps the desktop.
  const desktop = movedFolders(homeDir, process.platform, existsFn, env, folders).Desktop;
  return new Promise(resolve => {
    const child = execFileFn(pyExe, ['-I', '-B', '-X', 'utf8', PYTHON_CHECK, scriptPath, ...(desktop ? [desktop] : [])], {
      windowsHide: true,
      timeout: 20000,          // about a second, but this PC can be very busy
      maxBuffer: 65536
    }, (err, _stdout, stderr) => {
      if (!err) return resolve({ ok: true });
      const detail = cleanText(stderr || '').trim();
      // 4: the program starts, but something in it cannot work.
      if (err.code === 4 && /^line \d+: /.test(detail)) return resolve({ ok: false, starts: true, error: detail.slice(0, 4000), line: Number(/\d+/.exec(detail)[0]) });
      // 3: Python cannot read the file. Anything else is about the check itself: no Python, too slow, stopped.
      if (err.code !== 3) return resolve({ ok: true, skipped: true });
      const line = Number(/", line (\d+)/.exec(detail)?.[1]) || 1, last = detail.split('\n').at(-1).slice(0, 600).replace(/^(\w+): /, '$1 on line ' + line + ': ');
      resolve({ ok: false, error: /SyntaxError/.test(last) ? last : 'SyntaxError (' + last + ')', line });
    });
    if (signal && child) {
      const abort = () => { try { child.kill(); } catch {} };
      signal.addEventListener('abort', abort, { once: true });
      child.once?.('close', () => signal.removeEventListener('abort', abort));
    }
  });
}

// A program that shows a window has a main window handle. Asks Windows once or twice, then gives up.
async function findWindow(pid, { sysRoot, signal, execFileFn = cp.execFile, tries = 2 }) {
  const exe = winPath.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);' +
    'for($i=0;$i -lt ' + tries + ';$i++){$p=Get-Process -Id ' + Number(pid) + ' -ErrorAction SilentlyContinue;if(!$p){"gone";break};' +
    'if($p.MainWindowHandle -ne 0){"window|"+$p.MainWindowTitle;break};if($i -lt ' + (tries - 1) + '){Start-Sleep -Milliseconds 1200}}';
  return new Promise(resolve => {
    execFileFn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], { windowsHide: true, timeout: 9000, maxBuffer: 16384, signal }, (err, stdout) => {
      const text = String(stdout || '').trim();
      resolve(/^window\|/.test(text) ? { title: text.slice(7).slice(0, 160) } : text === 'gone' ? { gone: true } : null);
    });
  });
}

// Every app in the Start menu as {name, id}. Windows opens all of them, Store apps too, through shell:AppsFolder.
async function startApps({ sysRoot, signal, execFileFn = cp.execFile }) {
  const exe = winPath.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);Get-StartApps|ForEach-Object{$_.Name+[char]9+$_.AppID}';
  return new Promise(resolve => {
    execFileFn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], { windowsHide: true, timeout: 15000, maxBuffer: 1048576, signal }, (err, stdout) => {
      resolve(String(stdout || '').split(/\r?\n/).map(s => s.split('\t')).filter(x => x.length === 2 && x[1]).map(([name, id]) => ({ name, id })));
    });
  });
}
// The app the user means: the same name, else the only or shortest one that contains every word. {app} or {similar}.
function pickApp(apps, wanted) {
  const plain = s => s.toLowerCase().replace(/\.(?:exe|lnk)$/, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const want = plain(wanted), list = apps.map(a => ({ ...a, plain: plain(a.name) })).filter(a => !/\b(?:uninstall|help|readme|website|documentation|manual)\b/.test(a.plain) || plain(wanted) === a.plain);
  const same = list.find(a => a.plain === want);
  if (same || !want) return { app: same, similar: [] };
  const words = want.split(' '), has = list.filter(a => words.every(w => (' ' + a.plain + ' ').includes(' ' + w + ' '))).sort((a, b) => a.plain.length - b.plain.length);
  if (has.length) return { app: has[0], similar: [] };
  return { similar: list.filter(a => a.plain.split(' ').some(x => likeness(x, want))).map(a => a.name).slice(0, 8) };
}
// A Python program that asks for typed input and shows no window of its own needs a console window.
const WINDOW_KITS = /^[ \t]*(?:import|from)[ \t]+(?:tkinter|customtkinter|ttkbootstrap|turtle|pygame|PyQt[456]|PySide[26]|wx|kivy|arcade|pyglet|ursina|dearpygui|PySimpleGUI|FreeSimpleGUI|flet|webview|nicegui|easygui|guizero|pystray)\b/m;
const NEEDS_KEYS = /(?<![\w.])input[ \t]*\(|^[ \t]*(?:import|from)[ \t]+(?:msvcrt|curses|getpass)\b/m;

async function launchApp(args, {
  signal,
  homeDir = os.homedir(),
  platform = process.platform,
  sysRoot = process.env.SystemRoot || 'C:\\Windows',
  env = process.env,
  statFn = fs.stat,
  existsFn = fsSync.existsSync,
  spawner = cp.spawn,
  execFileFn = cp.execFile,
  checkPythonSyntax = true,
  ownFiles = null,
  reply = '',
  settleMs,
  dataDir = DATA_DIR,
  windowFn = findWindow,
  appsFn = startApps
} = {}) {
  signal?.throwIfAborted();
  let rawTarget = args.path.trim().replace(/^(["'`])(.*)\1$/s, '$2').trim();
  if (!rawTarget) throw Error('Path cannot be empty.');
  if (/^www\.[^\\/\s]+\.[a-z]{2,}(?:\/|$)/i.test(rawTarget)) rawTarget = 'https://' + rawTarget;
  if (!/^https?:\/\//i.test(rawTarget) && isWslInvocation([rawTarget, ...(Array.isArray(args.args) ? args.args : [])].join(' '))) {
    return { ok: false, launched: false, requested: false, blocked: 'wsl', error: 'WSL is not installed on this Windows PC.' };
  }
  if (platform !== 'win32') throw Error('launch_app requires Windows.');

  const extraArgs = Array.isArray(args.args) ? args.args : [];
  let cwd = homeDir, flaw = '';          // flaw: what does not work yet in a program Dory wrote
  if (args.cwd && args.cwd.trim()) {
    cwd = resolvePcPath(args.cwd, { homeDir, platform, env, existsFn });
    let st;
    try { st = await statFn(cwd); } catch { throw Error('Working directory not found: ' + cwd + '. Leave cwd out, or create the folder first.'); }
    if (!st.isDirectory()) throw Error('Working directory is not a folder: ' + cwd);
  }

  const lower = rawTarget.toLowerCase().replace(/^([a-z]+)\.exe$/, '$1');
  // Windows 11 has no System32\mspaint.exe. Paint starts through its app alias, which only lstat can see.
  const alias = winPath.join(env?.LOCALAPPDATA || winPath.join(homeDir, 'AppData', 'Local'), 'Microsoft', 'WindowsApps', 'mspaint.exe');
  let paint = winPath.join(sysRoot, 'System32', 'mspaint.exe');
  try { fsSync.lstatSync(alias); paint = alias; } catch {}
  const builtins = {
    notepad: winPath.join(sysRoot, 'System32', 'notepad.exe'),
    calc: winPath.join(sysRoot, 'System32', 'calc.exe'),
    calculator: winPath.join(sysRoot, 'System32', 'calc.exe'),
    mspaint: paint,
    paint,
    explorer: winPath.join(sysRoot, 'explorer.exe'),
    msedge: findEdgeExe(existsFn) || winPath.join(sysRoot, 'explorer.exe'),
    edge: findEdgeExe(existsFn) || winPath.join(sysRoot, 'explorer.exe')
  };

  let exe, argv, resolvedTarget = rawTarget, runner = 'direct';
  if (Object.hasOwn(builtins, lower)) {
    exe = builtins[lower];
    argv = extraArgs;
    runner = lower;
  } else if (/^https?:\/\//i.test(rawTarget)) {
    const edge = findEdgeExe(existsFn);
    exe = edge || winPath.join(sysRoot, 'explorer.exe');
    argv = [rawTarget, ...extraArgs];
    runner = edge ? 'msedge' : 'explorer';
  } else {
    resolvedTarget = resolvePcPath(rawTarget, { homeDir, platform, env, existsFn });
    let st;
    try { st = await statFn(resolvedTarget); } catch {
      // No such file. A plain name such as "chrome" or "Visual Studio Code" is an installed app.
      if (!/[\\/:]/.test(rawTarget) && (!winPath.extname(rawTarget) || /\.exe$/i.test(rawTarget))) {
        const { app, similar } = pickApp(await appsFn({ sysRoot, signal, execFileFn }).catch(() => []), rawTarget);
        signal?.throwIfAborted();
        if (!app) throw Error('There is no installed app and no file called ' + rawTarget + '.' + (similar.length ? ' Similar apps: ' + similar.join(', ') + '.' : ' For a file give its full path.'));
        const child = spawner(winPath.join(sysRoot, 'explorer.exe'), ['shell:AppsFolder\\' + app.id], { cwd, detached: true, shell: false, windowsHide: false, stdio: 'ignore', env });
        await new Promise((resolve, reject) => { child.once('error', e => reject(Error('Failed to launch target: ' + String(e.message || e)))); child.once('spawn', resolve); });
        try { child.unref(); } catch {}
        return { ok: true, launched: true, requested: true, app: app.name, runner: 'explorer', windowVerified: false, note: 'Windows is opening ' + app.name + '.' };
      }
      throw Error('Target path not found: ' + resolvedTarget + '.' + (platform === process.platform ? await nearby(resolvedTarget, winPath) : ''));
    }
    if (!args.cwd && st.isFile()) cwd = winPath.dirname(resolvedTarget);
    const ext = winPath.extname(resolvedTarget).toLowerCase();
    if (st.isDirectory()) {
      exe = winPath.join(sysRoot, 'explorer.exe');
      argv = [resolvedTarget];
      runner = 'explorer';
    } else if (ext === '.py' || ext === '.pyw') {
      if (checkPythonSyntax) {
        const syntax = await checkPythonAst(resolvedTarget, { signal, sysRoot, env, existsFn, execFileFn, homeDir });
        if (syntax.starts) {
          if (ownFiles && whose(ownFiles, reply, resolvedTarget, await fs.readFile(resolvedTarget)).own) flaw = syntax.error;
        } else if (!syntax.ok) {
          return {
            ok: false,
            launched: false,
            requested: false,
            path: resolvedTarget,
            runner: 'pythonw',
            windowVerified: false,
            error: 'Not started, because the program has a mistake. ' + syntax.error.replace(/[\s.]+$/, '') + '. Fix it with edit_pc_file, then launch it again.',
            lines_near_error: around(fsSync.readFileSync(resolvedTarget, 'utf8'), syntax.line || 1)
          };
        }
      }
      let source = '';
      try { source = fsSync.readFileSync(resolvedTarget, 'utf8'); } catch {}
      if (NEEDS_KEYS.test(source) && !WINDOW_KITS.test(source)) {
        // conhost opens an ordinary console window. The small script keeps it open until the user has read the end.
        const python = await findPythonExe(sysRoot, false, existsFn, env), quote = s => '"' + String(s).replace(/"/g, "'").replace(/%/g, '%%') + '"';
        const dir = pathMod.join(dataDir, 'launch-logs'), starter = pathMod.join(dir, 'console-' + crypto.randomBytes(4).toString('hex') + '.cmd');
        fsSync.mkdirSync(dir, { recursive: true });
        for (const n of fsSync.readdirSync(dir).filter(n => /^console-.*\.cmd$/.test(n))) try { const f = pathMod.join(dir, n); if (Date.now() - fsSync.statSync(f).mtimeMs > 7 * 864e5) fsSync.unlinkSync(f); } catch {}
        fsSync.writeFileSync(starter, ['@echo off', 'chcp 65001>nul', 'title ' + winPath.basename(resolvedTarget).replace(/[&|<>^%"]/g, ''), [python, resolvedTarget, ...extraArgs].map(quote).join(' '), 'echo.', 'echo The program has ended. Press any key to close this window.', 'pause>nul', ''].join('\r\n'));
        exe = winPath.join(sysRoot, 'System32', 'conhost.exe');
        argv = [winPath.join(sysRoot, 'System32', 'cmd.exe'), '/d', '/c', starter];
        runner = 'console';
      } else {
        exe = await findPythonExe(sysRoot, true, existsFn, env);
        argv = [resolvedTarget, ...extraArgs];
        runner = 'pythonw';
      }
    } else if (ext === '.html' || ext === '.htm') {
      const edge = findEdgeExe(existsFn);
      exe = edge || winPath.join(sysRoot, 'explorer.exe');
      argv = [resolvedTarget, ...extraArgs];
      runner = edge ? 'msedge' : 'explorer';
    } else if (ext === '.exe') {
      exe = resolvedTarget;
      argv = extraArgs;
      const known = winPath.basename(resolvedTarget, winPath.extname(resolvedTarget)).toLowerCase();
      runner = Object.hasOwn(builtins, known) ? known : 'exe';
    } else {
      exe = winPath.join(sysRoot, 'explorer.exe');
      argv = [resolvedTarget];
      runner = 'explorer';
    }
  }

  signal?.throwIfAborted();
  const watched = ['pythonw', 'exe', 'console'].includes(runner);
  const wait = settleMs ?? (runner === 'pythonw' ? 2000 : watched ? 1200 : 350);
  // A program without a console has nowhere to print its error. Collect it in a file, so Dory can read and fix it.
  let log = null, fd = null;
  if (runner === 'pythonw') {
    try {
      const dir = pathMod.join(dataDir, 'launch-logs');
      fsSync.mkdirSync(dir, { recursive: true });
      const names = fsSync.readdirSync(dir).filter(n => n.endsWith('.log')).sort();
      for (const n of names.slice(0, Math.max(0, names.length - 40))) try { fsSync.unlinkSync(pathMod.join(dir, n)); } catch {}
      log = pathMod.join(dir, new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15) + '-' + crypto.randomBytes(2).toString('hex') + '-' + winPath.basename(resolvedTarget).slice(-60) + '.log');
      fd = fsSync.openSync(log, 'w');
    } catch { log = null; fd = null; }
  }
  const printed = () => {
    if (!log) return '';
    try { return cleanText(fsSync.readFileSync(log, 'utf8')).trim(); } catch { return ''; }
  };
  let exit = null;                       // set whenever the program ends while we are still looking
  const ended = await new Promise((resolve, reject) => {
    let timer = null;
    const child = spawner(exe, argv, {
      cwd,
      detached: true,
      shell: false,
      windowsHide: false,
      stdio: fd === null ? 'ignore' : ['ignore', fd, fd],
      env: { ...env, ...(runner === 'console' ? {} : { PYTHONIOENCODING: 'utf-8' }), PYTHONUNBUFFERED: '1' }
    });
    if (fd !== null) try { fsSync.closeSync(fd); } catch {}
    child.once('error', err => {
      clearTimeout(timer);
      // Needs administrator rights. Through Explorer Windows can ask the user.
      if (err.code === 'EACCES' && runner === 'exe') return resolve({ asks: true });
      reject(Error('Failed to launch target: ' + String(err.message || err)));
    });
    child.once('exit', code => { exit = { code: typeof code === 'number' ? code : null }; clearTimeout(timer); resolve({ pid: child.pid || null, code: typeof code === 'number' ? code : null, exited: true }); });
    child.once('spawn', () => {
      const complete = () => { try { child.unref(); } catch {} resolve({ pid: child.pid || null, exited: false }); };
      if (wait > 0) timer = setTimeout(complete, wait); else complete();
    });
  });

  if (ended.asks) {
    const child = spawner(winPath.join(sysRoot, 'explorer.exe'), [resolvedTarget], { cwd, detached: true, shell: false, windowsHide: false, stdio: 'ignore', env });
    await new Promise((resolve, reject) => { child.once('error', e => reject(Error('Failed to launch target: ' + String(e.message || e)))); child.once('spawn', resolve); });
    try { child.unref(); } catch {}
    return { ok: true, launched: true, requested: true, path: resolvedTarget, runner: 'explorer', windowVerified: false, note: 'This program needs administrator rights, so Windows is asking the user for permission now.' };
  }
  const base = { requested: true, path: resolvedTarget, pid: ended.pid, runner, cwd };
  const DONE = runner === 'exe' ? 'The program started and ended again without an error. If it was already open, it may have used that window.' :
    'The program ran and ended by itself, so no window is open now. A program that should stay open must keep running, for example with root.mainloop() at the end.';
  const text = printed(), lastLines = text.split('\n').slice(-14).join('\n').slice(-1600);
  // Explorer, Edge and the Store apps hand the request over and end at once, some with a non-zero code.
  if (ended.exited && ended.code && watched) {
    return {
      ok: false, launched: false, ...base, exitCode: ended.code, windowVerified: false,
      error: 'The program stopped at once with exit code ' + ended.code + '.' + (lastLines ? ' Its error output:\n' + lastLines + '\nFix the file with edit_pc_file, then launch it again.' : ' Run it with run_cli to see its output.')
    };
  }
  if (ended.exited) {
    return {
      ok: true, launched: true, ...base, ...(watched ? { exitCode: 0 } : { handoffExited: true }), windowVerified: false,
      ...(watched ? { finished: true, note: DONE } : {}),
      ...(lastLines ? { output: lastLines } : {})
    };
  }
  const seen = watched && ended.pid && settleMs === undefined ? await windowFn(ended.pid, { sysRoot, signal, execFileFn }).catch(() => null) : null;
  signal?.throwIfAborted();
  const later = printed().split('\n').slice(-14).join('\n').slice(-1600);
  if (seen?.gone) {
    if (exit?.code === 0) return { ok: true, launched: true, ...base, exitCode: 0, windowVerified: false, finished: true, note: DONE, ...(later ? { output: later } : {}) };
    return { ok: false, launched: false, ...base, ...(exit?.code ? { exitCode: exit.code } : {}), windowVerified: false, error: 'The program started and then stopped' + (exit?.code ? ' with exit code ' + exit.code : '') + '.' + (later ? ' Its error output:\n' + later : '') };
  }
  return {
    ok: true, launched: true, ...base,
    windowVerified: !!seen, ...(seen ? { windowTitle: seen.title || '(no title)' } : watched && settleMs === undefined ? { note: 'It is running, but no window has appeared yet.' } : {}),
    ...(runner === 'console' ? { note: 'It runs in a console window, where the user can type.' } : {}),
    ...(flaw ? { mistake: 'It is open, but something in it cannot work yet:\n' + flaw + '\nFix it with edit_pc_file and open it again.' } : {}),
    ...(later ? { output: later } : {}), ...(log ? { log } : {})
  };
}

function describe(name, input) {
  const args = validate(name, input);
  if (name === 'run_cli') return { desktop: true, targetTitle: (args.shell || 'powershell') + ': ' + args.command.slice(0, 120) };
  if (name === 'write_pc_file') return { desktop: true, path: args.path, targetTitle: 'Write ' + args.path.slice(0, 120) };
  if (name === 'edit_pc_file') return { desktop: true, path: args.path, targetTitle: 'Edit ' + args.path.slice(0, 120) };
  if (name === 'read_pc_file') return { desktop: true, readOnly: true, path: args.path, targetTitle: 'Read ' + args.path.slice(0, 120) };
  if (name === 'list_pc_dir') return { desktop: true, readOnly: true, path: args.path || '~', targetTitle: 'List ' + (args.path || '~').slice(0, 120) };
  if (name === 'launch_app') return { desktop: true, path: args.path, targetTitle: 'Launch ' + args.path.slice(0, 120) };
  return { desktop: true };
}

async function execute(name, input, opts = {}) {
  const signal = opts.signal;
  signal?.throwIfAborted();
  const args = validate(name, input);
  if (isMutation(name) && opts.approved !== true) {
    throw Error('Authorisation required.');
  }
  if (name === 'run_cli') return runCli(args, opts);
  if (name === 'write_pc_file') return writePcFile(args, opts);
  if (name === 'edit_pc_file') return editPcFile(args, opts);
  if (name === 'read_pc_file') return readPcFile(args, opts);
  if (name === 'list_pc_dir') return listPcDir(args, opts);
  if (name === 'launch_app') return launchApp(args, opts);
  throw Error('Unknown PC tool: ' + name);
}

function withHost(existing) {
  const existingTools = Array.isArray(existing?.tools) ? existing.tools : [];
  const other = existingTools.filter(t => !owns(t.function.name));
  return {
    ...existing,
    tools: [...tools, ...other],
    owns: n => owns(n) || other.some(t => t.function.name === n),
    isMutation: n => owns(n) ? isMutation(n) : !!existing?.isMutation?.(n),
    isRepeatable: n => isRepeatable(n) || !!existing?.isRepeatable?.(n),
    describe: (n, a) => { try { return owns(n) ? describe(n, a) : existing?.describe?.(n, a); } catch { return {}; } },
    execute: (n, a, opts) => owns(n) ? execute(n, a, opts) : existing.execute(n, a, opts)
  };
}

module.exports = {
  tools,
  owns,
  isMutation,
  isRepeatable,
  baseToolsFor,
  systemPromptNote,
  SANDBOX_NOTE_TOOLS,
  withHost,
  validate,
  describe,
  execute,
  resolvePcPath,
  resolveRealDesktop,
  isWslInvocation
};
