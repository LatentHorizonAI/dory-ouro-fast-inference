
'use strict';
// Rattle-proved zero-drop mid-chat hot-loader for DoryChat.
// Uses SHA256-pinned `native\DoryHotloadRattle.exe` (compiled from the exact 10 `#[total]`
// functions formally verified by Rattle + AntT in `dory_hotload_proved.rt` & `DoryHotloadSafety.antt`).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');

const run = promisify(execFile);
const GATE_EXE = path.join(__dirname, 'native', 'DoryHotloadRattle.exe');
const EXPECTED_GATE_SHA256 = '11853a067b4eebef8eef7bc9b0553c6619fea5a2eca199a97eeda58a44454d53';
const RUN_OPTS = {windowsHide: true, timeout: 15000, maxBuffer: 262144};

// Allowlisted classes matching `dory_hotload_proved.rt`:
// 1=CLASS_LIVE_CSS, 2=CLASS_LIVE_BACKEND_MODULE, 3=CLASS_LIVE_FRONTEND_JS, 4=CLASS_CORE_SERVER, 0=FORBIDDEN
const LIVE_CSS_FILES = new Set([
  'style.css', 'framework.css', 'renderer.css', 'html-artifacts.css', 'chat-history.css', 'persistent-autonomy.css'
]);
const HOT_MODULES = new Set([
  'engine.js', 'agent.cjs', 'agent-tools.cjs', 'jetson-consult.cjs', 'presets.cjs', 'vision.cjs',
  'computer-tools.cjs', 'pc-tools.cjs', 'context.cjs', 'deferred-tools.cjs', 'mcp-failover.cjs',
  'mcp-client.cjs', 'mcp-settings.cjs', 'dory-workers.cjs', 'chat-history.cjs', 'persistent-autonomy.cjs',
  'autonomy.cjs', 'autonomy-extensions.cjs', 'tool-check.cjs', 'shell-habits.cjs', 'portable-mcp.cjs',
  'confirmed-stop.cjs'
]);
const LIVE_FRONTEND_FILES = new Set([
  'chat.js', 'renderer.js', 'html-artifacts.js', 'pictures.js', 'chat-search.js', 'chat-history.js',
  'dory-workers.js', 'persistent-autonomy.js', 'index.html', 'hotreload.js'
]);
const CORE_SERVER_FILES = new Set(['server.cjs']);

// Files handled in-process so hot-supervisor.cjs does NOT kill Node mid-chat:
const HOT_SUPERVISOR_IGNORE = [...HOT_MODULES, ...LIVE_CSS_FILES, ...LIVE_FRONTEND_FILES, 'midchat-hotload.cjs'];

// Dependents to refresh when a lower-level module reloads so next agent turn/step sees it immediately:
const DEPENDENTS = {
  'engine.js': ['agent.cjs'],
  'agent-tools.cjs': ['agent.cjs'],
  'pc-tools.cjs': ['agent.cjs'],
  'computer-tools.cjs': ['agent.cjs'],
  'deferred-tools.cjs': ['agent.cjs'],
  'mcp-failover.cjs': ['agent.cjs'],
  'context.cjs': ['agent.cjs'],
  'tool-check.cjs': ['agent.cjs'],
  'autonomy.cjs': ['agent.cjs'],
  'chat-history.cjs': ['agent.cjs'],
  'jetson-consult.cjs': ['agent.cjs'],
  'shell-habits.cjs': ['pc-tools.cjs', 'agent.cjs'],
};

const ACTION_NAMES = ['REJECT', 'KEEP_PREV_ON_ERR', 'INJECT_CSS_LIVE', 'HOT_SWAP_MODULE', 'STAGE_FRONTEND_NOTIFY', 'RELOAD_FRONTEND_NOW', 'DEFER_CORE_RESTART', 'CORE_RESTART_NOW'];

