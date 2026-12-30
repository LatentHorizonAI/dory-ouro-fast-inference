'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {spawn, spawnSync} = require('node:child_process');
const {PersistentAutonomy} = require('../persistent-autonomy.cjs');
const ext = require('../autonomy-extensions.cjs');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dory-ext-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

test('cron parser handles 5-field expressions, ranges, steps, named days/months, presets and UTC rollovers', () => {
  const base = Date.UTC(2026, 11, 29, 1, 2, 10); // Tue 2026-12-29 01:02:10 UTC
  assert.equal(new Date(ext.nextCronTime('*/15 * * * *', {from: base, tz: 'UTC'})).toISOString(), '2026-12-29T01:15:00.000Z');
  assert.equal(new Date(ext.nextCronTime('@hourly', {from: base, tz: 'UTC'})).toISOString(), '2026-12-29T02:00:00.000Z');
  assert.equal(new Date(ext.nextCronTime('@daily', {from: base, tz: 'UTC'})).toISOString(), '2026-12-30T00:00:00.000Z');
  assert.equal(new Date(ext.nextCronTime('0 9 * * mon-fri', {from: base, tz: 'UTC'})).toISOString(), '2026-12-29T09:00:00.000Z');
  // Sunday = 7 normalized to 0
  assert.equal(new Date(ext.nextCronTime('30 6 * * 7', {from: base, tz: 'UTC'})).toISOString(), '2027-01-03T06:30:00.000Z');
  // Year rollover into Jan
  assert.equal(new Date(ext.nextCronTime('0 0 1 jan *', {from: base, tz: 'UTC'})).toISOString(), '2027-01-01T00:00:00.000Z');
  // Leap day Feb 29 -> 2028
  assert.equal(new Date(ext.nextCronTime('0 12 29 feb *', {from: base, tz: 'UTC'})).toISOString(), '2028-02-29T12:00:00.000Z');
  // Vixie OR semantics when both dom and dow restricted: Dec 30 is Wed; "0 0 31 * wed" hits Dec 30 first
  assert.equal(new Date(ext.nextCronTime('0 0 31 * wed', {from: base, tz: 'UTC'})).toISOString(), '2026-12-30T00:00:00.000Z');
  // Series of 3 occurrences
  const series = ext.nextCronSeries('@every_5m', 3, {from: base, tz: 'UTC'});
  assert.deepEqual(series.map(t => new Date(t).toISOString()), ['2026-12-29T01:05:00.000Z', '2026-12-29T01:10:00.000Z', '2026-12-29T01:15:00.000Z']);
  // Minimum 30s guard skips a minute boundary only 10s away
  const nearBoundary = Date.UTC(2026, 11, 29, 1, 4, 50);
  assert.equal(new Date(ext.nextCronTime('*/5 * * * *', {from: nearBoundary, tz: 'UTC', minDelaySeconds: 30})).toISOString(), '2026-12-29T01:10:00.000Z');
  assert.ok(ext.delaySecondsFromCron('*/5 * * * *', {from: nearBoundary, tz: 'UTC'}) >= 30);
});

test('cron parser rejects malformed, out-of-range, and reversed expressions', () => {
  for (const bad of ['', '* * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '* * * * 8', '*/0 * * * *', '10-5 * * * *', 'abc * * * *']) {
    assert.throws(() => ext.parseCron(bad));
  }
});

test('unwrapped watchPidExit captures real exit codes 0, 7 and 42 from external subprocesses and wakes PersistentAutonomy', async t => {
  const dir = tmpDir(t);
  let now = Date.now();
  const worker = new PersistentAutonomy({dir, run: async () => {}, clock: () => now});
  t.after(() => worker.close());
  worker.activate();
  worker.trigger({action: 'add', title: 'React only to exit code 7', source: 'unwrapped-build', type: 'program.exit', exit_codes: [7]});

  for (const code of [0, 7, 42]) {
    // Spawn an independent child without event-runner.cjs wrapper
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(' + code + '), 1500)'], {windowsHide: true, stdio: 'ignore'});
    const obs = await ext.watchPidExit({pid: child.pid, source: 'unwrapped-build', dir, eventId: 'unwrapped-' + code});
    assert.equal(obs.recorded, true);
    if (process.platform === 'win32') assert.equal(obs.exitCode, code);
  }
  await worker.tick();
  if (process.platform === 'win32') {
    const summary = worker.state.recentEvents.map(e => [e.exitCode, e.matched]).sort((a, b) => a[0] - b[0]);
    assert.deepEqual(summary, [[0, 0], [7, 1], [42, 0]]);
    assert.equal(worker.state.tasks.length, 1);
    assert.equal(worker.state.tasks[0].title, 'React only to exit code 7');
  }
});

