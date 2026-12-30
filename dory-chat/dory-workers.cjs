'use strict';
// "Local AI workers": inspects which AI workers on this PC have a Dory/Ouro model loaded,
// who owns them, and provides verified local cleanup for orphaned/zombie or stray user-session workers.
// Command lines can hold keys, so they never leave this file.
const { execFile } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');

const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const NAME = 'llama-server.exe';
const REGISTRY = path.join(os.homedir(), '.dory-gui-ai-framework', 'owned-workers.json');
const run = (file, args, timeout) => new Promise((ok, no) => execFile(path.join(system32, file), args, { timeout, windowsHide: true, maxBuffer: 1 << 20 }, (e, out) => e ? no(e) : ok(out)));

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}
function readOwnedRegistry(file = REGISTRY) {
  try {
    const reg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(reg) ? reg : [];
  } catch { return []; }
}
function forgetOwnedPids(closedPids, file = REGISTRY) {
  if (!closedPids.size) return;
  try {
    const prev = readOwnedRegistry(file);
    const next = prev.filter(e => e && !closedPids.has(e.pid) && pidAlive(e.pid));
    if (next.length !== prev.length) fs.writeFileSync(file, JSON.stringify(next, null, 2), { mode: 0o600 });
  } catch {}
}

// The light look: llama-server.exe process numbers plus any tracked Dory/Ouro workers in owned-workers.json.
async function numbers() {
  const out = await run('tasklist.exe', ['/FI', 'IMAGENAME eq ' + NAME, '/FO', 'CSV', '/NH'], 15000);
  const pids = new Set([...out.matchAll(/^"llama-server\.exe","(\d+)"/gim)].map(m => Number(m[1])));
  for (const e of readOwnedRegistry()) {
    if (Number.isInteger(e?.pid) && e.pid > 0 && pidAlive(e.pid)) pids.add(e.pid);
  }
  return [...pids];
}
// The heavy look: what each one runs. Only needed when a new one has appeared or during cleanup.
const PROBE = [
  "$ErrorActionPreference='Stop'",
  '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
  "$rows=@(Get-CimInstance Win32_Process -Filter \"Name='llama-server.exe' OR Name='python.exe'\" | Where-Object { $_.Name -eq 'llama-server.exe' -or $_.CommandLine -match 'ouro-server\\.py' } | ForEach-Object {",
  " $p=$_; $up=Get-CimInstance Win32_Process -Filter ('ProcessId='+$p.ParentProcessId)",
  ' if($up -and $up.CreationDate -gt $p.CreationDate){$up=$null}',
  " [pscustomobject]@{pid=[int]$p.ProcessId;name=[string]$p.Name;session=[int]$p.SessionId;parentAlive=[bool]($null -ne $up);line=[string]$p.CommandLine;by=[string]$up.CommandLine;started=$p.CreationDate.ToUniversalTime().ToString('o')} })",
  'ConvertTo-Json -InputObject $rows -Compress'
].join('\n');
async function details() {
  const rows = JSON.parse(await run('WindowsPowerShell\\v1.0\\powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', PROBE], 30000));
  if (!Array.isArray(rows)) throw Error('The list of AI workers could not be read.');
  return rows;
}
async function killWorkerPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === 'win32') {
    await run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], 10000).catch(() => {});
    return !pidAlive(pid);
  }
  try { process.kill(pid, 'SIGTERM'); return true; } catch { return !pidAlive(pid); }
}

