
'use strict';
const {test, done, freePort, TMP} = require('./h.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {createApp} = require('../server.cjs');
const engine = require('../engine.js');
const hl = require('../midchat-hotload.cjs');

function reqJson(port, method, url, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const r = http.request({agent: false, host: '127.0.0.1', port, path: url, method, headers: {host: '127.0.0.1:' + port, connection: 'close', ...headers}}, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => resolve({status: res.statusCode, text: data, json: () => JSON.parse(data)}));
    });
    r.on('error', reject);
    if (body !== null) r.write(body);
    r.end();
  });
}

test('Rattle DoryHotloadRattle.exe verifies SHA256 and passes self-test + zero-drop invariants', async () => {
  const chk = hl.verifyGateBinary();
  assert.equal(chk.ok, true, 'DoryHotloadRattle.exe SHA256 must verify on Windows');
  assert.equal(chk.sha, hl.EXPECTED_GATE_SHA256);
  const st = await hl.callRattleGate(['self-test']);
  assert.deepEqual(st, {ok: true, zero_drop: 0, q6_mode: 2, q7_mode: 2});
  for (const kind of [0, 1, 2, 3, 4, 9]) {
    for (const valOk of [0, 1]) {
      const p = await hl.callRattleGate(['plan', kind, valOk, 1, 7, 1]);
      assert.equal(p.zero_drop, 0, 'zero_drop must ALWAYS be 0 mid-chat');
      assert.equal(p.kills_stream, 0, 'kills_stream must ALWAYS be 0 mid-chat');
      assert.equal(p.preserve_gpu, 1, 'mid-chat edit must ALWAYS preserve live GPU worker');
    }
  }
});

test('engine.js unlocks pure-Rattle v5 auto mode for Q6_K, Q7_K_M, Q8_0, BF16 and honors overrides', () => {
  const prevDis = process.env.GGML_CUDA_RAF_MMVQ;
  const prevMode = process.env.GGML_CUDA_RAF_MMVQ_MODE;
  try {
    delete process.env.GGML_CUDA_RAF_MMVQ;
    delete process.env.GGML_CUDA_RAF_MMVQ_MODE;
    assert.deepEqual(engine.rafMmvqEnv({model: 'q6'}), {GGML_CUDA_RAF_MMVQ: '1', GGML_CUDA_RAF_MMVQ_MODE: 'auto'});
    assert.deepEqual(engine.rafMmvqEnv({model: 'q7'}), {GGML_CUDA_RAF_MMVQ: '1', GGML_CUDA_RAF_MMVQ_MODE: 'auto'});
    assert.deepEqual(engine.rafMmvqEnv({model: 'q8'}), {GGML_CUDA_RAF_MMVQ: '1', GGML_CUDA_RAF_MMVQ_MODE: 'auto'});
    assert.deepEqual(engine.rafMmvqEnv({model: 'q9'}), {GGML_CUDA_RAF_MMVQ: '1', GGML_CUDA_RAF_MMVQ_MODE: 'auto'});
    assert.deepEqual(engine.rafMmvqEnv({model: 'bf'}), {GGML_CUDA_RAF_MMVQ: '1', GGML_CUDA_RAF_MMVQ_MODE: 'auto', GGML_OP_OFFLOAD_MIN_BATCH: '16'});
    assert.deepEqual(engine.rafMmvqEnv({model: 'q4'}), {});
    process.env.GGML_CUDA_RAF_MMVQ_MODE = '2row';
    assert.deepEqual(engine.rafMmvqEnv({model: 'q6'}), {GGML_CUDA_RAF_MMVQ: '1', GGML_CUDA_RAF_MMVQ_MODE: '2row'});
    process.env.GGML_CUDA_RAF_MMVQ = '0';
    assert.deepEqual(engine.rafMmvqEnv({model: 'q6'}), {GGML_CUDA_RAF_MMVQ: '0'});
  } finally {
    if (prevDis === undefined) delete process.env.GGML_CUDA_RAF_MMVQ; else process.env.GGML_CUDA_RAF_MMVQ = prevDis;
    if (prevMode === undefined) delete process.env.GGML_CUDA_RAF_MMVQ_MODE; else process.env.GGML_CUDA_RAF_MMVQ_MODE = prevMode;
  }
});