test('process name watcher detects start and exit transitions without wrappers', async t => {
  const dir = tmpDir(t);
  const snapshots = [new Set([100]), new Set([100, 200]), new Set([200])];
  let idx = 0;
  const watcher = ext.createProcessNameWatcher({
    name: 'worker.exe',
    source: 'proc-watch',
    dir,
    mode: 'both',
    listFn: async () => snapshots[Math.min(idx++, snapshots.length - 1)]
  });
  assert.equal((await watcher.poll()).length, 0); // initial baseline
  const started = await watcher.poll();
  assert.equal(started.length, 1);
  assert.equal(started[0].type, 'external.event');
  assert.match(started[0].message, /pid=200/);
  const exited = await watcher.poll();
  assert.equal(exited.length, 1);
  assert.equal(exited[0].type, 'program.exit');
  assert.match(exited[0].message, /pid=100/);
});

test('file.match watcher fires only on regex or JSON predicate match and ignores noisy writes', async t => {
  const dir = tmpDir(t);
  const logFile = path.join(dir, 'build.log');
  fs.writeFileSync(logFile, 'starting build...\n');
  const logWatcher = ext.createFileMatchWatcher({file: logFile, source: 'build-log', dir, regex: /BUILD_(FAILED|PASSED)/});
  assert.equal(logWatcher.poll(), null);
  fs.appendFileSync(logFile, 'compiling object 1/10\n');
  assert.equal(logWatcher.poll(), null);
  fs.appendFileSync(logFile, 'done: BUILD_PASSED\n');
  const hit = logWatcher.poll();
  assert.ok(hit);
  assert.match(hit.message, /BUILD_PASSED/);
  assert.equal(logWatcher.poll(), null); // no duplicate spam

  const statusFile = path.join(dir, 'download.json');
  fs.writeFileSync(statusFile, JSON.stringify({job: {phase: 'downloading'}}));
  const jsonWatcher = ext.createFileMatchWatcher({file: statusFile, source: 'dl-json', dir, jsonKey: 'job.phase', jsonEquals: 'complete'});
  assert.equal(jsonWatcher.poll(), null);
  fs.writeFileSync(statusFile, JSON.stringify({job: {phase: 'complete'}}));
  const jhit = jsonWatcher.poll();
  assert.ok(jhit);
  assert.match(jhit.message, /job\.phase="complete"/);
  assert.equal(jsonWatcher.poll(), null); // idempotent while unchanged
});

