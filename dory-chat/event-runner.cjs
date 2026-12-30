'use strict';
// Run an explicitly selected program without a shell. Record its real exit code
// durably even when Dory is stopped; Dory drains the inbox on its next start.
const {spawn} = require('node:child_process');
const crypto = require('node:crypto');
const {defaultDir, writeEvent} = require('./persistent-autonomy.cjs');
function runProgram({command, args = [], source, dir = defaultDir(), eventId = crypto.randomUUID(), cwd} = {}) {
  if (!command || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(source || '')) throw Error('An exact program and stable source name are required.');
  return new Promise(resolve => {
    const child = spawn(command, args, {cwd, shell: false, windowsHide: true, stdio: 'inherit'});
    let spawnError = null;
    child.once('error', error => { spawnError = error; });
    child.once('close', (code, signal) => {
      const exitCode = Number.isInteger(code) ? code : spawnError ? 127 : null;
      const event = {id: eventId, source, type: 'program.exit', exitCode, at: new Date().toISOString(), message: spawnError ? spawnError.message : signal ? 'Program ended on signal ' + signal : 'Program completed.'};
      try { writeEvent(dir, event); resolve({event, exitCode: exitCode ?? 1, recorded: true}); }
      catch (error) { resolve({event, exitCode: exitCode ?? 1, recorded: false, error: error.message}); }
    });
  });
}
if (require.main === module) {
  const args = process.argv.slice(2), at = args.indexOf('--');
  const get = name => { const i = args.indexOf(name); return i >= 0 && i + 1 < at ? args[i + 1] : undefined; };
  if (at < 0 || !args[at + 1] || !get('--source')) { console.error('Usage: node event-runner.cjs --source build [--dir state-directory] -- program arguments'); process.exitCode = 2; }
  else runProgram({source: get('--source'), dir: get('--dir') || defaultDir(), command: args[at + 1], args: args.slice(at + 2)}).then(result => { if (!result.recorded) console.error('Dory event was not recorded: ' + result.error); process.exitCode = result.exitCode; });
}
module.exports = {runProgram};
