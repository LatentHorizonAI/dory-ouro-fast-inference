'use strict';
// Additive OpenClaw-style scheduling & non-cron trigger extensions for Dory Chat.
// Pure Node.js (>=22), zero external dependencies, hidden Windows subprocesses,
// and direct durable inbox compatibility with persistent-autonomy.cjs.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const {spawn, execFile} = require('node:child_process');
// Lazy-loaded to avoid circular require when persistent-autonomy.cjs imports autonomy-extensions.cjs.
let _paCache = null;
function pa() { return _paCache || (_paCache = require('./persistent-autonomy.cjs')); }
const getDefaultDir = () => pa().defaultDir();
const writeDurableEvent = (dir, ev) => pa().writeEvent(dir, ev);
const normalizeDurableEvent = ev => pa().normalizeEvent(ev);

const IDENTITY_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const text = (v, max = 2000) => String(v ?? '').replace(/\0/g, '').slice(0, max);
function need(ok, message) { if (!ok) throw Error(message); }

// ---- 1. Standard 5-field Cron Expression Engine -----------------------------------------------------------
const CRON_PRESETS = Object.freeze({
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@every_1m': '* * * * *',
  '@every_5m': '*/5 * * * *',
  '@every_10m': '*/10 * * * *',
  '@every_15m': '*/15 * * * *',
  '@every_30m': '*/30 * * * *'
});
const MONTHS = {jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12};
const DAYS = {sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6};

function parseFieldAtom(raw, min, max, names, isDow) {
  const s = raw.trim().toLowerCase();
  if (names && Object.hasOwn(names, s)) return names[s];
  need(/^\d+$/.test(s), 'Invalid cron token: ' + raw);
  const n = Number(s);
  const upper = isDow ? 7 : max;
  need(Number.isSafeInteger(n) && n >= min && n <= upper, 'Cron value out of range (' + min + '-' + upper + '): ' + raw);
  return isDow && n === 7 ? 0 : n;
}

function parseCronField(field, min, max, names = null, isDow = false) {
  const trimmed = String(field ?? '').trim();
  need(trimmed.length > 0, 'Empty cron field.');
  const values = new Set();
  const wildcard = trimmed === '*';
  for (const part of trimmed.split(',')) {
    const seg = part.trim();
    need(seg.length > 0, 'Empty list item in cron field: ' + field);
    const slash = seg.split('/');
    need(slash.length <= 2, 'Too many slashes in cron field: ' + seg);
    const base = slash[0].trim();
    let step = 1;
    if (slash.length === 2) {
      need(/^\d+$/.test(slash[1].trim()), 'Invalid cron step: ' + seg);
      step = Number(slash[1].trim());
      need(Number.isSafeInteger(step) && step >= 1 && step <= (max - min + 1), 'Cron step out of range: ' + seg);
    }
    if (base === '*') {
      for (let v = min; v <= max; v += step) values.add(v);
    } else if (base.includes('-')) {
      const bounds = base.split('-');
      need(bounds.length === 2, 'Invalid cron range: ' + seg);
      const startRaw = bounds[0].trim().toLowerCase();
      const endRaw = bounds[1].trim().toLowerCase();
      const start = parseFieldAtom(startRaw, min, max, names, false);
      const end = parseFieldAtom(endRaw, min, isDow ? 7 : max, names, false);
      need(start <= end, 'Reversed cron range: ' + seg);
      for (let v = start; v <= end; v += step) values.add(isDow && v === 7 ? 0 : v);
    } else if (slash.length === 2) {
      const start = parseFieldAtom(base, min, max, names, isDow);
      for (let v = start; v <= max; v += step) values.add(isDow && v === 7 ? 0 : v);
    } else {
      values.add(parseFieldAtom(base, min, max, names, isDow));
    }
  }
  need(values.size > 0, 'Cron field matched no values: ' + field);
  return {wildcard, values, sorted: [...values].sort((a, b) => a - b)};
}

