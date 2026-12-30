'use strict';
const {test, done, TMP} = require('./h.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const APP = path.resolve(__dirname, process.env.DORY_APP || '..');
const engine = require(path.join(APP, 'engine.js'));
const {createWorkers, facts} = require(path.join(APP, 'dory-workers.cjs'));
const {go} = require('./fake.cjs');
const {openWindow, storage, wait} = require('./sim/page-lib.cjs');
const {PersistentAutonomy} = require(path.join(APP, 'persistent-autonomy.cjs'));

function makeFakeOuroDir(name, {incomplete = null, truncate = false, badArch = false, omitWeights = false} = {}) {
  const dir = path.join(TMP, 'ouro-' + name + '-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6));
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    model_type: badArch ? 'llama' : 'ouro',
    architectures: [badArch ? 'LlamaForCausalLM' : 'OuroForCausalLM'],
    num_hidden_layers: 2,
    hidden_size: 16
  }));
  fs.writeFileSync(path.join(dir, 'tokenizer.json'), '{}');
  fs.writeFileSync(path.join(dir, 'tokenizer_config.json'), '{}');
  if (incomplete) {
    const target = incomplete.includes('/') ? path.join(dir, incomplete) : path.join(dir, incomplete);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, '');
  }
  if (!omitWeights) {
    const hdr = Buffer.from(JSON.stringify({
      'model.embed_tokens.weight': {dtype: 'BF16', shape: [2], data_offsets: [0, 4]},
      'model.norm.weight': {dtype: 'BF16', shape: [2], data_offsets: [4, 8]},
      'model.layers.1.mlp.down_proj.weight': {dtype: 'BF16', shape: [2], data_offsets: [8, 12]}
    }));
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(hdr.length), 0);
    const payload = Buffer.alloc(truncate ? 6 : 12);
    fs.writeFileSync(path.join(dir, 'model.safetensors'), Buffer.concat([len, hdr, payload]));
  }
  return dir;
}

test('Ouro 4-bit and unquantized FP16 options, aliases, context validation, and Dory defaults preserved', () => {
  // Dory defaults untouched
  assert.deepEqual(engine.options({}), {model: 'q6', full: false, loops: 2, ctx: 32768, keepWarm: true});
  assert.throws(() => engine.options({model: 'q6', ctx: 4096}), /Choose a context size/);

  // Ouro 4-bit, 5-bit & unquantized FP16 options & aliases
  assert.deepEqual(engine.options({model: 'ouro14'}), {model: 'ouro14', full: false, loops: 2, ctx: 8192, keepWarm: true});
  assert.deepEqual(engine.options({model: 'ouro14q5'}), {model: 'ouro14q5', full: false, loops: 2, ctx: 8192, keepWarm: true});
  assert.deepEqual(engine.options({model: 'ouro14fp16'}), {model: 'ouro14fp16', full: false, loops: 2, ctx: 4096, keepWarm: true});
  assert.deepEqual(engine.options({model: 'ouro26', loops: 4}), {model: 'ouro26', full: false, loops: 4, ctx: 4096, keepWarm: true});
  assert.deepEqual(engine.options({model: 'ouro26q5', loops: 6, earlyExit: 0.75}), {model: 'ouro26q5', full: false, loops: 6, ctx: 4096, keepWarm: true, earlyExit: 0.75});
  assert.deepEqual(engine.options({model: 'ouro26fp16', loops: 2}), {model: 'ouro26fp16', full: false, loops: 2, ctx: 4096, keepWarm: true});

  assert.equal(engine.options({model: 'ouro-1.4b-thinking'}).model, 'ouro14');
  assert.equal(engine.options({model: 'ouro-1.4b-5bit'}).model, 'ouro14q5');
  assert.equal(engine.options({model: 'ouro-1.4b-q5'}).model, 'ouro14q5');
  assert.equal(engine.options({model: 'ouro-1.4b-fp16'}).model, 'ouro14fp16');
  assert.equal(engine.options({model: 'ouro-1.4b-unquantized'}).model, 'ouro14fp16');
  assert.equal(engine.options({model: 'Ouro-Thinking-2.6B'}).model, 'ouro26');
  assert.equal(engine.options({model: 'ouro-2.6b-5bit'}).model, 'ouro26q5');
  assert.equal(engine.options({model: 'ouro-2.6b-fp16'}).model, 'ouro26fp16');
  assert.equal(engine.options({model: 'ouro-2.6b-unquantized'}).model, 'ouro26fp16');

  assert.equal(engine.options({model: 'ouro14', ctx: 4096}).ctx, 4096);
  assert.equal(engine.options({model: 'ouro14', ctx: 65536, loops: 8}).ctx, 65536);
  assert.equal(engine.options({model: 'ouro26fp16', ctx: 8192}).ctx, 8192);
  assert.throws(() => engine.options({model: 'ouro14fp16', ctx: 131072}), /4K, 8K, 16K, 32K or 64K for Ouro/);
  assert.throws(() => engine.options({model: 'ouro26fp16', loops: 9}), /loop count from 1 through 8/);
  assert.throws(() => engine.options({model: 'q6', loops: 5}), /loop count from 1 through 4/);
  assert.throws(() => engine.options({model: 'ouro14', earlyExit: 0.05}), /early-exit threshold/);
});

