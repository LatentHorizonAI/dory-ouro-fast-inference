'use strict';
// Headless, zero-popup resilient SSH tunnel supervisor from MSI laptop to Jetson AGX Orin 64GB.
// Prefers Wi-Fi (JETSON_WIFI_HOST) with automatic USB fallback (192.168.55.1).
// Always owns loopback 127.0.0.1:8082 -> Jetson 127.0.0.1:8080 (and also 127.0.0.1:8080 if free).
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const SSH_EXE = 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';
const KEY_FILE = process.env.JETSON_SSH_KEY || path.join(os.homedir(), '.ssh', 'jetson_ed25519');
const TARGETS = [
  {name: 'wifi', host: process.env.JETSON_WIFI_HOST || '192.168.55.1', alias: '192.168.55.1'},
  {name: 'usb', host: '192.168.55.1', alias: '192.168.55.1'},
];
const USER = process.env.JETSON_SSH_USER || 'jetson';
const PRIMARY_PORT = 8082;
const COMPAT_PORT = 8080;
const MUTEX_PORT = 18482;
const STATUS_FILE = path.join(__dirname, 'jetson-tunnel-status.json');

let stopping = false;
const workers = new Map();

function writeStatus(extra = {}) {
  try {
    const snap = {
      pid: process.pid,
      updatedAt: new Date().toISOString(),
      tunnels: Object.fromEntries([...workers.entries()].map(([p, w]) => [String(p), {
        target: w.target?.name || null,
        host: w.target?.host || null,
        pid: w.child?.pid || null,
        healthy: Boolean(w.healthy),
        since: w.since || null,
        lastCheck: w.lastCheck || null,
      }])),
      ...extra,
    };
    fs.writeFileSync(STATUS_FILE, JSON.stringify(snap, null, 2) + '\n', 'utf8');
  } catch {}
}

function tcpProbe(host, port, timeoutMs = 2000) {
  return new Promise(resolve => {
    const sock = net.createConnection({host, port});
    let done = false;
    const finish = ok => { if (!done) { done = true; try { sock.destroy(); } catch {} resolve(ok); } };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

async function pickTarget() {
  for (const t of TARGETS) {
    if (await tcpProbe(t.host, 22, 2200)) return t;
  }
  return TARGETS[0];
}

async function checkHealth(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, {signal: AbortSignal.timeout(4000)});
    const ok = r.ok;
    try { await r.body?.cancel(); } catch {}
    return ok;
  } catch {
    return false;
  }
}

function startTunnel(localPort) {
  const state = {child: null, target: null, healthy: false, since: null, lastCheck: null, fails: 0};
  workers.set(localPort, state);

  const launch = async () => {
    if (stopping) return;
    // For compat port 8080, skip if another user tunnel is already serving healthy Jetson on 8080
    if (localPort === COMPAT_PORT && await tcpProbe('127.0.0.1', localPort, 800)) {
      state.healthy = await checkHealth(localPort);
      state.target = {name: 'external', host: '127.0.0.1'};
      state.lastCheck = new Date().toISOString();
      writeStatus();
      setTimeout(launch, 15000).unref();
      return;
    }
    const target = await pickTarget();
    if (stopping) return;
    const args = [
      '-NT',
      '-i', KEY_FILE,
      '-o', 'BatchMode=yes',
      '-o', 'IdentitiesOnly=yes',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'ConnectTimeout=8',
      '-o', 'StrictHostKeyChecking=yes',
      '-o', 'HostKeyAlias=' + target.alias,
      '-L', `127.0.0.1:${localPort}:127.0.0.1:8080`,
      `${USER}@${target.host}`,
    ];
    const child = spawn(SSH_EXE, args, {windowsHide: true, stdio: 'ignore', shell: false});
    state.child = child;
    state.target = target;
    state.since = new Date().toISOString();
    state.fails = 0;
    writeStatus();
    child.once('exit', () => {
      if (state.child === child) {
        state.child = null;
        state.healthy = false;
        writeStatus();
      }
      if (!stopping) setTimeout(launch, 4000).unref();
    });
  };

  launch();

  setInterval(async () => {
    if (stopping || !state.child) return;
    const ok = await checkHealth(localPort);
    state.healthy = ok;
    state.lastCheck = new Date().toISOString();
    if (ok) {
      state.fails = 0;
      // If currently on USB, check if Wi-Fi came back and switch gracefully on primary port
      if (state.target?.name === 'usb' && localPort === PRIMARY_PORT) {
        if (await tcpProbe(TARGETS[0].host, 22, 1500)) {
          try { state.child.kill(); } catch {}
        }
      }
    } else {
      state.fails++;
      if (state.fails >= 3) {
        state.fails = 0;
        try { state.child.kill(); } catch {}
      }
    }
    writeStatus();
  }, 20000).unref();
}

const mutex = net.createServer(c => c.destroy());
mutex.once('error', e => {
  if (e.code === 'EADDRINUSE') process.exit(0); // already running
  process.exit(1);
});
mutex.listen({host: '127.0.0.1', port: MUTEX_PORT, exclusive: true}, () => {
  startTunnel(PRIMARY_PORT);
  startTunnel(COMPAT_PORT);
  writeStatus({started: true});
});

function shutdown() {
  stopping = true;
  for (const [, w] of workers) {
    try { w.child?.kill(); } catch {}
  }
  try { mutex.close(); } catch {}
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