function parseCron(expression) {
  need(typeof expression === 'string' && expression.trim().length > 0 && expression.length <= 160, 'Cron expression must be a non-empty string up to 160 characters.');
  const raw = expression.trim();
  const normalized = Object.hasOwn(CRON_PRESETS, raw.toLowerCase()) ? CRON_PRESETS[raw.toLowerCase()] : raw;
  const parts = normalized.split(/\s+/);
  need(parts.length === 5, 'Cron expression must have 5 fields (minute hour day-of-month month day-of-week) or a preset like @hourly, @daily, @every_5m.');
  return {
    expression: raw,
    normalized,
    minute: parseCronField(parts[0], 0, 59),
    hour: parseCronField(parts[1], 0, 23),
    dom: parseCronField(parts[2], 1, 31),
    month: parseCronField(parts[3], 1, 12, MONTHS, false),
    dow: parseCronField(parts[4], 0, 6, DAYS, true)
  };
}

function daysInMonth(year, month, utc) {
  return utc ? new Date(Date.UTC(year, month, 0)).getUTCDate() : new Date(year, month, 0).getDate();
}

function nextCronTime(expression, {from = Date.now(), tz = 'local', minDelaySeconds = 30, maxYears = 8} = {}) {
  const cron = typeof expression === 'string' ? parseCron(expression) : expression;
  need(Number.isFinite(from), 'Invalid start timestamp.');
  need(tz === 'local' || tz === 'UTC' || tz === 'utc', 'Timezone must be local or UTC.');
  need(Number.isSafeInteger(minDelaySeconds) && minDelaySeconds >= 0 && minDelaySeconds <= 31536000, 'Invalid minDelaySeconds.');
  const utc = tz === 'UTC' || tz === 'utc';
  const earliestMs = from + minDelaySeconds * 1000;
  // Round up to the earliest whole minute >= earliestMs.
  const startMs = Math.ceil(earliestMs / 60000) * 60000;
  const d = new Date(startMs);
  const startYear = utc ? d.getUTCFullYear() : d.getFullYear();
  const limitYear = startYear + maxYears;

  const getY = () => (utc ? d.getUTCFullYear() : d.getFullYear());
  const getMo = () => (utc ? d.getUTCMonth() : d.getMonth()) + 1;
  const getD = () => (utc ? d.getUTCDate() : d.getDate());
  const getDow = () => (utc ? d.getUTCDay() : d.getDay());
  const getH = () => (utc ? d.getUTCHours() : d.getHours());
  const getMin = () => (utc ? d.getUTCMinutes() : d.getMinutes());

  const setDateParts = (y, mo, day, h, min) => {
    if (utc) d.setTime(Date.UTC(y, mo - 1, day, h, min, 0, 0));
    else d.setTime(new Date(y, mo - 1, day, h, min, 0, 0).getTime());
  };

  const dayMatches = (day, dow) => {
    if (cron.dom.wildcard && cron.dow.wildcard) return true;
    if (cron.dom.wildcard) return cron.dow.values.has(dow);
    if (cron.dow.wildcard) return cron.dom.values.has(day);
    // Standard Vixie cron OR-semantics when both day-of-month and day-of-week are constrained.
    return cron.dom.values.has(day) || cron.dow.values.has(dow);
  };

  let guard = 0;
  while (getY() <= limitYear && ++guard < 20000) {
    const y = getY(), mo = getMo();
    if (!cron.month.values.has(mo)) {
      const nextMo = cron.month.sorted.find(m => m > mo);
      if (nextMo !== undefined) setDateParts(y, nextMo, 1, 0, 0);
      else setDateParts(y + 1, cron.month.sorted[0], 1, 0, 0);
      continue;
    }
    const day = getD(), dow = getDow();
    if (!dayMatches(day, dow)) {
      const dim = daysInMonth(y, mo, utc);
      if (day < dim) setDateParts(y, mo, day + 1, 0, 0);
      else setDateParts(y, mo + 1, 1, 0, 0);
      continue;
    }
    const h = getH();
    if (!cron.hour.values.has(h)) {
      const nextH = cron.hour.sorted.find(v => v > h);
      if (nextH !== undefined) setDateParts(y, mo, day, nextH, cron.minute.sorted[0]);
      else setDateParts(y, mo, day + 1, 0, 0);
      continue;
    }
    const min = getMin();
    if (!cron.minute.values.has(min)) {
      const nextMin = cron.minute.sorted.find(v => v > min);
      if (nextMin !== undefined) setDateParts(y, mo, day, h, nextMin);
      else setDateParts(y, mo, day, h + 1, 0);
      continue;
    }
    const ts = d.getTime();
    if (ts >= earliestMs) return ts;
    setDateParts(y, mo, day, h, min + 1);
  }
  throw Error('No matching cron occurrence found within ' + maxYears + ' years for: ' + cron.expression);
}