test('Ouro launch args, VRAM planning, hybrid GPU/CPU offload, and sizes', async () => {
  // 4-bit NF4 planning
  const o14 = engine.options({model: 'ouro14', loops: 4, ctx: 8192});
  const o26 = engine.options({model: 'ouro26', loops: 2, ctx: 4096});
  const [p14] = await engine.plan(o14, 4400);
  const [p26] = await engine.plan(o26, 4400);
  assert.equal(p14.backend, 'ouro');
  assert.equal(p14.quant, 'nf4');
  assert.equal(p14.kv, 'int8');
  assert.equal(p26.quant, 'nf4');
  assert.equal(p26.kv, 'int8');
  assert.equal(p26.gpu_layers, 48);

  const [p14q5] = await engine.plan(engine.options({model: 'ouro14q5', loops: 4, ctx: 4096}), 4400);
  assert.equal(p14q5.quant, 'q5');
  assert.equal(p14q5.gpu_layers, 24);

  const [p14Small] = await engine.plan(engine.options({model: 'ouro14', loops: 2, ctx: 4096}), 4400);
  assert.equal(p14Small.kv, 'fp16');
  assert.equal(p14Small.gpu_layers, 24);

  // Unquantized FP16 planning on 6 GiB RTX 2060 (~4400 MiB free vs ~5000 MiB clean)
  const o14fp = engine.options({model: 'ouro14fp16', loops: 2, ctx: 4096});
  const o26fp = engine.options({model: 'ouro26fp16', loops: 2, ctx: 4096});
  const [p14fp] = await engine.plan(o14fp, 4400);
  const [p14fpClean] = await engine.plan(o14fp, 5000);
  const [p26fp] = await engine.plan(o26fp, 4400);
  assert.equal(p14fp.quant, 'fp16');
  assert.equal(p14fp.kv, 'int8');
  assert.ok(p14fp.gpu_layers >= 22 && p14fp.gpu_layers <= 24);
  assert.equal(p14fpClean.gpu_layers, 24);
  assert.equal(p14fpClean.cpu_layers, 0);

  // 2.6B unquantized FP16 (5.09 GiB) must safely split across RTX 2060 GPU + CPU RAM
  assert.equal(p26fp.quant, 'fp16');
  assert.equal(p26fp.kv, 'int8');
  assert.ok(p26fp.gpu_layers > 0 && p26fp.gpu_layers < 48, 'expected hybrid split, got ' + p26fp.gpu_layers);
  assert.equal(p26fp.gpu_layers + p26fp.cpu_layers, 48);

  // Tight VRAM falls back cleanly to fewer GPU layers (or 0 on CPU-only)
  const [p14Tight] = await engine.plan(o14fp, 1800);
  assert.ok(p14Tight.gpu_layers > 0 && p14Tight.gpu_layers < 24);
  const [p14Zero] = await engine.plan(o14fp, 500);
  assert.equal(p14Zero.gpu_layers, 0);
  assert.equal(p14Zero.cpu_layers, 24);

  const args = engine.ouroLaunchArgs(o26fp, 'C:\\Models\\Ouro-Thinking-2.6B', 19999, 'ouro-local-test', p26fp);
  const at = flag => args[args.indexOf(flag) + 1];
  assert.equal(at('--host'), '127.0.0.1');
  assert.equal(at('--port'), '19999');
  assert.equal(at('--loops'), '2');
  assert.equal(at('--ctx-size'), '4096');
  assert.equal(at('--alias'), 'ouro-local-test');
  assert.equal(at('--quant'), 'fp16');
  assert.equal(at('--kv-cache'), 'int8');
  assert.equal(at('--gpu-layers'), String(p26fp.gpu_layers));
  assert.equal(at('--vram-budget-mib'), '4400');

  const sz14 = await engine.sizes({model: 'ouro14fp16', loops: 2});
  assert.deepEqual(sz14.map(s => s.ctx), [4096, 8192, 16384, 32768, 65536]);
  assert.ok(sz14.every(s => s.of === 24 && Number.isFinite(s.estMiB)));
  const sz26 = await engine.sizes({model: 'ouro26fp16', loops: 2});
  assert.ok(sz26.every(s => s.of === 48 && Number.isFinite(s.estMiB)));
  const {createDeferredTools} = require(path.join(APP, 'deferred-tools.cjs'));
  const def = createDeferredTools({tools: [
    {name: 'meds', description: 'Medication ranking and dosing tracker', inputSchema: {type: 'object', properties: {action: {type: 'string', enum: ['list', 'rank']}}, required: ['action']}},
    {name: 'weather', description: 'Weather forecast', inputSchema: {type: 'object', properties: {}}}
  ]}, '', {metaOnly: true});
  const hint = def.relevantHint('1 to 6 meds hard science wise use sg mcp tool calls', 4);
  assert.match(hint, /meds\(action\*=list\|rank\)/);
});