const after = (line, names) => { const m = new RegExp('(?:^|\\s)(?:' + names + ')(?:\\s+|=)(?:"([^"]*)"|(\\S+))').exec(line); return m ? m[1] ?? m[2] : ''; };
const bits = name => { if (/^Ouro\b/i.test(name || '')) return name; const m = /(?:^|[^a-z0-9])(?:(B?F16)|I?Q(\d))/i.exec(name || ''); return m ? (m[1] ? '16' : m[2]) + '-bit' : ''; };
const about = ({ model, loops, ctx }) => [bits(model), loops ? loops + (loops === 1 ? ' loop' : ' loops') : '', ctx ? Math.round(ctx / 1024) + 'K context' : ''].filter(Boolean).join(' · ');
function facts({ pid, name = '', session = null, parentAlive = true, line = '', by = '', started = '' }) {
  const isOuro = /ouro-server\.py/i.test(line);
  if (isOuro) {
    const dir = after(line, '--model-dir').split(/[\\/]/).pop();
    const loops = Number(after(line, '--loops')) || 0;
    const ctx = Number(after(line, '--ctx-size')) || 0;
    const quant = (after(line, '--quant') || 'nf4').toUpperCase();
    const model = (/2\.6b/i.test(dir) ? 'Ouro 2.6B' : 'Ouro 1.4B') + ' ' + (quant === 'Q5' || quant === 'W5G64' ? 'W5' : quant === 'NF4' ? 'W4' : quant);
    const orphan = !parentAlive && (/ouro-local-/i.test(line) || /ouro-server\.py/i.test(line));
    const who = orphan ? 'Orphaned Ouro worker' : /DoryChat[\\/]+server\.cjs\b/i.test(by) ? 'Another Dory Chat' : 'Another program';
    return { pid, dory: true, model, orphan, session, closable: session !== 0, who, about: about({ model, loops, ctx }), started: Date.parse(started) || 0 };
  }
  const file = after(line, '-m|--model|-hf|-hfr|--hf-repo').split(/[\\/]/).pop();
  const loops = Number(/dory2\.num_loops=int:(\d+)/i.exec(line)?.[1]) || 0;
  // A model router has no model itself; the workers it starts are listed on their own.
  const dory = Boolean(file) && (/dory/i.test(file) || loops > 0);
  const orphan = !parentAlive && (/dory2-local-/i.test(line) || (dory && session !== 0));
  const who = session === 0 ? 'Windows service (Session 0)' : orphan ? 'Orphaned Dory worker' : /[\\/\s"]tools\.cjs\b/i.test(by) ? 'Dory Chat Tools' : /DoryChat[\\/]+server\.cjs\b/i.test(by) ? 'Another Dory Chat' : /lm[ -]?studio/i.test(by) ? 'LM Studio' : 'Another program';
  return { pid, dory, model: 'Dory', orphan, session, closable: session !== 0, who, about: about({ model: file, loops, ctx: Number(after(line, '-c|--ctx-size')) || 0 }), started: Date.parse(started) || 0 };
}
// An agent that uses a worker can leave a note: {"pid":1234,"who":"name","purpose":"speed test","until":"2026-12-27T05:00:00Z"}
const clean = (v, n) => typeof v === 'string' ? v.replace(/[\x00-\x20\x7f]+/g, ' ').trim().slice(0, n) : '';
function notes(folder, now) {
  const found = new Map();
  let names = [];
  try { names = fs.readdirSync(folder).filter(n => /^[\w.-]{1,100}\.json$/.test(n)).slice(0, 100); } catch {}
  for (const n of names) {
    try {
      const file = path.join(folder, n), st = fs.lstatSync(file);
      if (!st.isFile() || st.size > 4096) continue;
      const c = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\ufeff/, '')), who = clean(c.who, 80);
      if (Number.isSafeInteger(c.pid) && who && Date.parse(c.until) > now) found.set(c.pid, { who, why: clean(c.purpose, 160), written: st.mtimeMs });
    } catch {}
  }
  return found;
}