function nextCronSeries(expression, count = 5, opts = {}) {
  need(Number.isSafeInteger(count) && count >= 1 && count <= 50, 'count must be 1..50.');
  const cron = parseCron(expression);
  const out = [];
  let cursor = opts.from ?? Date.now();
  let minDelay = opts.minDelaySeconds ?? 30;
  for (let i = 0; i < count; i++) {
    const next = nextCronTime(cron, {...opts, from: cursor, minDelaySeconds: minDelay});
    out.push(next);
    cursor = next + 1000;
    minDelay = 0;
  }
  return out;
}

function delaySecondsFromCron(expression, opts = {}) {
  const from = opts.from ?? Date.now();
  const next = nextCronTime(expression, opts);
  return Math.max(opts.minDelaySeconds ?? 30, Math.ceil((next - from) / 1000));
}

// ---- 2. Self-Calling / External Durable Event Emitter -----------------------------------------------------
function emitEvent({dir = getDefaultDir(), id = crypto.randomUUID(), source, type = 'external.event', exitCode = null, message = '', at} = {}) {
  need(IDENTITY_RE.test(source || ''), 'A stable event source identifier is required.');
  need(IDENTITY_RE.test(type || ''), 'A stable event type identifier is required.');
  const event = normalizeDurableEvent({id, source, type, exitCode, at: at || new Date().toISOString(), message});
  const written = writeDurableEvent(dir, event);
  return {...written, event};
}