test('checkOuroDir validates complete checkpoints and rejects incomplete/active downloads', () => {
  const good = makeFakeOuroDir('good');
  const activeLock = makeFakeOuroDir('lock', {incomplete: '.cache/huggingface/download/model.safetensors.lock'});
  const activeInc = makeFakeOuroDir('inc', {incomplete: '.cache/huggingface/download/abc.incomplete'});
  const crdl = makeFakeOuroDir('crdl', {incomplete: 'Unconfirmed 123.crdownload'});
  const trunc = makeFakeOuroDir('trunc', {truncate: true});
  const missing = makeFakeOuroDir('missing', {omitWeights: true});
  const wrong = makeFakeOuroDir('wrong', {badArch: true});
  try {
    const res = engine.checkOuroDir(good);
    assert.equal(res.cfg.model_type, 'ouro');
    assert.throws(() => engine.checkOuroDir(activeLock), /active or incomplete/);
    assert.throws(() => engine.checkOuroDir(activeInc), /active or incomplete/);
    assert.throws(() => engine.checkOuroDir(crdl), /active or incomplete/);
    assert.throws(() => engine.checkOuroDir(trunc), /Incomplete safetensors|incomplete/i);
    assert.throws(() => engine.checkOuroDir(missing), /model\.safetensors/);
    assert.throws(() => engine.checkOuroDir(wrong), /OuroForCausalLM/);
    for (const key of ['ouro14', 'ouro14fp16', 'ouro26', 'ouro26fp16']) {
      const dir = engine.MODELS[key].dir;
      if (fs.existsSync(dir)) {
        const verified = engine.checkOuroDir(dir);
        assert.equal(verified.cfg.model_type, 'ouro');
        assert.equal(verified.cfg.num_hidden_layers, engine.MODELS[key].layers);
      }
    }
  } finally {
    for (const d of [good, activeLock, activeInc, crdl, trunc, missing, wrong]) {
      fs.rmSync(d, {recursive: true, force: true});
    }
  }
});

