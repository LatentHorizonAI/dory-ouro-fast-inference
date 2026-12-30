'use strict';
// Dory Chat hot-reload supervisor (Scott's request, 2026-12-27).
// Runs the app as a worker child and restarts it when a backend file changes. It first checks that the new files
// load, waits until Dory is idle, shuts the worker down over IPC (engine.shutdown), then stops any llama-server the
// old worker left behind (exact PID, name checked), so a restart never leaves a second model loaded.
// Frontend files need no restart: open pages poll /version and reload themselves (hotreload.js).
const {fork, execFile, execFileSync} = require('node:child_process'), fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const FRONTEND = new Set(['chat.js', 'pictures.js', 'format.js', 'queue.js', 'html-artifacts.js', 'hotreload.js', 'renderer.js', 'chat-search.js', 'chat-history.js', 'dory-workers.js', 'persistent-autonomy.js']);

function supervise({script, args = [], port, host = '127.0.0.1', ignore = [], idleExit = 75}) {
  const dir = path.dirname(script);
  const skip = new Set(['hot-supervisor.cjs', ...ignore]);
  let child = null, restarting = false, queued = false, timer = null, quitting = false, crashes = 0;
  const log = (...a) => console.log(new Date().toISOString(), '[supervisor]', ...a);
  function start() {
    const me = fork(script, args, {cwd: dir, env: {...process.env, DORY_WORKER: '1', DORY_PORT: String(port)}, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc']});
    const began = Date.now();
    child = me;
    log('worker started', me.pid);
    me.on('error', e => log('worker error', e.message));
    me.on('exit', code => {
      log('worker exited', me.pid, code);
      if (child === me) child = null;
      if (restarting || quitting) return;
      // Nobody has the app open any more. The desktop icon starts it again.
      if (code === idleExit) return process.exit(0);
      stopLeftovers(me.pid);
      crashes = Date.now() - began > 60000 ? 1 : crashes + 1;
      setTimeout(() => { if (!child && !quitting && !restarting) start(); }, Math.min(60000, 1500 * 2 ** (crashes - 1)));
    });
  }
  function request(method, p, headers = {}, body) {
    return new Promise((resolve, reject) => {
      const r = http.request({host, port, path: p, method, headers: {host: host + ':' + port, ...headers}, timeout: 3000}, s => {
        let b = ''; s.on('data', d => { b += d; }); s.on('end', () => resolve({status: s.statusCode, body: b}));
      });
      r.on('error', reject); r.on('timeout', () => r.destroy(new Error('timeout'))); r.end(body);
    });
  }
  let silent = 0;
  async function idle() {
    try {
      const page = await request('GET', '/');
      const key = (page.body.match(/name="session" content="([0-9a-f]+)"/) || [])[1];
      if (!key) return true;
      const home = 'http://' + host + ':' + port;
      const r = await request('POST', '/alive', {origin: home, 'x-dory': key, 'content-type': 'application/json'}, '{}');
      silent = 0;
      return !(r.status === 200 && r.body === 'busy');
    // No answer is not the same as idle: a busy app can be slow to answer.
    } catch (e) { return e.code === 'ECONNREFUSED' || ++silent > 60; }
  }
  function stopLeftovers(pid) {
    if (process.platform !== 'win32') return;
    try {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process -Filter "ParentProcessId=' + Number(pid) + '" | Where-Object { $_.Name -eq "llama-server.exe" -or ($_.Name -eq "python.exe" -and $_.CommandLine -match "ouro-server\\.py") } | ForEach-Object { $_.ProcessId }'],
        {windowsHide: true, encoding: 'utf8', timeout: 20000});
      for (const lp of out.split(/\s+/).filter(Boolean).map(Number).filter(Number.isSafeInteger)) { try { process.kill(lp); log('stopped leftover llama-server', lp); } catch {} }
    } catch {}
  }
  // Load the new files in a separate process first. A half-copied or broken file must not take the app down.
  function loads() {
    const {DORY_WORKER, ...env} = process.env;
    return new Promise(resolve => execFile(process.execPath, ['-e', 'require(' + JSON.stringify(script) + ');process.exit(0)'], {cwd: dir, env, windowsHide: true, timeout: 30000},
      (e, out, err) => { if (e) log('new files do not load yet, keeping the running version:', String(err || e.message).trim().split('\n').slice(0, 6).join(' | ').slice(0, 600)); resolve(!e); }));
  }
  async function restart(reason) {
    if (restarting) { queued = true; return; }
    restarting = true;
    log('restart wanted:', reason);
    if (await loads()) {
      // However long Dory works, the restart waits until the reply is finished.
      silent = 0;
      while (child && !quitting && !(await idle())) await new Promise(r => setTimeout(r, 1000));
      const old = child;
      if (old) {
        const pid = old.pid, gone = new Promise(r => old.once('exit', r));
        try { old.send({cmd: 'shutdown'}); } catch {}
        const force = setTimeout(() => { try { old.kill(); } catch {} }, 20000);
        await gone; clearTimeout(force);
        stopLeftovers(pid);
      }
      if (!quitting) start();
    }
    restarting = false;
    if (queued) { queued = false; restart('queued change'); }
    else if (!child && !quitting) start();
  }
  // Windows also reports a file that was only read. Size and write time tell whether it changed.
  const stamp = name => { try { const s = fs.statSync(path.join(dir, name)); return s.size + '/' + s.mtimeMs; } catch { return ''; } };
  const stamps = new Map(fs.readdirSync(dir).map(name => [name, stamp(name)]));
  fs.watch(dir, (event, name) => {
    if (!name || !/\.(cjs|js)$/.test(name) || FRONTEND.has(name) || skip.has(name)) return;
    const now = stamp(name);
    if ((stamps.get(name) || '') === now) return;
    stamps.set(name, now);
    clearTimeout(timer); timer = setTimeout(() => restart('changed ' + name), 1200);
  });
  function quit() {
    quitting = true;
    if (!child) return process.exit(0);
    child.once('exit', () => process.exit(0));
    try { child.send({cmd: 'shutdown'}); } catch {}
    setTimeout(() => process.exit(0), 8000).unref();
  }
  process.on('SIGTERM', quit); process.on('SIGINT', quit);
  start();
}
module.exports = {supervise};