// ---- 3. Unwrapped External Process / PID Observer (No Wrapper Needed) -------------------------------------
function watchPidExit({pid, source, dir = getDefaultDir(), eventId = null, type = 'program.exit', timeoutMs = 0, pollMs = 250, signal = null, emit = true} = {}) {
  need(Number.isSafeInteger(pid) && pid > 0, 'A positive integer PID is required.');
  need(IDENTITY_RE.test(source || ''), 'A stable source identifier is required.');
  const id = eventId || ('pid-' + pid + '-' + crypto.randomUUID());

  if (process.platform === 'win32') {
    return new Promise((resolve, reject) => {
      const psScript = [
        '$ErrorActionPreference = "Stop"',
        '$targetPid = ' + pid,
        '$timeoutMs = ' + Math.max(0, Number(timeoutMs) || 0),
        'try {',
        '  $p = [System.Diagnostics.Process]::GetProcessById($targetPid)',
        '  $null = $p.Handle',
        '} catch {',
        '  Write-Output (ConvertTo-Json -Compress @{found=$false; exited=$true; timedOut=$false; exitCode=$null; message="Process was not running or inaccessible at attach time."})',
        '  exit 0',
        '}',
        '$sw = [System.Diagnostics.Stopwatch]::StartNew()',
        '$done = if ($timeoutMs -gt 0) { $p.WaitForExit($timeoutMs) } else { $p.WaitForExit(); $true }',
        'if (-not $done) {',
        '  Write-Output (ConvertTo-Json -Compress @{found=$true; exited=$false; timedOut=$true; exitCode=$null; message="Timed out waiting for PID to exit."})',
        '  exit 0',
        '}',
        '$code = $null',
        'try { $code = [int]$p.ExitCode } catch { $code = $null }',
        'Write-Output (ConvertTo-Json -Compress @{found=$true; exited=$true; timedOut=$false; exitCode=$code; elapsedMs=[int]$sw.ElapsedMilliseconds; message=("Observed external PID " + $targetPid + " exit.")})'
      ].join('\n');

      const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psScript], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stdout = '', stderr = '', aborted = false;
      const onAbort = () => { aborted = true; try { child.kill(); } catch {} };
      if (signal) {
        if (signal.aborted) { onAbort(); return reject(Error('Aborted.')); }
        signal.addEventListener('abort', onAbort, {once: true});
      }
      child.stdout.on('data', d => { stdout += d.toString('utf8'); });
      child.stderr.on('data', d => { stderr += d.toString('utf8'); });
      child.once('error', err => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      });
      child.once('close', () => {
        signal?.removeEventListener('abort', onAbort);
        if (aborted) return reject(Error('Aborted.'));
        let info = null;
        try { info = JSON.parse(stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) || '{}'); }
        catch { return reject(Error('Failed to parse process observer output: ' + text(stderr || stdout, 300))); }
        if (info.timedOut) return resolve({pid, timedOut: true, recorded: false, info});
        const exitCode = Number.isInteger(info.exitCode) ? info.exitCode : null;
        const event = normalizeDurableEvent({
          id,
          source,
          type,
          exitCode,
          at: new Date().toISOString(),
          message: text((info.message || 'Observed process exit.') + (info.elapsedMs !== undefined ? ' elapsed_ms=' + info.elapsedMs : ''), 2000)
        });
        if (!emit) return resolve({pid, exitCode, alreadyExited: !info.found, recorded: false, event});
        try {
          writeDurableEvent(dir, event);
          resolve({pid, exitCode, alreadyExited: !info.found, recorded: true, event});
        } catch (err) {
          resolve({pid, exitCode, alreadyExited: !info.found, recorded: false, error: err.message, event});
        }
      });
    });
  }

  // POSIX fallback: detects exit via kill(pid, 0); cannot read non-child exit code without ptrace/pidfd.
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const alive = () => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
    const finish = (alreadyExited) => {
      const event = normalizeDurableEvent({id, source, type, exitCode: null, at: new Date().toISOString(), message: alreadyExited ? 'Process was not running at attach time.' : 'Observed external PID ' + pid + ' exit.'});
      if (emit) writeDurableEvent(dir, event);
      resolve({pid, exitCode: null, alreadyExited, recorded: emit, event});
    };
    if (!alive()) return finish(true);
    const t = setInterval(() => {
      if (signal?.aborted) { clearInterval(t); return reject(Error('Aborted.')); }
      if (timeoutMs > 0 && Date.now() - start >= timeoutMs) { clearInterval(t); return resolve({pid, timedOut: true, recorded: false}); }
      if (!alive()) { clearInterval(t); finish(false); }
    }, Math.max(50, pollMs));
    t.unref?.();
  });
}

function listProcessesByName(name) {
  const wanted = String(name || '').trim().toLowerCase();
  need(wanted.length > 0 && !/[\0\r\n"']/.test(wanted), 'Valid process executable name is required.');
  const target = process.platform === 'win32' && !wanted.endsWith('.exe') ? wanted + '.exe' : wanted;
  return new Promise((resolve, reject) => {
    if (process.platform === 'win32') {
      execFile('tasklist.exe', ['/FO', 'CSV', '/NH', '/FI', 'IMAGENAME eq ' + target], {windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024}, (err, stdout) => {
        if (err) return reject(err);
        const pids = new Set();
        for (const line of String(stdout || '').split(/\r?\n/)) {
          const m = /^"([^"]+)","(\d+)"/.exec(line.trim());
          if (m && m[1].toLowerCase() === target) pids.add(Number(m[2]));
        }
        resolve(pids);
      });
    } else {
      execFile('ps', ['-eo', 'pid=,comm='], {timeout: 10000}, (err, stdout) => {
        if (err) return reject(err);
        const pids = new Set();
        for (const line of String(stdout || '').split(/\r?\n/)) {
          const m = /^\s*(\d+)\s+(.+)$/.exec(line);
          if (m && m[2].trim().toLowerCase() === wanted) pids.add(Number(m[1]));
        }
        resolve(pids);
      });
    }
  });
}