test('mid-chat backend module hot-swap, broken-syntax rollback, live CSS swap, and path confinement with zero stream drop', async () => {
  const workDir = path.join(TMP, 'hotload-live-' + Date.now());
  fs.mkdirSync(workDir, {recursive: true});
  fs.writeFileSync(path.join(workDir, 'presets.cjs'), 'module.exports = { tag: "v1" };\n', 'utf8');
  fs.writeFileSync(path.join(workDir, 'style.css'), 'body { color: #111; }\n', 'utf8');

  let releaseChat;
  const chatStarted = new Promise(r => { releaseChat = r; });
  let finishChat;
  const chatGate = new Promise(r => { finishChat = r; });
  const fakeEngine = {
    current: () => ({pid: 12345, model: 'Q6_K', state: 'ready'}),
    sizes: async () => [],
    shutdown: async () => {},
    release: async () => {},
  };
  const fakeRun = async (_q, {write}) => {
    write({type: 'text', text: 'chunk-1 '});
    releaseChat();
    await chatGate;
    write({type: 'text', text: 'chunk-2-survived-hotload'});
  };

  const port = await freePort();
  const app = createApp({engine: fakeEngine, runAgent: fakeRun, hotLoad: true, hotLoadDir: workDir});
  await new Promise(r => app.listen(port, '127.0.0.1', r));
  try {
    const page = await reqJson(port, 'GET', '/');
    const key = (page.text.match(/name="session" content="([0-9a-f]{48})"/) || [])[1];
    assert.ok(key, 'session key present');
    const hdrs = {origin: 'http://127.0.0.1:' + port, 'x-dory': key, 'content-type': 'application/json'};

    // Start a live streaming chat that stays IN-FLIGHT while we edit files!
    const chatPromise = reqJson(port, 'POST', '/chat', hdrs, JSON.stringify({messages: [{role: 'user', content: 'hi'}]}));
    await chatStarted;
    assert.equal((await reqJson(port, 'POST', '/alive', hdrs, '{}')).text, 'busy');

    // 1. Live mid-chat backend module edit via POST /hotload/edit
    const modEdit = await reqJson(port, 'POST', '/hotload/edit', hdrs, JSON.stringify({
      file: 'presets.cjs',
      content: 'module.exports = { tag: "v2-hotloaded-midchat" };\n',
    }));
    assert.equal(modEdit.status, 200);
    const modRes = modEdit.json();
    assert.equal(modRes.ok, true);
    assert.equal(modRes.action, 'HOT_SWAP_MODULE');
    assert.equal(modRes.inflight, 1);
    assert.equal(modRes.preserveGpu, true);
    assert.equal(modRes.zeroDrop, true);
    assert.equal(modRes.decision.engine, 'DoryHotloadRattle.exe');
    assert.equal(modRes.gen, 2);
    assert.equal(app.hotLoader.getModule('presets.cjs').tag, 'v2-hotloaded-midchat');

    // 2. Broken syntax edit MID-CHAT: rejected cleanly, gen stays 2, disk untouched!
    const badEdit = await reqJson(port, 'POST', '/hotload/edit', hdrs, JSON.stringify({
      file: 'presets.cjs',
      content: 'module.exports = { broken {{{;\n',
    }));
    assert.equal(badEdit.status, 422);
    const badRes = badEdit.json();
    assert.equal(badRes.ok, false);
    assert.equal(badRes.written, false);
    assert.equal(badRes.action, 'KEEP_PREV_ON_ERR');
    assert.equal(badRes.gen, 2);
    assert.equal(app.hotLoader.getModule('presets.cjs').tag, 'v2-hotloaded-midchat');

    // 3. Live CSS edit MID-CHAT: injects immediately with zero reload!
    const cssEdit = await reqJson(port, 'POST', '/hotload/edit', hdrs, JSON.stringify({
      file: 'style.css',
      content: 'body { color: #222; }\n',
    }));
    assert.equal(cssEdit.status, 200);
    const cssRes = cssEdit.json();
    assert.equal(cssRes.action, 'INJECT_CSS_LIVE');
    assert.equal(cssRes.gen, 3);
    assert.equal(cssRes.cssVersion, 2);
    const cssGet = await reqJson(port, 'GET', '/style.css?v=2');
    assert.equal(cssGet.status, 200);

    // 3b. Live dory-workers.cjs hot-swap takes effect on POST /workers with zero restart!
    const wkEdit = await reqJson(port, 'POST', '/hotload/edit', hdrs, JSON.stringify({
      file: 'dory-workers.cjs',
      content: 'module.exports = { createWorkers: () => ({ status: () => ({ workers: [{ own: true, who: "HotSwappedWorker", about: "live", state: "ready" }], checked: true }) }) };\n',
    }));
    assert.equal(wkEdit.status, 200);
    assert.equal(wkEdit.json().action, 'HOT_SWAP_MODULE');
    const wkRes = (await reqJson(port, 'POST', '/workers', hdrs, '{}')).json();
    assert.equal(wkRes.workers[0].who, 'HotSwappedWorker');

    // 4. Path confinement security checks (traversal, absolute, supervisor)
    for (const evil of ['../outside.js', 'C:\\Windows\\win.ini', 'hot-supervisor.cjs', 'evil.exe']) {
      const r = await reqJson(port, 'POST', '/hotload/edit', hdrs, JSON.stringify({file: evil, content: 'x'}));
      assert.equal(r.status, 403, 'must reject ' + evil);
    }

    // 5. Complete the in-flight chat stream and verify ZERO dropped tokens!
    finishChat();
    const chatDone = await chatPromise;
    assert.equal(chatDone.status, 200);
    assert.ok(chatDone.text.includes('chunk-1 '), 'first chunk preserved');
    assert.ok(chatDone.text.includes('chunk-2-survived-hotload'), 'second chunk preserved across mid-chat hot-loads');

    // 6. Verify /hotload/status reports Rattle verified and clean drained state
    const st = (await reqJson(port, 'POST', '/hotload/status', hdrs, '{}')).json();
    assert.equal(st.rattleGate.verified, true);
    assert.equal(st.gen, 4);
    assert.equal(st.inflight, 0);
  } finally {
    app.closeAllConnections?.(); await new Promise(r => app.close(r));
    fs.rmSync(workDir, {recursive: true, force: true});
  }
});

done();