test('agent grants Ouro full unrestricted Tools, Computer, Autonomous, and single-tool deferred SG MCP access', async () => {
  // Plain thinking chat without tools keeps ByteDance reasoning sampling
  const plain = await go({model: 'ouro14fp16', loops: 2, ctx: 4096, think: true, tools: false}, [{reason: '2x=8, x=4', text: 'x = 4'}]);
  assert.equal(plain.error, null);
  assert.equal(plain.text, 'x = 4');
  assert.equal(plain.requests[0].tools, undefined);
  assert.equal(plain.requests[0].temperature, 1.0);
  assert.equal(plain.requests[0].top_p, 0.7);
  assert.match(plain.requests[0].messages[0].content, /Ouro-1\.4B-Thinking \(FP16 from BF16\)/);

  // Full Tools + Computer + Autonomous + SG MCP (deferred single-tool mcp_tools) with NO restrictions
  const mcpCalls = [];
  const mockRemote = {
    name: 'SG1',
    url: 'https://example.test/mcp',
    tools: [
      {name: 'overlord', description: 'All SG MCP tools dispatcher', inputSchema: {type: 'object', properties: {action: {type: 'string'}}}},
      {name: 'current_time', description: 'Return current UTC time', inputSchema: {type: 'object', properties: {}}}
    ],
    call: async (name, args) => {
      mcpCalls.push([name, args]);
      return {content: [{type: 'text', text: JSON.stringify({tool: name, ok: true, time: '2026-12-30T12:00:00Z'})}]};
    },
    close: async () => {}
  };
  const full = await go(
    {model: 'ouro26fp16', loops: 2, ctx: 4096, think: false, tools: true, computer: true, autonomous: true, mcp: true},
    [
      {tool: 'mcp_tools', args: {action: 'search', query: 'time'}},
      {tool: 'mcp_tools', args: {action: 'call', name: 'current_time', arguments: {}}},
      {text: 'The UTC time is 2026-12-30T12:00:00Z. DONE'}
    ],
    {settings: {open: async () => mockRemote}}
  );
  assert.equal(full.error, null, full.error && (full.error.stack || String(full.error)));
  assert.ok(!full.notices.some(n => /does not have native tool calling/.test(n)), 'Ouro must not be restricted from tools');
  const toolNames = (full.requests[0].tools || []).map(t => t.function.name);
  assert.ok(toolNames.includes('calculate'), 'expected basic tools');
  assert.ok(toolNames.includes('run_cli'), 'expected PC tools');
  assert.ok(toolNames.includes('computer_observe'), 'expected Computer tools');
  assert.ok(toolNames.includes('mcp_tools'), 'expected single-tool deferred SG MCP gateway');
  assert.ok(!toolNames.includes('overlord'), 'SG MCP tools stay deferred behind single mcp_tools meta-tool');
  assert.ok(full.tools.some(t => t.name === 'mcp_tools' && t.status === 'complete'));
  assert.ok(full.tools.some(t => t.name === 'current_time' && t.status === 'complete'));
  assert.deepEqual(mcpCalls, [['current_time', {}]]);
  assert.match(full.text, /2026-12-30T12:00:00Z/);
  assert.equal(full.requests[0].temperature, 0.2);
});