function createProcessNameWatcher({name, source, dir = getDefaultDir(), mode = 'exit', pollMs = 2000, unref = true, listFn = listProcessesByName, onEvent = null, signal = null} = {}) {
  need(IDENTITY_RE.test(source || ''), 'A stable source identifier is required.');
  need(['exit', 'start', 'both'].includes(mode), 'mode must be exit, start, or both.');
  let known = null, timer = null, busy = false, closed = false;
  async function poll() {
    if (closed || busy || signal?.aborted) return [];
    busy = true;
    const emitted = [];
    try {
      const current = await listFn(name);
      if (known === null) { known = new Set(current); return emitted; }
      if (mode === 'start' || mode === 'both') {
        for (const pid of current) {
          if (!known.has(pid)) {
            const r = emitEvent({dir, source, type: 'external.event', message: 'Process started: ' + name + ' (pid=' + pid + ')'});
            emitted.push(r.event); onEvent?.(r.event);
          }
        }
      }
      if (mode === 'exit' || mode === 'both') {
        for (const pid of known) {
          if (!current.has(pid)) {
            const r = emitEvent({dir, source, type: 'program.exit', exitCode: null, message: 'Process exited: ' + name + ' (pid=' + pid + ')'});
            emitted.push(r.event); onEvent?.(r.event);
          }
        }
      }
      known = new Set(current);
      return emitted;
    } finally { busy = false; }
  }
  function start() {
    if (timer || closed) return;
    poll().catch(() => {});
    timer = setInterval(() => { poll().catch(() => {}); }, Math.max(100, pollMs));
    if (unref) timer.unref?.();
    signal?.addEventListener('abort', stop, {once: true});
  }
  function stop() { closed = true; if (timer) { clearInterval(timer); timer = null; } }
  return {poll, start, stop};
}