// Pure parity fallback (identical to formally proved dory_hotload_proved.rt) used only when binary unavailable (e.g. non-Windows)
function jsPlan(kind, validateOk, inflight, curGen, workerAlive) {
  let action = 0;
  if (kind >= 1 && kind <= 4) {
    if (!validateOk) action = 1;
    else if (kind === 1) action = 2;
    else if (kind === 2) action = 3;
    else if (kind === 3) action = inflight > 0 ? 4 : 5;
    else action = inflight > 0 ? 6 : 7;
  }
  const kills = (inflight > 0 && (action === 5 || action === 7)) ? 1 : 0;
  const adv = (action === 2 || action === 3 || action === 4 || action === 5 || action === 7);
  const nextGen = adv ? curGen + 1 : curGen;
  const preserveGpu = workerAlive ? (action === 7 ? 0 : 1) : 0;
  const supervisorRestart = kind === 4 ? 1 : 0;
  return {action, kills_stream: kills, zero_drop: kills, next_gen: nextGen, preserve_gpu: preserveGpu, supervisor_restart: supervisorRestart};
}

let cachedGateCheck = null;
function verifyGateBinary(exe = GATE_EXE, expectedSha = EXPECTED_GATE_SHA256) {
  if (exe === GATE_EXE && cachedGateCheck !== null) return cachedGateCheck;
  let ok = false, sha = null;
  try {
    if (process.platform === 'win32' && fs.existsSync(exe)) {
      sha = crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex');
      ok = sha === expectedSha;
    }
  } catch {}
  const res = {ok, sha, exe};
  if (exe === GATE_EXE) cachedGateCheck = res;
  return res;
}

async function callRattleGate(args, {exe = GATE_EXE, expectedSha = EXPECTED_GATE_SHA256} = {}) {
  const chk = verifyGateBinary(exe, expectedSha);
  if (!chk.ok) return null;
  const {stdout} = await run(exe, args.map(String), RUN_OPTS);
  return JSON.parse(stdout.trim());
}

function inspectPath(relName) {
  const raw = String(relName || '').trim();
  const hasTraversal = !raw || raw.includes('..') || raw.includes('/') || raw.includes('\\') || raw.includes('\0') ? 1 : 0;
  const isAbs = path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) ? 1 : 0;
  let kind = 0;
  if (!hasTraversal && !isAbs) {
    if (LIVE_CSS_FILES.has(raw)) kind = 1;
    else if (HOT_MODULES.has(raw)) kind = 2;
    else if (LIVE_FRONTEND_FILES.has(raw)) kind = 3;
    else if (CORE_SERVER_FILES.has(raw)) kind = 4;
  }
  return {name: raw, hasTraversal, isAbs, inAllowlist: kind > 0 ? 1 : 0, kind};
}

async function validateFile(dir, name, kind, targetPath = null) {
  const full = targetPath || path.join(dir, name);
  if (!fs.existsSync(full)) return {ok: false, error: 'File does not exist.'};
  if (kind === 1 || kind === 3) {
    if (name.endsWith('.js') || name.endsWith('.cjs')) {
      try {
        await run(process.execPath, ['--check', full], RUN_OPTS);
        return {ok: true, error: null};
      } catch (e) {
        return {ok: false, error: String(e.stderr || e.message || 'Syntax check failed.').trim().slice(0, 400)};
      }
    }
    const text = fs.readFileSync(full, 'utf8');
    return text.length > 0 ? {ok: true, error: null} : {ok: false, error: 'Empty stylesheet or HTML file.'};
  }
  if (kind === 2 || kind === 4) {
    try {
      await run(process.execPath, ['--check', full], RUN_OPTS);
    } catch (e) {
      return {ok: false, error: String(e.stderr || e.message || 'Syntax check failed.').trim().slice(0, 400)};
    }
    // Isolated child require smoke test (zero side effects on live process!)
    if (kind === 2 && !targetPath) {
      const {DORY_WORKER, ...env} = process.env;
      try {
        await run(process.execPath, ['-e', 'require(' + JSON.stringify(full) + ');process.exit(0)'], {cwd: dir, env, windowsHide: true, timeout: 15000, maxBuffer: 262144});
      } catch (e) {
        return {ok: false, error: String(e.stderr || e.message || 'Module load check failed.').trim().slice(0, 400)};
      }
    }
    return {ok: true, error: null};
  }
  return {ok: false, error: 'File is not in the hot-load allowlist.'};
}