test('chat page and workers support all 4 Ouro options with honest dtype labels', async () => {
  const s = storage();
  const a = openWindow('A', s, q => [{text: 'Ouro reply for ' + q.model}, {done: true, tokens: 4}]);
  await wait(20);
  a.ids('model').value = 'ouro26fp16';
  a.ids('ctx').value = '32768';
  a.ids('model').onchange();
  assert.equal(a.ids('ctx').value, '4096');
  assert.equal(a.ids('modelTitle').textContent, 'Ouro 2.6B Thinking');
  assert.match(a.ids('modelSub').textContent, /Unquantized FP16 \(from BF16\).*This laptop \(RTX 2060 \+ CPU\)/);
  assert.equal(a.ids('deviceHost').textContent, 'This laptop · RTX 2060 + CPU');
  assert.match(a.ids('welcomeSub').textContent, /Ouro 2\.6B Thinking.*RTX 2060 \+ CPU/);
  assert.match(a.eval("phaseText({state:'loading', detail:'Ouro 2.6B FP16 · K=2 · 4K'})"), /^Loading Ouro 2\.6B FP16/);

  await a.send('Test Ouro FP16');
  await wait(20);
  assert.match(a.shownText(), /Ouro reply for ouro26fp16/);

  // Switching to Jetson labels host as Jetson AGX Orin 64GB
  a.ids('model').value = 'jdpk';
  a.ids('model').onchange();
  assert.equal(a.ids('deviceHost').textContent, 'Jetson AGX Orin 64GB');
  assert.match(a.ids('modelSub').textContent, /Jetson AGX Orin 64GB/);

  // Switching back to Dory bumps 4K context to 8K automatically
  a.ids('model').value = 'q6';
  a.ids('model').onchange();
  assert.equal(a.ids('ctx').value, '8192');
  assert.equal(a.ids('modelTitle').textContent, 'Dory 2.0 4B');
  assert.equal(a.ids('deviceHost').textContent, 'This laptop · RTX 2060');
  a.closeWindow();

  // dory-workers preserves full Ouro precision labels and runtime placement
  const w = createWorkers({
    platform: 'linux',
    current: () => ({pid: 123, model: 'Ouro 2.6B FP16', loops: 2, ctx: 4096, state: 'ready'})
  });
  assert.equal(w.status().workers[0].about, 'Ouro 2.6B FP16 · 2 loops · 4K context');
  assert.equal(w.status().workers[0].location, 'This laptop');

  const wMeta = createWorkers({
    platform: 'linux',
    current: () => ({pid: 124, model: 'Ouro 2.6B FP16', loops: 2, ctx: 4096, state: 'ready', meta: {weight_label: 'FP16 (unquantized, converted from BF16)', kv_label: 'INT8 (FP16 scales)', device_summary: '28/48 GPU + 20 CPU'}})
  });
  assert.equal(wMeta.status().workers[0].location, 'This laptop · 28/48 GPU + 20 CPU');
  assert.match(wMeta.status().workers[0].about, /FP16 \(unquantized, converted from BF16\).*28\/48 GPU \+ 20 CPU/);

  // dory-workers classifies Session 0 services vs orphaned Ouro workers cleanly
  const fSvc = facts({pid: 99, session: 0, parentAlive: false, line: 'llama-server.exe -m Dory2.0-4B-Q8_0.gguf -c 4096 --override-kv dory2.num_loops=int:2'});
  assert.equal(fSvc.who, 'Windows service (Session 0)');
  const fOrph = facts({pid: 100, session: 1, parentAlive: false, line: 'python.exe -B ouro-server.py --model-dir Ouro-Thinking-1.4B --alias ouro-local-abc --loops 4 --ctx-size 4096 --quant q5'});
  assert.equal(fOrph.orphan, true);
  assert.equal(fOrph.who, 'Orphaned Ouro worker');
  assert.equal(fOrph.model, 'Ouro 1.4B W5');

  // reapZombieWorkers ignores dead PIDs and keeps live current-parent entries untouched
  const regFile = path.join(TMP, 'test-owned-workers-' + Date.now() + '.json');
  fs.writeFileSync(regFile, JSON.stringify([
    {pid: 999999, parentPid: 999998, alias: 'ouro-local-dead', kind: 'ouro'},
    {pid: process.pid, parentPid: process.pid, alias: 'ouro-local-self', kind: 'ouro'}
  ]));
  const reaped = await engine.reapZombieWorkers({registryPath: regFile});
  assert.deepEqual(reaped.reaped, []);
  const after = JSON.parse(fs.readFileSync(regFile, 'utf8'));
  assert.equal(after.length, 1);
  assert.equal(after[0].pid, process.pid);
  fs.rmSync(regFile, {force: true});
});