// ---- 4. Non-Cron Alternatives: File-Pattern / JSON-Predicate, HTTP-Transition, Directory-Drop -------------
function getJsonPath(obj, dotted) {
  let cur = obj;
  for (const seg of String(dotted).split('.')) {
    if (cur == null || typeof cur !== 'object' || !Object.hasOwn(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function createFileMatchWatcher({file, source, dir = getDefaultDir(), regex = null, jsonKey = null, jsonEquals = undefined, type = 'external.event', pollMs = 1000, unref = true, fromEnd = false, onEvent = null, signal = null} = {}) {
  need(typeof file === 'string' && path.isAbsolute(file) && !/[\0\r\n]/.test(file), 'An absolute file path is required.');
  need(IDENTITY_RE.test(source || ''), 'A stable source identifier is required.');
  need(regex !== null || jsonKey !== null, 'Specify either regex or jsonKey.');
  const compiled = regex ? (regex instanceof RegExp ? regex : new RegExp(String(regex))) : null;
  let offset = 0, lastJsonKeyHash = null, timer = null, closed = false;
  if (fromEnd && compiled) {
    try { offset = fs.statSync(file).size; } catch { offset = 0; }
  }

  function poll() {
    if (closed || signal?.aborted) return null;
    let stat;
    try { stat = fs.statSync(file); } catch { return null; }
    if (jsonKey !== null) {
      let parsed;
      try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
      const val = getJsonPath(parsed, jsonKey);
      const matched = jsonEquals === undefined ? Boolean(val) : String(val) === String(jsonEquals);
      const digest = crypto.createHash('sha256').update(JSON.stringify({matched, val})).digest('hex');
      if (!matched || digest === lastJsonKeyHash) {
        if (!matched) lastJsonKeyHash = null;
        return null;
      }
      lastJsonKeyHash = digest;
      const r = emitEvent({dir, source, type, message: 'JSON predicate matched in ' + path.basename(file) + ': ' + jsonKey + '=' + JSON.stringify(val)});
      onEvent?.(r.event);
      return r.event;
    }
    if (stat.size < offset) offset = 0; // file truncated/rotated
    if (stat.size === offset) return null;
    const fd = fs.openSync(file, 'r');
    let chunk = '';
    try {
      const len = Math.min(stat.size - offset, 256 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, offset);
      offset += len;
      chunk = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
    const m = compiled.exec(chunk);
    if (!m) return null;
    const r = emitEvent({dir, source, type, message: 'Pattern matched in ' + path.basename(file) + ': ' + text(m[0], 400)});
    onEvent?.(r.event);
    return r.event;
  }
  function start() {
    if (timer || closed) return;
    poll();
    timer = setInterval(() => { try { poll(); } catch {} }, Math.max(100, pollMs));
    if (unref) timer.unref?.();
    signal?.addEventListener('abort', stop, {once: true});
  }
  function stop() { closed = true; if (timer) { clearInterval(timer); timer = null; } }
  return {poll, start, stop};
}

function probeHttp(url, {timeoutMs = 4000, headers = {}} = {}) {
  return new Promise(resolve => {
    let parsed;
    try { parsed = new URL(url); } catch (e) { return resolve({ok: false, status: null, error: e.message, bodyHash: null}); }
    const lib = parsed.protocol === 'https:' ? https : http;
    const req = lib.request(parsed, {method: 'GET', timeout: timeoutMs, headers}, res => {
      const hash = crypto.createHash('sha256');
      let size = 0;
      res.on('data', d => { size += d.length; if (size <= 262144) hash.update(d); });
      res.on('end', () => resolve({ok: res.statusCode >= 200 && res.statusCode < 400, status: res.statusCode, error: null, bodyHash: hash.digest('hex').slice(0, 16)}));
    });
    req.on('timeout', () => req.destroy(Error('timeout')));
    req.on('error', err => resolve({ok: false, status: null, error: text(err.message, 200), bodyHash: null}));
    req.end();
  });
}

function createHttpTransitionWatcher({url, source, dir = getDefaultDir(), type = 'external.event', intervalMs = 5000, timeoutMs = 4000, unref = true, watchBodyHash = false, emitInitial = false, headers = {}, onEvent = null, signal = null} = {}) {
  need(typeof url === 'string' && /^https?:\/\//i.test(url), 'An http:// or https:// URL is required.');
  need(IDENTITY_RE.test(source || ''), 'A stable source identifier is required.');
  let previous = null, timer = null, busy = false, closed = false;

  async function poll() {
    if (closed || busy || signal?.aborted) return null;
    busy = true;
    try {
      const state = await probeHttp(url, {timeoutMs, headers});
      const sig = JSON.stringify({ok: state.ok, status: state.status, ...(watchBodyHash ? {bodyHash: state.bodyHash} : {})});
      if (previous === null) {
        previous = sig;
        if (!emitInitial) return null;
        const r = emitEvent({dir, source, type, message: 'HTTP initial state for ' + url + ': status=' + state.status + ' ok=' + state.ok + (state.error ? ' error=' + state.error : '')});
        onEvent?.(r.event);
        return r.event;
      }
      if (sig === previous) return null;
      const old = previous;
      previous = sig;
      const r = emitEvent({dir, source, type, message: 'HTTP transition on ' + url + ': ' + old + ' -> ' + sig + (state.error ? ' error=' + state.error : '')});
      onEvent?.(r.event);
      return r.event;
    } finally { busy = false; }
  }
  function start() {
    if (timer || closed) return;
    poll().catch(() => {});
    timer = setInterval(() => { poll().catch(() => {}); }, Math.max(250, intervalMs));
    if (unref) timer.unref?.();
    signal?.addEventListener('abort', stop, {once: true});
  }
  function stop() { closed = true; if (timer) { clearInterval(timer); timer = null; } }
  return {poll, start, stop};
}

function createDirectoryDropWatcher({directory, source, dir = getDefaultDir(), pattern = null, type = 'external.event', pollMs = 1000, settleMs = 500, unref = true, onEvent = null, signal = null} = {}) {
  need(typeof directory === 'string' && path.isAbsolute(directory) && !/[\0\r\n]/.test(directory), 'An absolute directory path is required.');
  need(IDENTITY_RE.test(source || ''), 'A stable source identifier is required.');
  const re = pattern ? (pattern instanceof RegExp ? pattern : new RegExp(String(pattern))) : null;
  const known = new Set();
  const pending = new Map(); // name -> {size, mtimeMs, since}
  try { for (const name of fs.readdirSync(directory)) known.add(name); } catch {}
  let timer = null, closed = false;

  function poll(now = Date.now()) {
    if (closed || signal?.aborted) return [];
    let entries;
    try { entries = fs.readdirSync(directory); } catch { return []; }
    const emitted = [];
    for (const name of entries) {
      if (known.has(name)) continue;
      if (re && !re.test(name)) { known.add(name); continue; }
      const full = path.join(directory, name);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isFile()) { known.add(name); continue; }
      const prev = pending.get(name);
      if (!prev || prev.size !== st.size || prev.mtimeMs !== st.mtimeMs) {
        pending.set(name, {size: st.size, mtimeMs: st.mtimeMs, since: now});
        continue;
      }
      if (now - prev.since >= settleMs) {
        pending.delete(name);
        known.add(name);
        const r = emitEvent({dir, source, type, message: 'New file settled in ' + directory + ': ' + name + ' (' + st.size + ' bytes)'});
        emitted.push(r.event);
        onEvent?.(r.event);
      }
    }
    return emitted;
  }
  function start() {
    if (timer || closed) return;
    timer = setInterval(() => { try { poll(); } catch {} }, Math.max(100, pollMs));
    if (unref) timer.unref?.();
    signal?.addEventListener('abort', stop, {once: true});
  }
  function stop() { closed = true; if (timer) { clearInterval(timer); timer = null; } }
  return {poll, start, stop};
}

// ---- 5. Merge-ready Tool Schemas for Optional PersistentAutonomy Integration ------------------------------
const CRON_SCHEDULE_TOOL = {
  type: 'function',
  function: {
    name: 'dory_cron',
    description: 'Compute or register a 5-field cron schedule (e.g. "*/15 * * * *", "0 9 * * 1-5", "@hourly", "@daily") with UTC or local timezone.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['cron'],
      properties: {
        cron: {type: 'string'},
        tz: {type: 'string', enum: ['local', 'UTC']},
        count: {type: 'integer', minimum: 1, maximum: 20}
      }
    }
  }
};

const EMIT_EVENT_TOOL = {
  type: 'function',
  function: {
    name: 'dory_emit_event',
    description: 'Emit a durable self-calling or chained event into the persistent Dory inbox so matching dory_trigger rules wake follow-up tasks.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['source'],
      properties: {
        id: {type: 'string'},
        source: {type: 'string'},
        type: {type: 'string', enum: ['external.event', 'program.exit', 'file.changed']},
        exit_code: {type: 'integer'},
        message: {type: 'string'}
      }
    }
  }
};

// ---- 6. CLI Entrypoint ------------------------------------------------------------------------------------
function argVal(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}
async function main(argv = process.argv.slice(2)) {
  const cmd = argv[0];
  if (cmd === 'cron-next') {
    const expr = argv[1];
    const tz = argVal(argv, '--tz') || 'local';
    const count = Number(argVal(argv, '--count') || 3);
    const times = nextCronSeries(expr, count, {tz});
    console.log(JSON.stringify({expression: expr, tz, next: times.map(t => new Date(t).toISOString())}, null, 2));
    return 0;
  }
  if (cmd === 'emit') {
    const source = argVal(argv, '--source');
    const type = argVal(argv, '--type') || 'external.event';
    const id = argVal(argv, '--id') || crypto.randomUUID();
    const rawCode = argVal(argv, '--exit-code');
    const exitCode = rawCode !== undefined ? Number(rawCode) : null;
    const message = argVal(argv, '--message') || '';
    const dir = argVal(argv, '--dir') || getDefaultDir();
    const res = emitEvent({dir, id, source, type, exitCode, message});
    console.log(JSON.stringify(res));
    return 0;
  }
  if (cmd === 'watch-pid') {
    const pid = Number(argVal(argv, '--pid'));
    const source = argVal(argv, '--source');
    const dir = argVal(argv, '--dir') || getDefaultDir();
    const timeoutMs = Number(argVal(argv, '--timeout-ms') || 0);
    const res = await watchPidExit({pid, source, dir, timeoutMs});
    console.log(JSON.stringify(res));
    return res.timedOut ? 124 : 0;
  }
  if (cmd === 'watch-process') {
    const name = argVal(argv, '--name');
    const source = argVal(argv, '--source');
    const mode = argVal(argv, '--mode') || 'exit';
    const pollMs = Number(argVal(argv, '--poll-ms') || 2000);
    const dir = argVal(argv, '--dir') || getDefaultDir();
    const w = createProcessNameWatcher({name, source, mode, pollMs, dir, unref: false, onEvent: e => console.log(JSON.stringify(e))});
    w.start();
    await new Promise(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
    w.stop();
    return 0;
  }
  if (cmd === 'watch-file') {
    const file = argVal(argv, '--file');
    const source = argVal(argv, '--source');
    const regex = argVal(argv, '--regex') || null;
    const jsonKey = argVal(argv, '--json-key') || null;
    const jsonEquals = argVal(argv, '--json-eq');
    const pollMs = Number(argVal(argv, '--poll-ms') || 1000);
    const dir = argVal(argv, '--dir') || getDefaultDir();
    const w = createFileMatchWatcher({file, source, regex, jsonKey, jsonEquals, pollMs, dir, unref: false, fromEnd: argv.includes('--from-end'), onEvent: e => console.log(JSON.stringify(e))});
    w.start();
    await new Promise(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
    w.stop();
    return 0;
  }
  if (cmd === 'watch-http') {
    const url = argVal(argv, '--url');
    const source = argVal(argv, '--source');
    const intervalMs = Number(argVal(argv, '--interval-ms') || 5000);
    const dir = argVal(argv, '--dir') || getDefaultDir();
    const w = createHttpTransitionWatcher({url, source, intervalMs, dir, unref: false, watchBodyHash: argv.includes('--watch-body'), emitInitial: argv.includes('--emit-initial'), onEvent: e => console.log(JSON.stringify(e))});
    w.start();
    await new Promise(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
    w.stop();
    return 0;
  }
  if (cmd === 'watch-dir') {
    const directory = argVal(argv, '--directory');
    const source = argVal(argv, '--source');
    const pattern = argVal(argv, '--pattern') || null;
    const pollMs = Number(argVal(argv, '--poll-ms') || 1000);
    const settleMs = Number(argVal(argv, '--settle-ms') || 500);
    const dir = argVal(argv, '--dir') || getDefaultDir();
    const w = createDirectoryDropWatcher({directory, source, pattern, pollMs, settleMs, dir, unref: false, onEvent: e => console.log(JSON.stringify(e))});
    w.start();
    await new Promise(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
    w.stop();
    return 0;
  }
  console.error('Usage: node autonomy-extensions.cjs <cron-next|emit|watch-pid|watch-process|watch-file|watch-http|watch-dir> [options]');
  return 2;
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }).catch(err => { console.error(err.message); process.exitCode = 1; });
}

module.exports = {
  CRON_PRESETS,
  parseCron,
  nextCronTime,
  nextCronSeries,
  delaySecondsFromCron,
  emitEvent,
  watchPidExit,
  listProcessesByName,
  createProcessNameWatcher,
  createFileMatchWatcher,
  probeHttp,
  createHttpTransitionWatcher,
  createDirectoryDropWatcher,
  CRON_SCHEDULE_TOOL,
  EMIT_EVENT_TOOL
};