test('http.change watcher fires only on real status or body transitions and wakes PersistentAutonomy', async t => {
  const dir = tmpDir(t);
  let statusCode = 200, body = 'healthy-v1';
  const server = http.createServer((req, res) => { res.statusCode = statusCode; res.end(body); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/health';

  const watcher = ext.createHttpTransitionWatcher({url, source: 'hosted-dory', dir, watchBodyHash: true});
  assert.equal(await watcher.poll(), null); // baseline
  assert.equal(await watcher.poll(), null); // unchanged
  statusCode = 503; body = 'down';
  const down = await watcher.poll();
  assert.ok(down);
  assert.match(down.message, /503/);
  assert.equal(await watcher.poll(), null); // stays down, no spam
  statusCode = 200; body = 'healthy-v2';
  const up = await watcher.poll();
  assert.ok(up);
  assert.match(up.message, /200/);

  const worker = new PersistentAutonomy({dir, run: async () => {}});
  t.after(() => worker.close());
  worker.activate();
  worker.trigger({action: 'add', title: 'Inspect hosted Dory transition', source: 'hosted-dory', type: 'external.event'});
  await worker.tick();
  assert.equal(worker.state.recentEvents.length, 2);
  assert.equal(worker.state.tasks.length, 1);
});

test('directory drop watcher waits until new files settle before emitting event', t => {
  const dir = tmpDir(t);
  const dropDir = path.join(dir, 'drops');
  fs.mkdirSync(dropDir);
  fs.writeFileSync(path.join(dropDir, 'existing.txt'), 'old');
  const watcher = ext.createDirectoryDropWatcher({directory: dropDir, source: 'drop-folder', dir, pattern: /\.gguf$/, settleMs: 400});
  assert.equal(watcher.poll(1000).length, 0);
  fs.writeFileSync(path.join(dropDir, 'ignore.tmp'), 'abc');
  fs.writeFileSync(path.join(dropDir, 'model.gguf'), 'part1');
  assert.equal(watcher.poll(1100).length, 0); // first seen, not settled
  fs.appendFileSync(path.join(dropDir, 'model.gguf'), 'part2');
  assert.equal(watcher.poll(1300).length, 0); // still growing
  const settled = watcher.poll(1800);
  assert.equal(settled.length, 1);
  assert.match(settled[0].message, /model\.gguf/);
  assert.equal(watcher.poll(2500).length, 0); // not repeated
});

test('CLI emit and cron-next work cleanly and feed PersistentAutonomy inbox', async t => {
  const dir = tmpDir(t);
  const cli = path.resolve(__dirname, '../autonomy-extensions.cjs');
  const cronRes = spawnSync(process.execPath, [cli, 'cron-next', '*/10 * * * *', '--tz', 'UTC', '--count', '2'], {encoding: 'utf8', windowsHide: true});
  assert.equal(cronRes.status, 0, cronRes.stderr);
  assert.equal(JSON.parse(cronRes.stdout).next.length, 2);

  const emitRes = spawnSync(process.execPath, [cli, 'emit', '--dir', dir, '--source', 'self-chain', '--type', 'external.event', '--id', 'chain-001', '--message', 'Step 1 verified; start Step 2'], {encoding: 'utf8', windowsHide: true});
  assert.equal(emitRes.status, 0, emitRes.stderr);
  assert.equal(JSON.parse(emitRes.stdout).queued, true);

  const worker = new PersistentAutonomy({dir, run: async () => {}});
  t.after(() => worker.close());
  worker.activate();
  worker.trigger({action: 'add', title: 'Run chained Step 2', source: 'self-chain', type: 'external.event'});
  await worker.tick();
  assert.equal(worker.state.tasks.length, 1);
  assert.match(worker.state.tasks[0].prompt, /Step 1 verified/);
});

test('requiring autonomy-extensions does not eagerly load persistent-autonomy (circular-require safe)', () => {
  const modPath = path.resolve(__dirname, '../autonomy-extensions.cjs');
  const script = [
    'const ext = require(' + JSON.stringify(modPath) + ');',
    'const loaded = Object.keys(require.cache).some(k => k.toLowerCase().endsWith("persistent-autonomy.cjs"));',
    'const next = ext.nextCronTime("*/5 * * * *", {from: Date.UTC(2026,11,29,1,0,0), tz: "UTC"});',
    'console.log(JSON.stringify({loaded, iso: new Date(next).toISOString()}));'
  ].join('\n');
  const r = spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', windowsHide: true});
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim());
  assert.equal(out.loaded, false);
  assert.equal(out.iso, '2026-12-29T01:05:00.000Z');
});

test('CLI watch-file stays alive until terminated and writes matched event to inbox', async t => {
  const dir = tmpDir(t);
  const logFile = path.join(dir, 'live.log');
  fs.writeFileSync(logFile, 'boot\n');
  const cli = path.resolve(__dirname, '../autonomy-extensions.cjs');
  const child = spawn(process.execPath, [cli, 'watch-file', '--file', logFile, '--source', 'cli-watch', '--regex', 'READY_OK', '--poll-ms', '120', '--dir', dir], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let exitedEarly = false, stdout = '';
  child.stdout.on('data', d => { stdout += d.toString('utf8'); });
  child.once('exit', () => { exitedEarly = true; });
  t.after(() => { try { child.kill(); } catch {} });

  // Confirm CLI process remains alive (unref=false keeps event loop active)
  await new Promise(r => setTimeout(r, 450));
  assert.equal(exitedEarly, false, 'CLI watcher must stay alive until terminated');

  fs.appendFileSync(logFile, 'signal: READY_OK\n');
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !stdout.includes('READY_OK')) await new Promise(r => setTimeout(r, 80));
  assert.match(stdout, /READY_OK/);
  const inbox = path.join(dir, 'inbox');
  assert.ok(fs.readdirSync(inbox).some(f => f.endsWith('.json')));
  child.kill();
  await new Promise(r => child.once('exit', r));
});