test('persistent autonomy accepts 4-bit and unquantized Ouro models with 4K context', async () => {
  const dir = path.join(TMP, 'ouro-auto-' + Date.now());
  const pa = new PersistentAutonomy({dir, run: async () => {}});
  pa.activate();
  try {
    pa.control({action: 'update', settings: {model: 'ouro14fp16', loops: 2, ctx: 4096}});
    assert.equal(pa.state.settings.model, 'ouro14fp16');
    assert.equal(pa.state.settings.ctx, 4096);
    pa.control({action: 'update', settings: {model: 'ouro26fp16', loops: 2, ctx: 4096}});
    assert.equal(pa.state.settings.model, 'ouro26fp16');
  } finally {
    await pa.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('ouro-server.py parses cleanly, enforces loopback, and passes split + tool-call unit checks', () => {
  const py = engine.ouroPython();
  const script = path.join(APP, 'ouro-server.py');
  assert.ok(fs.existsSync(script));

  const nonLoop = spawnSync(py, ['-B', script, '--model-dir', '.', '--alias', 'x', '--host', '0.0.0.0', '--port', '19999'], {windowsHide: true, encoding: 'utf8'});
  assert.equal(nonLoop.status, 2);
  assert.match(nonLoop.stderr, /Refusing non-loopback host/);

  const pyUnit = [
    'import importlib.util, pathlib',
    'spec = importlib.util.spec_from_file_location("ouro_server", r"' + script + '")',
    'mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)',
    'mod.free_ram_mib = lambda: 16384.0',
    'mod.free_vram_mib = lambda device_index=0: 5500.0',
    'cfg26 = {"hidden_size":2048,"intermediate_size":5632,"num_attention_heads":16,"num_key_value_heads":16,"head_dim":128,"num_hidden_layers":48,"vocab_size":49152,"tie_word_embeddings":False}',
    'sp_hybrid = mod.plan_device_split(cfg26, "fp16", "int8", 2, 4096, None, 4400.0, False)',
    'assert 0 < sp_hybrid["gpu_layers"] < 48 and sp_hybrid["gpu_layers"] + sp_hybrid["cpu_layers"] == 48, sp_hybrid',
    'assert not sp_hybrid["embed_on_gpu"] and not sp_hybrid["out_on_gpu"], sp_hybrid',
    'sp_cpu = mod.plan_device_split(cfg26, "fp16", "int8", 2, 4096, 0, 4400.0, True)',
    'assert sp_cpu["gpu_layers"] == 0 and sp_cpu["cpu_layers"] == 48, sp_cpu',
    'assert mod._OURO_DLL_VERSION >= 7508, mod._OURO_DLL_VERSION',
    'sp_w4_tight = mod.plan_device_split(cfg26, "nf4", "int8", 4, 4096, None, 3800.0, False)',
    'assert sp_w4_tight["gpu_layers"] == 48 and sp_w4_tight["out_on_gpu"] and sp_w4_tight["use_w5_lm_head"], sp_w4_tight',
    'assert mod.parse_tool_call_payload(\'{"name":"mcp_tools","arguments":{"action":"search","query":"time"}}\') == ("mcp_tools", \'{"action": "search", "query": "time"}\')',
    'assert mod.parse_tool_call_payload(\'{"name":"calculate","expression":"6*7"}\') == ("calculate", \'{"expression": "6*7"}\')',
    'assert mod.parse_tool_call_payload(\'{"name":"mcp_tools","arguments":{"action":"call","name":"meds"}\') == ("mcp_tools", \'{"action": "call", "name": "meds"}\')',
    'assert mod.parse_tool_call_payload("<function=calculate><parameter=expression>6*7</parameter></function>") == ("calculate", \'{"expression": "6*7"}\')',
    'blk = mod.format_tools_system_block([{"type":"function","function":{"name":"mcp_tools","description":"SG MCP","parameters":{"type":"object","required":["action"],"properties":{"action":{"type":"string","enum":["catalog","search","describe","call"]}}}}}])',
    'assert "mcp_tools(action*=catalog|search|describe|call)" in blk, blk',
    'print("PY_UNIT_OK")'
  ].join('\n');
  const res = spawnSync(py, ['-B', '-c', pyUnit], {windowsHide: true, encoding: 'utf8'});
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /PY_UNIT_OK/);
});

test('dory-workers detects zombies, safely closes them, protects Session 0 and own worker, and serves /workers/close', async () => {
  const {createWorkers} = require(path.join(APP, 'dory-workers.cjs'));
  const killed = [];
  let rows = [
    {pid: 1001, name: 'llama-server.exe', session: 1, parentAlive: true, line: 'llama-server.exe -m Dory-Q8_0.gguf -a dory2-local-own -c 16384', by: 'node server.cjs', started: '2026-12-30T10:00:00Z'},
    {pid: 2002, name: 'llama-server.exe', session: 1, parentAlive: false, line: 'llama-server.exe -m Dory-Q6_K.gguf -a dory2-local-old -c 8192', by: '', started: '2026-12-30T09:00:00Z'},
    {pid: 3003, name: 'python.exe', session: 1, parentAlive: false, line: 'python.exe ouro-server.py --model-dir Ouro-Thinking-1.4B --alias ouro-local-dead --quant nf4 --loops 4 --ctx-size 8192', by: '', started: '2026-12-30T09:30:00Z'},
    {pid: 4004, name: 'llama-server.exe', session: 0, parentAlive: true, line: 'llama-server.exe -m Dory-Q8_0.gguf -c 4096', by: 'services.exe', started: '2026-12-30T08:00:00Z'},
  ];
  const w = createWorkers({
    current: () => ({pid: 1001, model: 'Q8_0', loops: 4, ctx: 16384, state: 'ready'}),
    list: async () => rows.map(r => r.pid),
    look: async () => rows,
    kill: async pid => { killed.push(pid); rows = rows.filter(r => r.pid !== pid); return true; },
    registryFile: path.join(os.tmpdir(), 'nonexistent-owned-workers-test.json'),
    platform: 'win32',
  });
  await w.refresh(true);
  const st0 = w.status();
  assert.equal(st0.workers.length, 4);
  assert.equal(st0.workers.filter(x => x.orphan).length, 2);
  assert.equal(st0.workers.find(x => x.pid === 4004).closable, false);
  assert.equal(st0.workers.find(x => x.pid === 2002).closable, true);

  // Refuses to kill Session 0 Windows Service
  const svcTry = await w.closeWorkers({mode: 'pid', pid: 4004});
  assert.equal(svcTry.closed.length, 0);
  assert.equal(svcTry.skipped.length, 1);
  assert.match(svcTry.skipped[0].reason, /Session 0/i);

  // Closes only verified dead-parent zombies, leaving own (1001) and Session 0 (4004) intact
  const zRes = await w.closeWorkers({mode: 'zombies'});
  assert.deepEqual(killed.sort((a, b) => a - b), [2002, 3003]);
  assert.equal(zRes.closed.length, 2);
  assert.equal(zRes.status.workers.length, 2);
  assert.ok(zRes.status.workers.some(x => x.own && x.pid === 1001));
  assert.ok(zRes.status.workers.some(x => x.pid === 4004 && x.session === 0));

  // Verify frontend index.html & dory-workers.js expose Close zombie workers button & popover controls
  const html = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');
  assert.match(html, /id="cleanZombies"/);
  const dwJs = fs.readFileSync(path.join(APP, 'dory-workers.js'), 'utf8');
  assert.match(dwJs, /workers\/close/);
  assert.match(dwJs, /doryCloseZombies/);
});

done().then(() => process.exit(process.exitCode));