// current(): this app's own worker or null. busy(): is Dory answering? Then it looks less often.
function createWorkers({ current, busy = () => false, list = numbers, look = details, kill = killWorkerPid, folder = path.join(os.homedir(), '.dory-gui-ai-framework', 'worker-claims'), registryFile = REGISTRY, now = Date.now, platform = process.platform } = {}) {
  let known = new Map(), pids = [], checked = platform === 'win32' ? null : true, at = -Infinity, good = -Infinity, task = null, looked;
  const mine = new Set();      // this app's own workers, also one that is just closing: never somebody else's
  function own() { const w = current(); if (w?.pid) mine.add(w.pid); return w; }
  function ownedDeadPids() {
    const dead = new Set();
    for (const e of readOwnedRegistry(registryFile)) {
      if (!e || !Number.isInteger(e.pid) || e.pid <= 0) continue;
      if (e.parentPid && e.parentPid !== process.pid && !pidAlive(e.parentPid)) dead.add(e.pid);
    }
    return dead;
  }
  async function refresh(forceLook = false) {
    try {
      looked = current()?.pid;
      const seen = await list();
      own();
      for (const p of known.keys()) if (!seen.includes(p)) known.delete(p);
      for (const p of mine) if (!seen.includes(p) && p !== current()?.pid) mine.delete(p);
      pids = seen;                                     // what closed is gone, even if the heavy look fails
      const strange = p => !mine.has(p) && (forceLook || !known.has(p));
      if (seen.some(strange) || forceLook) {
        const deadReg = ownedDeadPids();
        for (const row of await look()) {
          const f = facts(row);
          if (deadReg.has(f.pid) && f.session !== 0) {
            f.orphan = true;
            if (!/Orphaned/i.test(f.who)) f.who = 'Orphaned ' + f.model + ' worker';
          }
          known.set(row.pid, f);
          if (!pids.includes(row.pid)) pids.push(row.pid);
        }
      }
      for (const p of seen) if (!mine.has(p) && !known.has(p)) known.set(p, null);      // it ended while we looked
      checked = true; good = now();
    } catch { if (now() - good > 120000) checked = false; }      // one slow answer on a busy PC changes nothing
    at = now(); task = null;
  }
  // Answers at once with what is known, and looks again in the background when that is getting old.
  function status() {
    const me = own(), workers = [];
    // Its own worker changed: the other app may just have closed its own, so look again soon.
    if (platform === 'win32' && !task && now() - at > (me?.pid !== looked ? 3000 : busy() ? 60000 : 15000)) task = refresh();
    let claims = null;
    if (me) {
      const location = me.meta?.device_summary ? 'This laptop · ' + me.meta.device_summary : 'This laptop';
      const detail = me.meta
        ? [me.model, me.meta.weight_label, me.meta.kv_label ? 'KV ' + me.meta.kv_label : '', me.meta.device_summary, me.loops ? me.loops + (me.loops === 1 ? ' loop' : ' loops') : '', me.ctx ? Math.round(me.ctx / 1024) + 'K context' : ''].filter(Boolean).join(' · ')
        : about(me);
      workers.push({ own: true, pid: me.pid || null, closable: false, who: 'This app', model: me.model || 'Dory', location, about: detail, state: me.state || 'ready' });
    }
    for (const p of pids) {
      const w = mine.has(p) ? null : known.get(p);
      if (!w?.dory) continue;
      const c = (claims ??= notes(folder, now())).get(p), claim = c && c.written >= w.started - 1000 ? c : null;   // an older note was about another worker
      workers.push({
        own: false,
        pid: p,
        who: claim?.who || w.who,
        model: w.model || 'Dory',
        orphan: Boolean(w.orphan),
        closable: w.closable !== false && w.session !== 0,
        session: w.session ?? null,
        location: w.session === 0 ? 'Windows Service' : 'This laptop',
        about: [w.about, claim?.why, w.orphan ? 'zombie / orphaned worker' : ''].filter(Boolean).join(' · '),
        state: w.orphan ? 'orphan' : 'ready',
      });
    }
    return { workers, checked };
  }
  async function closeWorkers({ mode = 'zombies', pid = null, reapOwned = null } = {}) {
    if (task) await task;
    await refresh(true);
    const mePid = current()?.pid || null;
    const closed = [], skipped = [];
    const closedSet = new Set();

    if (mode === 'zombies' && typeof reapOwned === 'function') {
      try {
        const res = await reapOwned();
        for (const r of (res?.reaped || [])) {
          if (Number.isInteger(r?.pid)) {
            closedSet.add(r.pid);
            closed.push({ pid: r.pid, who: 'Orphaned ' + (r.kind || 'AI') + ' worker', model: r.alias || 'Dory' });
          }
        }
      } catch {}
    }

    const targets = [];
    for (const p of [...pids]) {
      if (mine.has(p) || p === mePid || closedSet.has(p)) continue;
      const w = known.get(p);
      if (!w?.dory) continue;
      if (mode === 'pid') {
        if (p !== pid) continue;
      } else if (mode === 'zombies') {
        if (!w.orphan) continue;
      } else if (mode === 'all_other') {
        // any non-own local AI worker
      } else {
        throw Error('Unsupported worker close mode.');
      }
      if (w.session === 0) {
        skipped.push({ pid: p, who: w.who, model: w.model, reason: 'Windows service (Session 0) cannot be closed from this window.' });
        continue;
      }
      targets.push({ pid: p, w });
    }
    if (mode === 'pid' && !targets.length && !skipped.length) {
      if (pid === mePid) skipped.push({ pid, who: 'This app', reason: 'Use Unload to close this app’s own model.' });
      else skipped.push({ pid, reason: 'Worker is already closed or not a verified local AI worker.' });
    }
    for (const { pid: tpid, w } of targets) {
      const ok = await kill(tpid);
      if (ok) {
        closedSet.add(tpid);
        closed.push({ pid: tpid, who: w.who, model: w.model });
      } else {
        skipped.push({ pid: tpid, who: w.who, model: w.model, reason: 'Could not stop process (access denied or still exiting).' });
      }
    }
    forgetOwnedPids(closedSet, registryFile);
    await refresh(true);
    return { ok: true, mode, closed, skipped, status: status() };
  }
  return { status, closeWorkers, refresh, settled: () => task };
}
module.exports = { createWorkers, facts, numbers, details, killWorkerPid };