function createHotLoader({
  dir = __dirname,
  watch = false,
  getInflight = () => 0,
  getWorkerAlive = () => false,
  initialModules = {},
  gateExe = GATE_EXE,
  expectedGateSha = EXPECTED_GATE_SHA256,
} = {}) {
  let gen = 1, cssVersion = 1, frontendVersion = 1, moduleVersion = 1;
  let lastEvent = null, lastError = null, pendingFrontendReload = false, pendingCoreRestart = false;
  let watcher = null, debounceTimer = null, closed = false;
  const history = [];
  const genInflight = new Map();
  const modules = new Map(Object.entries(initialModules));
  const snapshots = new Map();
  snapshots.set(gen, new Map(modules));
  const pendingFiles = new Set();
  const stamp = name => { try { const s = fs.statSync(path.join(dir, name)); return s.size + '/' + s.mtimeMs; } catch { return ''; } };
  const stamps = new Map();
  let queue = Promise.resolve();

  const gateInfo = verifyGateBinary(gateExe, expectedGateSha);

  async function decidePlan(kind, validateOk, inflight, curGen, workerAlive) {
    const r = await callRattleGate(['plan', kind, validateOk ? 1 : 0, inflight, curGen, workerAlive ? 1 : 0], {exe: gateExe, expectedSha: expectedGateSha}).catch(() => null);
    if (r && Number.isInteger(r.action) && r.zero_drop === 0 && r.kills_stream === 0) return {...r, engine: 'DoryHotloadRattle.exe'};
    return {...jsPlan(kind, validateOk, inflight, curGen, workerAlive), engine: 'js-parity-fallback'};
  }

  async function decidePath(info) {
    const r = await callRattleGate(['path', info.hasTraversal, info.isAbs, info.inAllowlist], {exe: gateExe, expectedSha: expectedGateSha}).catch(() => null);
    if (r && Number.isInteger(r.ok)) return r.ok === 1;
    return info.hasTraversal === 0 && info.isAbs === 0 && info.inAllowlist === 1;
  }

  async function decideRetire(oldGen, activeGen, oldInflight) {
    const r = await callRattleGate(['retire', oldGen, activeGen, oldInflight], {exe: gateExe, expectedSha: expectedGateSha}).catch(() => null);
    if (r && Number.isInteger(r.can_retire)) return r.can_retire === 1;
    return oldGen < activeGen && oldInflight === 0;
  }

  async function gcSnapshots() {
    for (const oldGen of [...snapshots.keys()]) {
      const cnt = genInflight.get(oldGen) || 0;
      if (await decideRetire(oldGen, gen, cnt)) {
        snapshots.delete(oldGen);
        genInflight.delete(oldGen);
      }
    }
  }

  function pinChat() {
    const pinnedGen = gen;
    genInflight.set(pinnedGen, (genInflight.get(pinnedGen) || 0) + 1);
    let released = false;
    return {
      gen: pinnedGen,
      release: () => {
        if (released) return;
        released = true;
        const next = Math.max(0, (genInflight.get(pinnedGen) || 1) - 1);
        genInflight.set(pinnedGen, next);
        gcSnapshots().catch(() => {});
      },
    };
  }

  function reloadModuleInPlace(fileName) {
    const full = path.join(dir, fileName);
    const prevEngine = fileName === 'engine.js' ? modules.get('engine.js') : null;
    const savedEngineState = prevEngine && typeof prevEngine.exportLiveState === 'function' ? prevEngine.exportLiveState() : null;

    const toRefresh = [fileName, ...(DEPENDENTS[fileName] || [])];
    for (const f of toRefresh) {
      try {
        const resolved = require.resolve(path.join(dir, f));
        delete require.cache[resolved];
      } catch {}
    }

    const fresh = require(full);
    if (fileName === 'engine.js' && savedEngineState && typeof fresh.adoptLiveState === 'function') {
      fresh.adoptLiveState(savedEngineState);
    }
    modules.set(fileName, fresh);

    for (const dep of (DEPENDENTS[fileName] || [])) {
      if (modules.has(dep) || dep === 'agent.cjs') {
        try {
          modules.set(dep, require(path.join(dir, dep)));
        } catch {}
      }
    }
    return fresh;
  }

  async function applyFileInternal(fileName, {source = 'watch'} = {}) {
    const info = inspectPath(fileName);
    const pathOk = await decidePath(info);
    const inflight = Math.max(0, Number(getInflight()) || 0);
    const workerAlive = Boolean(getWorkerAlive());
    if (!pathOk) {
      const dec = await decidePlan(0, 0, inflight, gen, workerAlive);
      return {ok: false, file: info.name, action: ACTION_NAMES[dec.action], decision: dec, gen, error: 'Path rejected by Rattle hot-load confinement gate.'};
    }

    const val = await validateFile(dir, info.name, info.kind);
    const dec = await decidePlan(info.kind, val.ok, inflight, gen, workerAlive);
    const actionName = ACTION_NAMES[dec.action] || 'REJECT';
    const ts = new Date().toISOString();

    if (dec.action === 1) {
      lastError = {at: ts, file: info.name, error: val.error, gen, inflight, decision: dec};
      const ev = {at: ts, source, file: info.name, kind: info.kind, action: actionName, ok: false, gen, inflight, error: val.error, decision: dec};
      lastEvent = ev;
      history.push(ev);
      if (history.length > 30) history.shift();
      return ev;
    }

    lastError = null;
    if (dec.action === 2) {
      gen = dec.next_gen;
      cssVersion++;
    } else if (dec.action === 3) {
      try {
        reloadModuleInPlace(info.name);
        gen = dec.next_gen;
        moduleVersion++;
        snapshots.set(gen, new Map(modules));
        await gcSnapshots();
      } catch (e) {
        lastError = {at: ts, file: info.name, error: String(e.message || e), gen, inflight};
        const ev = {at: ts, source, file: info.name, kind: info.kind, action: 'KEEP_PREV_ON_ERR', ok: false, gen, inflight, error: lastError.error, decision: dec};
        lastEvent = ev;
        history.push(ev);
        if (history.length > 30) history.shift();
        return ev;
      }
    } else if (dec.action === 4) {
      gen = dec.next_gen;
      frontendVersion++;
      pendingFrontendReload = true;
    } else if (dec.action === 5) {
      gen = dec.next_gen;
      frontendVersion++;
      pendingFrontendReload = false;
    } else if (dec.action === 6) {
      pendingCoreRestart = true;
    }

    const ev = {at: ts, source, file: info.name, kind: info.kind, action: actionName, ok: true, gen, cssVersion, moduleVersion, frontendVersion, inflight, preserveGpu: dec.preserve_gpu === 1, zeroDrop: dec.zero_drop === 0, decision: dec};
    lastEvent = ev;
    history.push(ev);
    if (history.length > 30) history.shift();
    return ev;
  }

  function applyFile(fileName, opts = {}) {
    const p = queue.then(() => applyFileInternal(fileName, opts));
    queue = p.catch(() => {});
    return p;
  }

  async function safeEdit(fileName, newContent) {
    const info = inspectPath(fileName);
    const pathOk = await decidePath(info);
    if (!pathOk) throw Object.assign(Error('File is outside the Rattle hot-load allowlist.'), {status: 403});
    if (typeof newContent !== 'string' || newContent.length === 0 || newContent.length > 1024 * 1024) {
      throw Object.assign(Error('Invalid file content size.'), {status: 400});
    }
    const tmpName = '.hotload-stage-' + crypto.randomBytes(6).toString('hex') + path.extname(info.name);
    const tmpPath = path.join(dir, tmpName);
    const target = path.join(dir, info.name);
    const bakPath = target + '.hotbak';
    fs.writeFileSync(tmpPath, newContent, 'utf8');
    try {
      const val = await validateFile(dir, info.name, info.kind, tmpPath);
      if (!val.ok) {
        const inflight = Math.max(0, Number(getInflight()) || 0);
        const dec = await decidePlan(info.kind, false, inflight, gen, Boolean(getWorkerAlive()));
        return {ok: false, written: false, file: info.name, action: ACTION_NAMES[dec.action], gen, decision: dec, error: val.error};
      }
      if (fs.existsSync(target)) fs.copyFileSync(target, bakPath);
      fs.renameSync(tmpPath, target);
      stamps.set(info.name, stamp(info.name));
    } finally {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    }
    const res = await applyFile(info.name, {source: 'edit-api'});
    if (!res.ok && fs.existsSync(bakPath)) {
      fs.copyFileSync(bakPath, target);
      return {...res, rolledBack: true};
    }
    return {...res, written: true};
  }

  function proxy(fileName, fallback) {
    if (fallback && !modules.has(fileName)) modules.set(fileName, fallback);
    return new Proxy({}, {
      get(_t, prop) {
        const mod = modules.get(fileName) || fallback;
        const val = mod[prop];
        return typeof val === 'function' ? (...a) => val.apply(mod, a) : val;
      },
      has(_t, prop) { return prop in (modules.get(fileName) || fallback); },
      ownKeys() { return Reflect.ownKeys(modules.get(fileName) || fallback); },
      getOwnPropertyDescriptor(_t, prop) { return Object.getOwnPropertyDescriptor(modules.get(fileName) || fallback, prop); },
    });
  }

  function startWatch() {
    if (watcher || closed) return;

    try { for (const n of fs.readdirSync(dir)) stamps.set(n, stamp(n)); } catch {}
    try {
      watcher = fs.watch(dir, (_ev, name) => {
        if (closed || !name) return;
        const info = inspectPath(name);
        if (!info.inAllowlist) return;
        const now = stamp(name);
        if (!now || (stamps.get(name) || '') === now) return;
        stamps.set(name, now);
        pendingFiles.add(name);
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          const batch = [...pendingFiles];
          pendingFiles.clear();
          for (const f of batch) applyFile(f, {source: 'watch'}).catch(() => {});
        }, 350);
      });
      watcher.unref?.();
    } catch {}
  }

  if (watch) startWatch();

  return {
    applyFile,
    safeEdit,
    proxy,
    pinChat,
    getModule: name => modules.get(name),
    publicState: () => ({
      gen, cssVersion, moduleVersion, frontendVersion,
      rattleVerified: gateInfo.ok,
      pendingFrontendReload, pendingCoreRestart,
      lastEvent: lastEvent ? {at: lastEvent.at, file: lastEvent.file, action: lastEvent.action, ok: lastEvent.ok, gen: lastEvent.gen} : null,
      lastError: lastError ? {at: lastError.at, file: lastError.file, error: lastError.error} : null,
    }),
    status: () => ({
      gen, cssVersion, moduleVersion, frontendVersion,
      inflight: Math.max(0, Number(getInflight()) || 0),
      workerAlive: Boolean(getWorkerAlive()),
      rattleGate: {verified: gateInfo.ok, sha256: gateInfo.sha, expectedSha256: expectedGateSha, binary: path.basename(gateExe)},
      activeModules: [...modules.keys()],
      pinnedSnapshots: [...snapshots.keys()],
      pendingFrontendReload, pendingCoreRestart,
      lastEvent, lastError,
      history: history.slice(-15),
    }),
    close: () => {
      closed = true;
      clearTimeout(debounceTimer);
      try { watcher?.close(); } catch {}
      watcher = null;
    },
  };
}

module.exports = {
  GATE_EXE, EXPECTED_GATE_SHA256,
  LIVE_CSS_FILES, HOT_MODULES, LIVE_FRONTEND_FILES, CORE_SERVER_FILES, HOT_SUPERVISOR_IGNORE,
  verifyGateBinary, callRattleGate, inspectPath, validateFile, createHotLoader, jsPlan,
};
