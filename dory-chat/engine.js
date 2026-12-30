'use strict';
// Starts, stops and talks to the local model engine (llama-server). Only this module owns engine processes.
// No user-supplied text is interpreted as a launch flag.
const {spawn, execFile} = require('node:child_process');
const {promisify} = require('node:util');
const run = promisify(execFile);
const path = require('node:path'), os = require('node:os'), crypto = require('node:crypto'), fs = require('node:fs');
const {createServer} = require('node:net');
const {setTimeout: sleep} = require('node:timers/promises');
const {confirmedStop, hasExited} = require('./confirmed-stop.cjs');
const {SIZES, DEFAULT_CTX} = require('./context.cjs');

const dir = path.resolve(process.env.DORY_BIN_DIR || path.join(os.homedir(), 'AppData', 'Local', 'ScAGI', 'Dory2-LMS', 'native', 'bin'));
const exe = path.join(dir, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
const models = path.join(os.homedir(), '.lmstudio', 'models');
const OURO_SCRIPT = path.join(__dirname, 'ouro-server.py');
const OURO_SIZES = [4096, 8192, 16384, 32768, 65536];
const OURO_UI_SIZES = [4096, 8192, 16384, 32768, 65536];
const OURO_MAX_LOOPS = 8;
const OURO_INCOMPLETE = /\.(?:lock|incomplete|crdownload|partial|tmp)$/i;
function ouroPython() {
  const candidates = [
    process.env.DORY_OURO_PYTHON,
    path.join(os.homedir(), 'gemma4-ft', 'venv', 'Scripts', 'python.exe'),
    path.join(os.homedir(), 'binary-loop-hybrid', 'venv', 'Scripts', 'python.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Python312', 'python.exe')
  ].filter(Boolean);
  for (const p of candidates) if (fs.existsSync(p)) return p;
  return candidates[0] || 'python';
}
function ouroPythonLaunch() {
  const py = ouroPython();
  // On Windows, venv\Scripts\python.exe is a launcher stub that spawns a child base python.exe;
  // launching the base interpreter directly with VIRTUAL_ENV + PYTHONPATH prevents zombie children on unload.
  if (process.platform === 'win32' && py && fs.existsSync(py)) {
    const scriptsDir = path.dirname(py);
    const venvRoot = path.dirname(scriptsDir);
    const cfgPath = path.join(venvRoot, 'pyvenv.cfg');
    const sitePackages = path.join(venvRoot, 'Lib', 'site-packages');
    if (fs.existsSync(cfgPath) && fs.existsSync(sitePackages)) {
      try {
        const cfg = fs.readFileSync(cfgPath, 'utf8');
        const home = /^\s*home\s*=\s*(.+)$/im.exec(cfg)?.[1]?.trim();
        const basePy = home ? path.join(home, 'python.exe') : '';
        if (basePy && fs.existsSync(basePy)) {
          return {
            bin: basePy,
            env: {
              VIRTUAL_ENV: venvRoot,
              PYTHONPATH: sitePackages + (process.env.PYTHONPATH ? path.delimiter + process.env.PYTHONPATH : ''),
              PATH: scriptsDir + path.delimiter + (process.env.PATH || '')
            }
          };
        }
      } catch {}
    }
  }
  return {bin: py, env: {}};
}
function validateSafetensorsHeader(filePath) {
  const st = fs.statSync(filePath);
  if (!st.isFile() || st.size < 16) throw Error('Weight file is truncated or empty: ' + path.basename(filePath));
  const fd = fs.openSync(filePath, 'r');
  try {
    const lenBuf = Buffer.alloc(8);
    if (fs.readSync(fd, lenBuf, 0, 8, 0) !== 8) throw Error('Cannot read safetensors header: ' + path.basename(filePath));
    const headerLen = Number(lenBuf.readBigUInt64LE(0));
    if (!Number.isSafeInteger(headerLen) || headerLen <= 0 || headerLen > Math.min(st.size - 8, 64 * 1024 * 1024)) {
      throw Error('Invalid safetensors header in ' + path.basename(filePath));
    }
    const hdrBuf = Buffer.alloc(headerLen);
    if (fs.readSync(fd, hdrBuf, 0, headerLen, 8) !== headerLen) throw Error('Truncated safetensors header in ' + path.basename(filePath));
    const header = JSON.parse(hdrBuf.toString('utf8'));
    if (!header || typeof header !== 'object' || Array.isArray(header)) throw Error('Malformed safetensors header in ' + path.basename(filePath));
    let maxEnd = 0, count = 0;
    const dataStart = 8 + headerLen;
    for (const [k, meta] of Object.entries(header)) {
      if (k === '__metadata__') continue;
      const off = meta?.data_offsets;
      if (!Array.isArray(off) || off.length !== 2 || off[0] < 0 || off[1] < off[0] || dataStart + off[1] > st.size) {
        throw Error('Incomplete safetensors weights in ' + path.basename(filePath));
      }
      if (off[1] > maxEnd) maxEnd = off[1];
      count++;
    }
    if (!count || dataStart + maxEnd !== st.size) throw Error('Safetensors file is incomplete: ' + path.basename(filePath));
    return Object.keys(header).filter(k => k !== '__metadata__');
  } finally {
    fs.closeSync(fd);
  }
}
function checkOuroDir(modelDir) {
  if (!modelDir || !fs.existsSync(modelDir) || !fs.statSync(modelDir).isDirectory()) {
    throw Error('Ouro model directory not found: ' + modelDir);
  }
  for (const scan of [modelDir, path.join(modelDir, '.cache', 'huggingface', 'download')]) {
    if (!fs.existsSync(scan)) continue;
    for (const name of fs.readdirSync(scan)) {
      if (OURO_INCOMPLETE.test(name)) {
        throw Error('Ouro model download is still active or incomplete (' + name + '). Wait for it to finish before loading.');
      }
    }
  }
  for (const req of ['config.json', 'tokenizer.json', 'tokenizer_config.json']) {
    const p = path.join(modelDir, req);
    if (!fs.existsSync(p) || fs.statSync(p).size === 0) throw Error('Missing Ouro file: ' + req + ' in ' + modelDir);
  }
  const cfg = JSON.parse(fs.readFileSync(path.join(modelDir, 'config.json'), 'utf8'));
  if (cfg.model_type !== 'ouro' || !Array.isArray(cfg.architectures) || !cfg.architectures.includes('OuroForCausalLM')) {
    throw Error('Directory does not contain an OuroForCausalLM model: ' + modelDir);
  }
  const single = path.join(modelDir, 'model.safetensors');
  const index = path.join(modelDir, 'model.safetensors.index.json');
  const weightFiles = [];
  if (fs.existsSync(single)) {
    weightFiles.push(single);
  } else if (fs.existsSync(index)) {
    const idx = JSON.parse(fs.readFileSync(index, 'utf8'));
    const shards = [...new Set(Object.values(idx.weight_map || {}))];
    if (!shards.length) throw Error('Empty safetensors index in ' + modelDir);
    for (const s of shards) {
      const sp = path.join(modelDir, s);
      if (!fs.existsSync(sp)) throw Error('Missing Ouro weight shard (' + s + '); download may still be in progress.');
      weightFiles.push(sp);
    }
  } else {
    throw Error('Ouro weights (model.safetensors) are not yet present in ' + modelDir + '.');
  }
  const keys = new Set();
  for (const wf of weightFiles) for (const k of validateSafetensorsHeader(wf)) keys.add(k);
  const lastLayer = Number(cfg.num_hidden_layers) - 1;
  if (!keys.has('model.embed_tokens.weight') || !keys.has('model.norm.weight') || !keys.has('model.layers.' + lastLayer + '.mlp.down_proj.weight')) {
    throw Error('Ouro weights are missing expected tensors in ' + modelDir);
  }
  return {cfg, weightFiles};
}
const MODELS = {
  q4: {label: 'Q4', name: '4-bit', file: process.env.DORY_Q4 || path.join(models, 'ai-laboratories', 'Dory2.0-4B-GGUF', 'Dory2.0-4B-Q4_K_M.gguf'), embedding: 216},
  q5: {label: 'Q5', name: '5-bit', file: process.env.DORY_Q5 || path.join(models, 'ScAGI', 'Dory2.0-4B-GGUF', 'Dory2.0-4B-Q5_K_M.gguf'), embedding: 264},
  q6: {label: 'Q6_K', name: '6-bit', file: process.env.DORY_Q6 || path.join(models, 'netprojects', 'Nemotron-Labs-Dory2.0-4B-GGUF', 'Nemotron-Labs-Dory2.0-4B-Q6_K.gguf'), embedding: 315},
  q7: {label: 'Q7_K_M', name: '7-bit', file: process.env.DORY_Q7 || path.join(models, 'ScAGI', 'Dory2.0-4B-GGUF', 'Dory2.0-4B-Q7_K_M.gguf'), embedding: 315},
  q8: {label: 'Q8_0', name: '8-bit', file: process.env.DORY_Q8 || path.join(models, 'ScAGI', 'Dory2.0-4B-GGUF', 'Dory2.0-4B-Q8_0.gguf'), embedding: 408},
  q9: {label: 'Q9_K_M', name: '9-bit', file: process.env.DORY_Q9 || path.join(models, 'ScAGI', 'Dory2.0-4B-GGUF', 'Dory2.0-4B-Q9_K_M.gguf'), embedding: 408},
  bf: {label: 'BF16', name: 'BF16', file: process.env.DORY_BF16 || path.join(models, 'nvidia', 'NVIDIA-Nemotron-Labs-Dory2.0-4B-GGUF', 'NVIDIA-Nemotron-Labs-Dory2.0-4B-BF16.gguf'), embedding: 768},
  ouro14: {label: 'Ouro 1.4B W4', name: 'Ouro-1.4B-Thinking (4-bit W4G64)', backend: 'ouro', quant: 'nf4', dir: process.env.DORY_OURO_1_4B || path.join(os.homedir(), 'Downloads', 'Ouro-Thinking-1.4B'), layers: 24, defaultCtx: 8192, maxCtx: 65536, weightMiB: 1080, layerMiB: 29, embedOutMiB: 384, kvKibPerLoop: 192, embedding: 384},
  ouro14q5: {label: 'Ouro 1.4B W5', name: 'Ouro-1.4B-Thinking (5-bit W5G64)', backend: 'ouro', quant: 'q5', dir: process.env.DORY_OURO_1_4B || path.join(os.homedir(), 'Downloads', 'Ouro-Thinking-1.4B'), layers: 24, defaultCtx: 8192, maxCtx: 65536, weightMiB: 1231, layerMiB: 35.35, embedOutMiB: 384, kvKibPerLoop: 192, embedding: 384},
  ouro14fp16: {label: 'Ouro 1.4B FP16', name: 'Ouro-1.4B-Thinking (FP16 from BF16)', backend: 'ouro', quant: 'fp16', unquantized: true, dir: process.env.DORY_OURO_1_4B || path.join(os.homedir(), 'Downloads', 'Ouro-Thinking-1.4B'), layers: 24, defaultCtx: 4096, maxCtx: 65536, weightMiB: 2736, layerMiB: 98.02, embedOutMiB: 384, kvKibPerLoop: 192, embedding: 384},
  ouro26: {label: 'Ouro 2.6B W4', name: 'Ouro-2.6B-Thinking (4-bit W4G64)', backend: 'ouro', quant: 'nf4', dir: process.env.DORY_OURO_2_6B || path.join(os.homedir(), 'Downloads', 'Ouro-Thinking-2.6B'), layers: 48, defaultCtx: 4096, maxCtx: 65536, weightMiB: 1780, layerMiB: 29, embedOutMiB: 384, kvKibPerLoop: 384, embedding: 384},
  ouro26q5: {label: 'Ouro 2.6B W5', name: 'Ouro-2.6B-Thinking (5-bit W5G64)', backend: 'ouro', quant: 'q5', dir: process.env.DORY_OURO_2_6B || path.join(os.homedir(), 'Downloads', 'Ouro-Thinking-2.6B'), layers: 48, defaultCtx: 4096, maxCtx: 65536, weightMiB: 2081, layerMiB: 35.35, embedOutMiB: 384, kvKibPerLoop: 384, embedding: 384},
  ouro26fp16: {label: 'Ouro 2.6B FP16', name: 'Ouro-2.6B-Thinking (FP16 from BF16)', backend: 'ouro', quant: 'fp16', unquantized: true, dir: process.env.DORY_OURO_2_6B || path.join(os.homedir(), 'Downloads', 'Ouro-Thinking-2.6B'), layers: 48, defaultCtx: 4096, maxCtx: 65536, weightMiB: 5089, layerMiB: 98.02, embedOutMiB: 384, kvKibPerLoop: 384, embedding: 384},
  jbf: {label: 'Jetson BF16', name: 'Jetson 64GB BF16', remote: 'jetson', jetsonQuant: 'bf16', jetsonModel: 'dory2-jetson-bf16', embedding: 0},
  jq8: {label: 'Jetson Q8_0', name: 'Jetson 64GB Q8_0', remote: 'jetson', jetsonQuant: 'q8', jetsonModel: 'dory2-jetson-q8_0', embedding: 0},
  jq6: {label: 'Jetson Q6_K', name: 'Jetson 64GB Q6_K', remote: 'jetson', jetsonQuant: 'q6', jetsonModel: 'dory2-jetson-q6_k', embedding: 0},
  jq5: {label: 'Jetson Q5_K_M', name: 'Jetson 64GB Q5_K_M', remote: 'jetson', jetsonQuant: 'q5', jetsonModel: 'dory2-jetson-q5_k_m', embedding: 0},
  jq4: {label: 'Jetson Q4_K_M', name: 'Jetson 64GB Q4_K_M', remote: 'jetson', jetsonQuant: 'q4', jetsonModel: 'dory2-jetson-q4_k_m', embedding: 0},
  jq3: {label: 'Jetson Q3_K_M', name: 'Jetson 64GB Q3_K_M', remote: 'jetson', jetsonQuant: 'q3_k_m', jetsonModel: 'dory2.0-4b-q3_k_m', embedding: 0},
  jdpk: {label: 'Jetson DoryPack-W4', name: 'Jetson 64GB DoryPack-W4', remote: 'jetson', jetsonQuant: 'dorypack_w4', jetsonModel: 'dory2.0-4b-dorypack_w4', embedding: 0},
  jdpk3: {label: 'Jetson DoryPack-W3', name: 'Jetson 64GB DoryPack-W3', remote: 'jetson', jetsonQuant: 'dorypack_w3', jetsonModel: 'dory2.0-4b-dorypack_w3', embedding: 0}
};
const NAMES = {q4: 'q4', q4_k_m: 'q4', q5: 'q5', q5_k_m: 'q5', q6: 'q6', q6_k: 'q6', q7: 'q7', q7_k_m: 'q7', '7bit': 'q7', '7-bit': 'q7', q8: 'q8', q8_0: 'q8', '8bit': 'q8', '8-bit': 'q8', q9: 'q9', q9_k_m: 'q9', q9_0: 'q9', '9bit': 'q9', '9-bit': 'q9', bf: 'bf', bf16: 'bf', ouro14: 'ouro14', 'ouro14-nf4': 'ouro14', 'ouro-1.4b': 'ouro14', 'ouro-1.4b-nf4': 'ouro14', ouro_1_4b: 'ouro14', 'ouro1.4b': 'ouro14', 'ouro-1.4b-thinking': 'ouro14', 'ouro-thinking-1.4b': 'ouro14', ouro14q5: 'ouro14q5', 'ouro14-q5': 'ouro14q5', 'ouro14-5bit': 'ouro14q5', 'ouro-1.4b-q5': 'ouro14q5', 'ouro-1.4b-5bit': 'ouro14q5', 'ouro-1.4b-w5': 'ouro14q5', ouro14w5: 'ouro14q5', ouro14fp16: 'ouro14fp16', 'ouro14-fp16': 'ouro14fp16', 'ouro-1.4b-fp16': 'ouro14fp16', ouro_1_4b_fp16: 'ouro14fp16', 'ouro1.4b-fp16': 'ouro14fp16', 'ouro14-bf16': 'ouro14fp16', 'ouro-1.4b-bf16': 'ouro14fp16', 'ouro14-unquant': 'ouro14fp16', 'ouro-1.4b-unquant': 'ouro14fp16', 'ouro-1.4b-unquantized': 'ouro14fp16', ouro26: 'ouro26', 'ouro26-nf4': 'ouro26', 'ouro-2.6b': 'ouro26', 'ouro-2.6b-nf4': 'ouro26', ouro_2_6b: 'ouro26', 'ouro2.6b': 'ouro26', 'ouro-2.6b-thinking': 'ouro26', 'ouro-thinking-2.6b': 'ouro26', ouro26q5: 'ouro26q5', 'ouro26-q5': 'ouro26q5', 'ouro26-5bit': 'ouro26q5', 'ouro-2.6b-q5': 'ouro26q5', 'ouro-2.6b-5bit': 'ouro26q5', 'ouro-2.6b-w5': 'ouro26q5', ouro26w5: 'ouro26q5', ouro26fp16: 'ouro26fp16', 'ouro26-fp16': 'ouro26fp16', 'ouro-2.6b-fp16': 'ouro26fp16', ouro_2_6b_fp16: 'ouro26fp16', 'ouro2.6b-fp16': 'ouro26fp16', 'ouro26-bf16': 'ouro26fp16', 'ouro-2.6b-bf16': 'ouro26fp16', 'ouro26-unquant': 'ouro26fp16', 'ouro-2.6b-unquant': 'ouro26fp16', 'ouro-2.6b-unquantized': 'ouro26fp16', jbf: 'jbf', jetson: 'jbf', 'jetson-bf16': 'jbf', jetson_bf16: 'jbf', 'dory2-jetson-bf16': 'jbf', jq8: 'jq8', 'jetson-q8': 'jq8', jetson_q8: 'jq8', 'dory2-jetson-q8_0': 'jq8', jq6: 'jq6', 'jetson-q6': 'jq6', jetson_q6: 'jq6', 'dory2-jetson-q6_k': 'jq6', jq5: 'jq5', 'jetson-q5': 'jq5', jetson_q5: 'jq5', 'dory2-jetson-q5_k_m': 'jq5', jq4: 'jq4', 'jetson-q4': 'jq4', jetson_q4: 'jq4', 'dory2-jetson-q4_k_m': 'jq4', jq3: 'jq3', 'jetson-q3': 'jq3', jetson_q3: 'jq3', 'dory2-jetson-q3_k_m': 'jq3', 'dory2.0-4b-q3_k_m': 'jq3', jdpk: 'jdpk', dorypack: 'jdpk', dorypack_w4: 'jdpk', 'jetson-dorypack': 'jdpk', jetson_dorypack: 'jdpk', 'dory2-jetson-dorypack_w4': 'jdpk', 'dory2.0-4b-dorypack_w4': 'jdpk', jdpk3: 'jdpk3', dorypack3: 'jdpk3', dorypack_w3: 'jdpk3', dpk3: 'jdpk3', w3g64: 'jdpk3', 'jetson-dorypack3': 'jdpk3', jetson_dorypack3: 'jdpk3', 'dory2-jetson-dorypack_w3': 'jdpk3', 'dory2.0-4b-dorypack_w3': 'jdpk3'};
const JETSON_DEFAULTS = ['http://127.0.0.1:8082', 'http://127.0.0.1:8080', 'http://127.0.0.1:8081'];
function jetsonOrigins() {
  const custom = process.env.DORY_JETSON_URL;
  if (custom) {
    const u = new URL(custom);
    if (u.protocol !== 'http:' || u.username || u.password || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname.toLowerCase())) throw Error('Jetson API URL must be loopback http:// only.');
    return [u.origin];
  }
  return JETSON_DEFAULTS;
}
async function resolveJetsonOrigin(signal) {
  const origins = jetsonOrigins();
  for (const origin of origins) {
    try {
      const s = signal ? AbortSignal.any([signal, AbortSignal.timeout(2500)]) : AbortSignal.timeout(2500);
      const r = await fetch(origin + '/v1/models', {method: 'GET', redirect: 'error', headers: {Accept: 'application/json'}, signal: s});
      await r.body?.cancel();
      if (r.ok) return origin;
    } catch (e) { if (signal?.aborted) throw e; }
  }
  throw new EngineError('Could not reach the Jetson 64GB API at ' + origins.join(' or ') + '. Check that the Jetson SSH tunnel is running.', 'engine');
}

// ---- Launch planning --------------------------------------------------------------------------------------
// DoryRattle.exe is Scott's Rattle-proved planner. Its four formulas are proved; these inputs are measured.
const planner = path.join(__dirname, 'native', 'DoryRattle.exe');
const expected = '0671fe82bc11aa7aa80461221022a86cffc60a63e738a2212a89a3d112c9b843';
const bf16Planner = path.join(__dirname, 'native', 'DoryBf16Rattle.exe');
const expectedBf16 = 'beba4607255d6acd10eeaedda606b4207ea4ea0e5471e5407af2b1ef4e00fc27';
const policy = process.env.DORY_POLICY || 'auto';
const LAYERS = 52;
// KiB of attention cache per token for 1-4 loops: 6, 9, 12 or 15 caches of 4 KiB. q8_0 takes 8.5/16; q4_0 takes 4.5/16.
const CACHE = {f16: [24, 36, 48, 60], q8_0: [13, 19, 26, 32], q4_0: [7, 10, 14, 17]};

function options(q = {}) {
  const model = NAMES[String(q.model ?? q.quant ?? (q.full === true ? 'bf' : (fs.existsSync(MODELS.q6.file) ? 'q6' : 'q4'))).toLowerCase()];
  if (!model) throw Error('Choose the 4-bit, 5-bit, 6-bit, 7-bit, 8-bit, 9-bit, BF16, Ouro or Jetson 64GB model.');
  const m = MODELS[model];
  const loops = q.loops ?? 2;
  const maxLoops = m?.backend === 'ouro' ? OURO_MAX_LOOPS : 4;
  if (!Number.isInteger(loops) || loops < 1 || loops > maxLoops) {
    throw Error(m?.backend === 'ouro' ? 'Select a loop count from 1 through 8 for Ouro (1–4 trained, 5–8 experimental).' : 'Select a loop count from 1 through 4.');
  }
  // Context size (Scott, 2026-12-27). A different size starts the model again with that context.
  const ctx = q.ctx === undefined || q.ctx === null ? (m?.defaultCtx ?? DEFAULT_CTX) : Number(q.ctx);
  if (m?.backend === 'ouro') {
    if (!OURO_SIZES.includes(ctx)) throw Error('Choose a context size of 4K, 8K, 16K, 32K or 64K for Ouro.');
  } else if (!SIZES.includes(ctx) && !(m?.remote === 'jetson' && ctx === 262144)) {
    throw Error('Choose a context size of 8K, 16K, 32K, 64K or 128K (or 256K on Jetson).');
  }
  let earlyExit = 1.0;
  if (m?.backend === 'ouro' && q.earlyExit !== undefined && q.earlyExit !== null && q.earlyExit !== '') {
    const ev = Number(q.earlyExit);
    if (!Number.isFinite(ev) || ev < 0.1 || ev > 1.0) throw Error('Choose an Ouro early-exit threshold between 0.1 and 1.0.');
    earlyExit = Math.round(ev * 100) / 100;
  }
  return {model, full: model === 'bf', loops, ctx, keepWarm: q.keepWarm !== false, ...(m?.backend === 'ouro' && earlyExit < 1.0 ? {earlyExit} : {})};
}
const size = ctx => Math.round(ctx / 1024) + 'K';
const identity = o => MODELS[o.model].label + ' · K=' + o.loops + ' · ' + size(o.ctx) + (o.earlyExit && o.earlyExit < 1.0 ? ' · exit=' + o.earlyExit : '');
class EngineError extends Error { constructor(message, code) { super(message); this.code = code; } }

let checkedPlanner = null, checkedBf16Planner = null;
// On a busy PC these small programs can take seconds to start. Without their answer the engine guesses, and that can be many times slower.
const PATIENCE = {windowsHide: true, timeout: 20000, maxBuffer: 8192};
const twice = async f => { try { return await f(); } catch { return f(); } };
async function freeVideoMemory(what = 'free') {
  try {
    const smi = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'nvidia-smi.exe');
    const {stdout} = await twice(() => run(smi, ['--query-gpu=memory.' + what, '--format=csv,noheader,nounits'], PATIENCE));
    const free = Number(stdout.trim());
    return Number.isInteger(free) && free > 0 ? free : null;
  } catch { return null; }
}
async function askPlanner(free, modelMiB, ctx, kib) {
  if (checkedPlanner === null) checkedPlanner = crypto.createHash('sha256').update(fs.readFileSync(planner)).digest('hex') === expected;
  if (!checkedPlanner) throw Error('Unverified planner');
  const p = JSON.parse((await twice(() => run(planner, ['--json', free, modelMiB, ctx, LAYERS, kib].map(String), PATIENCE))).stdout);
  if (!Number.isInteger(p.gpu_layers) || p.gpu_layers < 0 || p.gpu_layers > LAYERS || ![64, 128, 256, 512].includes(p.batch) || p.batch !== p.ubatch) throw Error('Invalid plan');
  return p;
}
function bf16OverrideTensor(cpuMask, outputOnGpu) {
  const m = BigInt(cpuMask);
  const cpuLayers = [];
  for (let i = 0; i < LAYERS; i++) if ((m >> BigInt(i)) & 1n) cpuLayers.push(i);
  const parts = [];
  if (cpuLayers.length) parts.push('blk\\.(' + cpuLayers.join('|') + ')\\..*=CPU');
  if (!outputOnGpu) parts.push('output\\.weight=CPU');
  return parts.join(',');
}
async function askBf16Planner(free, ctx, loops, kv) {
  if (checkedBf16Planner === null) checkedBf16Planner = fs.existsSync(bf16Planner) && crypto.createHash('sha256').update(fs.readFileSync(bf16Planner)).digest('hex') === expectedBf16;
  if (!checkedBf16Planner) return null;
  const kvCode = kv === 'f16' ? 0 : kv === 'q8_0' ? 1 : 2;
  const p = JSON.parse((await twice(() => run(bf16Planner, ['plan', free, ctx, loops, kvCode].map(String), PATIENCE))).stdout);
  if (!Number.isInteger(p.gpu_layers) || p.gpu_layers < 0 || p.gpu_layers > LAYERS) throw Error('Invalid BF16 plan');
  const ot = p.gpu_layers < LAYERS || !p.output_on_gpu ? bf16OverrideTensor(p.cpu_mask, p.output_on_gpu) : '';
  return {
    ...p,
    kv,
    free,
    override_tensor: ot,
    recurrent_first: true
  };
}
/** Ways to start this model, best first. Empty means: let the engine fit itself. */
async function plan(o, free) {
  const m = MODELS[o.model];
  if (m?.remote === 'jetson') return [{gpu_layers: LAYERS, batch: 512, ubatch: 512, kv: 'f16', remote: 'jetson'}];
  if (m?.backend === 'ouro') {
    const quant = m.unquantized ? (process.env.DORY_OURO_UNQUANT_DTYPE || m.quant || 'fp16') : (m.quant === 'q5' ? 'q5' : (process.env.DORY_OURO_QUANT || m.quant || 'nf4'));
    const avail = free ?? await freeVideoMemory();
    const kvPlanCtx = Math.min(o.ctx, 4096);
    const fullCtxFp16KvMiB = Math.ceil((m.kvKibPerLoop * o.loops * o.ctx) / 1024);
    const fullCtxInt8KvMiB = Math.ceil(fullCtxFp16KvMiB * 0.515);
    const fp16KvMiB = Math.ceil((m.kvKibPerLoop * o.loops * kvPlanCtx) / 1024);
    const int8KvMiB = Math.ceil(fp16KvMiB * 0.515);
    const reserveMiB = 950;
    const defaultFullKv = quant === 'bf16' ? 'bf16' : 'fp16';
    const kv = process.env.DORY_OURO_KV || (avail ? ((m.weightMiB + fullCtxFp16KvMiB + reserveMiB) <= avail ? defaultFullKv : 'int8') : ((m.unquantized || o.ctx > 4096 || o.loops > 2) ? 'int8' : defaultFullKv));
    const kvMiB = kv === 'int8' ? int8KvMiB : fp16KvMiB;
    const fullKvMiB = kv === 'int8' ? fullCtxInt8KvMiB : fullCtxFp16KvMiB;
    let gpuLayers = m.layers;
    if (String(process.env.DORY_OURO_DEVICE || '').toLowerCase() === 'cpu') {
      gpuLayers = 0;
    } else if (avail) {
      const usable = Math.max(0, avail - reserveMiB);
      const kvPerLayer = kvMiB / m.layers;
      const allGpuNeed = m.layers * (m.layerMiB + kvPerLayer) + m.embedOutMiB;
      if (allGpuNeed <= usable) gpuLayers = m.layers;
      else gpuLayers = Math.max(0, Math.min(m.layers, Math.floor(usable / Math.max(1, m.layerMiB + kvPerLayer))));
    }
    const estMiB = Math.ceil(m.weightMiB + fullKvMiB);
    return [{gpu_layers: gpuLayers, cpu_layers: m.layers - gpuLayers, batch: 256, ubatch: 256, kv, quant, backend: 'ouro', vramBudgetMiB: avail ?? null, estMiB, fullKvMiB}];
  }
  if (policy === 'baseline' || process.platform !== 'win32' || !fs.existsSync(planner)) return [];
  try {
    free ??= await freeVideoMemory();
    if (!free) throw Error('No GPU reading');
    if (o.model === 'bf' && fs.existsSync(bf16Planner)) {
      const bfPlans = (await Promise.all(['f16', 'q8_0', 'q4_0'].map(kv => askBf16Planner(free, o.ctx, o.loops, kv)))).filter(Boolean);
      if (bfPlans.length) {
        // Score BF16 plans: all 24 recurrent layers on GPU first, then ubatch=256 prefill speed,
        // then max virtual layers on GPU, preferring q8_0/f16 KV over q4_0 KV when decode speed wins.
        const score = p => (p.rec_gpu_layers === 24 ? 1e6 : p.rec_gpu_layers * 3e4) +
          (p.ubatch >= 256 ? 2e4 : p.ubatch >= 128 ? 8e3 : 0) +
          p.gpu_virtual_layers * 200 +
          (p.kv === 'f16' ? (o.ctx <= 8192 ? 600 : 100) : p.kv === 'q8_0' ? 500 : 0);
        bfPlans.sort((a, b) => score(b) - score(a));
        return bfPlans.filter((x, i, arr) => i === 0 || x.gpu_layers > 0 || arr.length === 1);
      }
    }
    const modelMiB = Math.ceil(fs.statSync(m.file).size / 1048576);
    const ask = async kv => {
      // BF16 never fits whole. Its split costs over 1 GiB extra, which the older, larger figures happen to cover.
      const mult = kv === 'f16' ? 1 : kv === 'q8_0' ? 0.55 : 0.3;
      const kib = o.model === 'bf' ? Math.ceil((32 + 16 * (o.loops - 1)) * mult) : CACHE[kv][o.loops - 1];
      return {...await askPlanner(free, modelMiB - m.embedding, o.ctx, kib), kv, free, modelMiB};
    };
    const exact = await ask('f16');
    const compact = await ask('q8_0');
    if (exact.gpu_layers === LAYERS) return [exact, compact];
    const ultra = await ask('q4_0');
    if (compact.gpu_layers === LAYERS) return [compact, ultra];
    const pick = (a, b) => b.gpu_layers === LAYERS || b.gpu_layers >= a.gpu_layers + 3 || !a.gpu_layers ? b : a;
    const first = pick(pick(exact, compact), ultra);
    if (o.model === 'q9' && first.gpu_layers < LAYERS) {
      // Q9_K_M keeps a 768 MiB lossless F16 output.weight; moving only output.weight to CPU when VRAM is tight
      // keeps all 52 layers (including all 24 looped layers) on GPU at full batch size instead of spilling layers.
      const askOutCpu = async kv => {
        const p = await askPlanner(free, Math.max(256, modelMiB - m.embedding - 768), o.ctx, CACHE[kv][o.loops - 1]);
        return {...p, kv, free, modelMiB, override_tensor: 'output\\.weight=CPU', load_mode: 'none', output_on_cpu: true};
      };
      const outPlans = [await askOutCpu('q8_0'), await askOutCpu('q4_0')].filter(p => p.gpu_layers === LAYERS);
      if (outPlans.length) {
        const bestOut = outPlans[0];
        const rest = [...outPlans.slice(1), first, compact, ultra].filter((x, i, a) => x.gpu_layers > 0 && a.findIndex(y => y.kv === x.kv && Boolean(y.output_on_cpu) === Boolean(x.output_on_cpu)) === i && !(x.kv === bestOut.kv && Boolean(x.output_on_cpu) === Boolean(bestOut.output_on_cpu)));
        return [bestOut, ...rest];
      }
    }
    const rest = [compact, ultra].filter(x => x.kv !== first.kv && x.gpu_layers > 0);
    return [first, ...rest];
  } catch { console.warn('Planner unavailable. Using automatic fit.'); return []; }
}
/** For the page: how each context size runs on this graphics card when nothing else is using it. */
let card = null;
let known = new Map();                     // model and loops -> list; the answer does not change while the app runs
async function sizes(q) {
  const o = options(q), id = o.model + o.loops, m = MODELS[o.model];
  if (m?.remote === 'jetson') return SIZES.map(ctx => ({ctx, layers: LAYERS, of: LAYERS, kv: 'f16'}));
  if (m?.backend === 'ouro') {
    if (!known.has(id)) {
      card ??= await freeVideoMemory('total');
      const free = card ? card - 220 : null;
      const list = [];
      for (const ctx of OURO_UI_SIZES) {
        const [p] = await plan({...o, ctx}, free);
        const layers = p?.gpu_layers ?? m.layers;
        const estMiB = p?.estMiB ?? Math.ceil(m.weightMiB + (m.kvKibPerLoop * o.loops * ctx * 0.515) / 1024);
        const kvFitsGpu = free ? (estMiB + 950 <= free) : (layers === m.layers && ctx <= 16384);
        list.push({ctx, layers, of: m.layers, kv: p?.kv ?? 'int8', estMiB, kvFitsGpu});
      }
      known.set(id, list);
    }
    return known.get(id);
  }
  if (!known.has(id)) {
    card ??= await freeVideoMemory('total');
    const free = card ? card - 220 : null;   // the Windows desktop keeps about 220 MiB
    const list = [];
    for (const ctx of SIZES) {               // one after the other: this runs while the page opens
      const [p] = free ? await plan({...o, ctx}, free) : [];
      list.push({ctx, layers: p?.gpu_layers ?? null, of: LAYERS, kv: p?.kv ?? null});
    }
    if (list.some(s => s.layers === null)) return list;
    known.set(id, list);
  }
  return known.get(id);
}
function ouroLaunchArgs(o, modelDir, port, alias, p) {
  const m = MODELS[o.model];
  const quant = p?.quant || (m?.unquantized ? (process.env.DORY_OURO_UNQUANT_DTYPE || m.quant || 'fp16') : (process.env.DORY_OURO_QUANT || m?.quant || 'nf4'));
  const kv = p?.kv || process.env.DORY_OURO_KV || 'int8';
  const threshold = o.earlyExit ?? process.env.DORY_OURO_EARLY_EXIT ?? '1.0';
  const gpuLayers = Number.isInteger(p?.gpu_layers) ? String(p.gpu_layers) : 'auto';
  return ['-B', OURO_SCRIPT, '--model-dir', modelDir, '--alias', alias, '--host', '127.0.0.1', '--port', String(port),
    '--ctx-size', String(o.ctx), '--loops', String(o.loops), '--quant', quant, '--kv-cache', kv,
    '--gpu-layers', gpuLayers,
    ...(Number.isFinite(p?.vramBudgetMiB) && p.vramBudgetMiB > 0 ? ['--vram-budget-mib', String(Math.floor(p.vramBudgetMiB))] : []),
    '--early-exit-threshold', String(threshold), '--parent-pid', String(process.pid)];
}
function launchArgs(o, file, port, alias, p) {
  const kv = p?.kv || (o.ctx > 16384 ? 'q8_0' : 'f16');
  const useOt = Boolean(p?.override_tensor);
  return ['-m', file, '--alias', alias, '--host', '127.0.0.1', '--port', String(port), '--offline',
    ...(p ? ['--fit', 'off', '--gpu-layers', (useOt || p.gpu_layers === LAYERS) ? '99' : String(p.gpu_layers), '--no-warmup'] : ['--fit', 'on', '--fit-target', '768']),
    ...(useOt ? ['--override-tensor', p.override_tensor] : []),
    ...(p?.load_mode ? ['--load-mode', p.load_mode] : []),
    '--no-ui', '--parallel', '1', '--ctx-size', String(o.ctx), '--batch-size', String(p?.batch || 512), '--ubatch-size', String(p?.ubatch || 256),
    '--threads', '6', ...(p?.threads_batch ? ['--threads-batch', String(p.threads_batch)] : []), '--flash-attn', 'on', '--no-context-shift', '--jinja', '--reasoning', 'on', '--cache-ram', '2048',
    '--cache-type-k', kv, '--cache-type-v', kv, '--override-kv', 'dory2.num_loops=int:' + o.loops + ',dory2.recurrent_kv_cache_mode=str:per_loop'];
}

// ---- The running model ------------------------------------------------------------------------------------
let worker, launch, idle, active = 0, holds = 0, lastUse = 0, lastOptions = null;
let setbacks = new Map();      // model id -> {skip, until}: a plan that crashed is not used again for a while
function shutdown() {
  clearTimeout(idle);
  const prev = worker;
  // A sent signal is not an exit receipt. Keep ownership until the exit event.
  if (prev && !hasExited(prev.child)) {
    prev.stopState = 'stopping';
    const failed = () => { prev.stopState = 'stop_failed'; prev.stopFailure = 'The owned model stop request failed; ownership is retained.'; };
    try { if (prev.child.kill() === false) failed(); } catch { failed(); }
  }
  return prev;
}
const WORKER_REGISTRY = path.join(os.homedir(), '.dory-gui-ai-framework', 'owned-workers.json');
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}
function readOwnedRegistry() {
  try {
    const data = JSON.parse(fs.readFileSync(WORKER_REGISTRY, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch { return []; }
}
function writeOwnedRegistry(entries) {
  try {
    fs.mkdirSync(path.dirname(WORKER_REGISTRY), {recursive: true, mode: 0o700});
    const tmp = WORKER_REGISTRY + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
    fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), {mode: 0o600});
    fs.renameSync(tmp, WORKER_REGISTRY);
  } catch {}
}
function recordOwnedWorker(pid, alias, kind) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const list = readOwnedRegistry().filter(e => e && e.pid !== pid && pidAlive(e.pid));
  list.push({pid, parentPid: process.pid, alias: String(alias || ''), kind: String(kind || 'model'), startedAt: Date.now()});
  writeOwnedRegistry(list.slice(-32));
}
function forgetOwnedWorker(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const prev = readOwnedRegistry();
  const next = prev.filter(e => e && e.pid !== pid);
  if (next.length !== prev.length) writeOwnedRegistry(next);
}
async function killPidTreeWin(pid) {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return;
  const tk = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  await run(tk, ['/PID', String(pid), '/T', '/F'], {windowsHide: true, timeout: 10000}).catch(() => {});
}
async function verifyOwnedZombieWin(entry) {
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${entry.pid}" -ErrorAction SilentlyContinue; if($p){[pscustomobject]@{name=[string]$p.Name;line=[string]$p.CommandLine}|ConvertTo-Json -Compress}`;
  try {
    const {stdout} = await run(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {windowsHide: true, timeout: 8000, maxBuffer: 65536});
    const info = stdout.trim() ? JSON.parse(stdout.trim()) : null;
    if (!info) return false;
    const line = String(info.line || '');
    const name = String(info.name || '').toLowerCase();
    if (entry.alias && line.includes(entry.alias)) return true;
    if (name === 'python.exe' && /ouro-server\.py/i.test(line)) return true;
    if (name === 'llama-server.exe' && /dory2-local-/i.test(line)) return true;
    return false;
  } catch { return false; }
}
/** Safely reap ONLY verified dead-parent Dory Chat / Ouro zombie workers; never touches live windows, LM Studio, or Session 0 services. */
async function reapZombieWorkers({registryPath = null} = {}) {
  const file = registryPath || WORKER_REGISTRY;
  let entries = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(parsed)) entries = parsed;
  } catch {}
  const kept = [], reaped = [], seen = new Set();
  for (const e of entries) {
    if (!e || !Number.isInteger(e.pid) || e.pid <= 0) continue;
    if (!pidAlive(e.pid)) continue;
    if (e.parentPid === process.pid || pidAlive(e.parentPid)) { kept.push(e); seen.add(e.pid); continue; }
    // Parent Dory Chat process is confirmed dead; verify PID identity before terminating.
    const verified = process.platform === 'win32' ? await verifyOwnedZombieWin(e) : true;
    if (verified) {
      if (process.platform === 'win32') await killPidTreeWin(e.pid);
      else try { process.kill(e.pid, 'SIGTERM'); } catch {}
      reaped.push({pid: e.pid, alias: e.alias || '', kind: e.kind || 'model'});
      seen.add(e.pid);
    }
  }
  // When using the real registry on Windows, also sweep any untracked dead-parent DoryChat/Ouro local workers (SessionId != 0).
  if (!registryPath && process.platform === 'win32') {
    const ownPid = worker?.child?.pid || 0;
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const scan = [
      "$ErrorActionPreference='SilentlyContinue'",
      "$rows=@(Get-CimInstance Win32_Process -Filter \"Name='llama-server.exe' OR Name='python.exe'\" | Where-Object {",
      "  $_.SessionId -ne 0 -and ($_.CommandLine -match 'dory2-local-|ouro-local-')",
      "} | ForEach-Object {",
      "  $p=$_; $up=Get-CimInstance Win32_Process -Filter ('ProcessId='+$p.ParentProcessId);",
      "  if($up -and $up.CreationDate -gt $p.CreationDate){$up=$null}",
      "  if($null -eq $up){ [pscustomobject]@{pid=[int]$p.ProcessId;name=[string]$p.Name;line=[string]$p.CommandLine} }",
      "})",
      "ConvertTo-Json -InputObject $rows -Compress"
    ].join('\n');
    try {
      const {stdout} = await run(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', scan], {windowsHide: true, timeout: 10000, maxBuffer: 131072});
      const raw = stdout.trim() ? JSON.parse(stdout.trim()) : [];
      const orphans = Array.isArray(raw) ? raw : (raw ? [raw] : []);
      for (const o of orphans) {
        if (!Number.isInteger(o?.pid) || o.pid <= 0 || o.pid === ownPid || seen.has(o.pid)) continue;
        await killPidTreeWin(o.pid);
        reaped.push({pid: o.pid, alias: '', kind: /ouro-server\.py/i.test(o.line || '') ? 'ouro' : 'dory'});
        seen.add(o.pid);
      }
    } catch {}
  }
  if (!registryPath) writeOwnedRegistry(kept);
  else try { fs.writeFileSync(file, JSON.stringify(kept, null, 2), {mode: 0o600}); } catch {}
  return {reaped};
}
async function stopWorker() {
  clearTimeout(idle);
  const old = worker;
  if (!old) return;
  old.wanted = false;
  const pid = old.child?.pid;
  const treeTimer = (process.platform === 'win32' && pid)
    ? setTimeout(() => { if (!hasExited(old.child)) killPidTreeWin(pid).catch(() => {}); }, 12000)
    : null;
  if (treeTimer) treeTimer.unref();
  try { await confirmedStop(old); }
  finally {
    if (treeTimer) clearTimeout(treeTimer);
    if (pid) forgetOwnedWorker(pid);
  }
  if (worker === old) worker = undefined;
}

// Cooperating Dory windows serialize GPU ownership. The listener is a mutex
// only. It serves no credentials, model, chat data, or commands.
function createGate(root, port, canYield, drop) {
  const marker = path.join(root, 'gpu-wait');
  let lock, heart, leaving, acquiring, yieldFn = canYield, dropFn = drop;
  function setDrop(nextYield, nextDrop) { yieldFn = nextYield; dropFn = nextDrop; }
  function giveBack() {
    if (leaving) return leaving;
    if (!lock) return Promise.resolve();
    const owner = lock;
    leaving = (async () => {
      await dropFn();
      clearInterval(heart);
      await new Promise(resolve => owner.close(resolve));
      lock = null;
    })().finally(() => { leaving = null; });
    return leaving;
  }
  async function acquire(signal, progress) {
    if (leaving) await leaving;
    if (lock) return;
    if (acquiring) return acquiring;
    acquiring = (async () => {
      const waitFile = path.join(marker, String(process.pid) + '-' + crypto.randomBytes(5).toString('hex'));
      const end = Date.now() + 240000;
      let requested = false;
      try {
        while (true) {
          signal.throwIfAborted();
          const socket = createServer(c => c.destroy());
          const won = await new Promise((resolve, reject) => {
            socket.once('error', e => e.code === 'EADDRINUSE' ? resolve(false) : reject(e));
            socket.listen({host: '127.0.0.1', port, exclusive: true}, () => resolve(true));
          });
          if (won) {
            socket.unref();
            lock = socket;
            heart = setInterval(() => {
              if (!yieldFn() || leaving) return;
              let wanted = false;
              try {
                for (const name of fs.readdirSync(marker)) {
                  if (!/^\d+-[0-9a-f]{10}$/.test(name)) continue;
                  if (Date.now() - fs.statSync(path.join(marker, name)).mtimeMs < 2500) { wanted = true; break; }
                }
              } catch {}
              if (wanted) giveBack().catch(() => {});
            }, 450);
            heart.unref();
            return;
          }
          if (Date.now() > end) throw Error('Another Dory worker is busy or the local GPU lock is unavailable.');
          if (!requested) {
            fs.mkdirSync(marker, {recursive: true, mode: 0o700});
            fs.writeFileSync(waitFile, '', {flag: 'wx', mode: 0o600});
            requested = true;
            progress({state: 'waiting', detail: 'Waiting for the other Dory window to release the GPU'});
          } else { const now = new Date(); fs.utimesSync(waitFile, now, now); }
          await sleep(350, null, {signal});
        }
      } finally { if (requested) try { fs.unlinkSync(waitFile); } catch {} }
    })().finally(() => { acquiring = null; });
    return acquiring;
  }
  return {acquire, giveBack, setDrop};
}
// While a reply runs, the card stays with it between tool steps. A tool that takes over a minute lets it go.
const canYield = () => !active && !launch && (!holds || Date.now() - lastUse > 60000);
const gatePort = Number(process.env.DORY_GATE_PORT) || 18479;
let gate = process.platform === 'win32' ? createGate(path.join(os.homedir(), '.dory-gui-ai-framework'), gatePort, canYield, stopWorker) : null;
async function release() { if (gate) await gate.giveBack(); await stopWorker(); await reapZombieWorkers().catch(() => {}); }
function hold() {
  let on = true;
  holds++;
  return () => { if (!on) return; on = false; holds--; rearm(); };
}
function rearm() {
  lastUse = Date.now();
  clearTimeout(idle);
  if (active || holds) return;
  idle = setTimeout(() => release().catch(() => {}), !worker ? 1 : lastOptions?.keepWarm === false ? 180000 : 1800000);
  idle.unref();
}
// Everything that needs the model goes through here, so the idle timer never fires in the middle of work.
async function using(o, work) {
  active++; clearTimeout(idle);
  if (o) lastOptions = o;
  try { return await work(); } finally { active--; rearm(); }
}
function current() {
  if (!worker || hasExited(worker.child)) return null;
  const {opts, p} = worker;
  return {pid: worker.child.pid, own: true, model: MODELS[opts.model].label, loops: opts.loops, ctx: opts.ctx, kv: p?.kv ?? null,
    layers: p?.gpu_layers ?? null, awake: true, keepWarm: opts.keepWarm,
    state: worker.stopState || (worker.loaded ? 'ready' : 'loading'), stopError: worker.stopFailure || null,
    ...(worker.meta ? {meta: worker.meta, strategy: worker.strategy} : {})};
}
// Every engine process this app started. None of them may outlive it.
let children = new Set();
const _onExit = () => { shutdown(); for (const c of children) try { c.kill(); } catch {} };
process.once('exit', _onExit);

async function freePort() {
  const socket = createServer();
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => { const port = socket.address().port; socket.close(() => resolve(port)); });
  });
}
function auth(w) { return {Authorization: 'Bearer ' + w.key, 'Content-Type': 'application/json'}; }
/** Start one loopback OpenAI-compatible engine process and wait until it answers under its random alias. */
async function startProcess(bin, workDir, makeArgs, {signal, name = 'model', aliasPrefix = 'dory2-local-', timeoutMs = 180000, env: extra = {}, onStart = () => {}}) {
  const port = await freePort(), key = crypto.randomBytes(32).toString('hex'), alias = aliasPrefix + crypto.randomBytes(10).toString('hex');
  const env = {LLAMA_API_KEY: key, ...extra};
  for (const n of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'PATH', 'ProgramData', 'CUDA_VISIBLE_DEVICES', 'GGML_CUDA_RAF_MMVQ', 'GGML_CUDA_RAF_MMVQ_MODE', 'GGML_CUDA_RAF_MMVQ_4ROW_MIN', 'GGML_CUDA_RAF_MMVQ_Q6K_ONLY', 'GGML_CUDA_RAF_MMVQ_Q8_0_ONLY', 'GGML_CUDA_RAF_MMVQ_LOG', 'GGML_CUDA_RAF_FILM', 'GGML_OP_OFFLOAD_MIN_BATCH', 'GGML_CUDA_CUBLAS_COMPUTE_TYPE', 'DORY_OURO_DEVICE', 'DORY_OURO_QUANT', 'DORY_OURO_UNQUANT_DTYPE', 'DORY_OURO_KV', 'DORY_OURO_EARLY_EXIT', 'DORY_OURO_RATTLE_PTX', 'DORY_OURO_CACHE_DIR'])
    if (process.env[n] && env[n] === undefined) env[n] = process.env[n];
  signal.throwIfAborted();
  const child = spawn(bin, makeArgs(port, alias), {cwd: workDir, env, windowsHide: true, shell: false, stdio: ['ignore', 'ignore', 'pipe']});
  const w = {child, url: 'http://127.0.0.1:' + port, alias, key, error: '', log: '', wanted: true, loaded: false};
  children.add(child);
  if (child.pid) recordOwnedWorker(child.pid, alias, aliasPrefix.startsWith('ouro') ? 'ouro' : 'llama');
  child.once('exit', () => { children.delete(child); if (child.pid) forgetOwnedWorker(child.pid); });
  onStart(w);
  child.stderr.on('data', b => { w.log = (w.log + b.toString()).slice(-65536); });
  child.once('error', () => { w.error = 'Could not launch the local inference engine.'; });
  child.once('exit', code => {
    const tail = /Startup failed:\s*([^\r\n]+)/i.exec(w.log)?.[1]?.trim();
    w.error = 'The local ' + name + ' stopped (' + code + ').' + (/out of memory|failed to allocate/i.test(w.log) ? ' The graphics card ran out of memory.' : tail ? ' ' + tail : '');
  });
  try {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      signal.throwIfAborted();
      if (w.error || !w.wanted) throw Error(w.error || 'Model unloaded.');
      const r = await fetch(w.url + '/health', {redirect: 'error', headers: auth(w), signal: AbortSignal.any([signal, AbortSignal.timeout(2500)])}).catch(() => null);
      if (r) await r.body?.cancel();
      if (r?.ok) {
        const info = await fetch(w.url + '/v1/models', {redirect: 'error', headers: auth(w), signal: AbortSignal.any([signal, AbortSignal.timeout(4000)])});
        const listed = info.ok ? await info.json() : null;
        const matched = listed?.data?.find(item => item.id === alias);
        if (!matched) throw Error('Unexpected local engine identity.');
        w.meta = matched.meta || null;
        w.loaded = true;
        return w;
      }
      await sleep(120, null, {signal});
    }
    throw Error('The local ' + name + ' took too long to load. Close other programs that use the graphics card, or use a smaller model.');
  } catch (e) {
    w.wanted = false;
    await confirmedStop(w);
    throw e;
  }
}
/** Start one llama-server and wait until it answers under its own random name. */
function startServer(makeArgs, opts) {
  return startProcess(exe, dir, makeArgs, opts);
}
async function spawnOuro(o, m, p, progress, signal) {
  const launchPy = ouroPythonLaunch();
  if (!fs.existsSync(OURO_SCRIPT)) throw Error('Missing Ouro local server script: ' + OURO_SCRIPT);
  if (!fs.existsSync(launchPy.bin)) throw Error('Missing Python runtime for Ouro. Set DORY_OURO_PYTHON to a Python venv with PyTorch and transformers.');
  checkOuroDir(m.dir);
  const quant = p?.quant || (m.unquantized ? (process.env.DORY_OURO_UNQUANT_DTYPE || m.quant || 'fp16') : (m.quant === 'q5' ? 'q5' : (process.env.DORY_OURO_QUANT || m.quant || 'nf4')));
  const kv = p?.kv || process.env.DORY_OURO_KV || 'int8';
  const weightText = quant === 'q5' ? '5-bit W5G64 CUDA' : quant === 'nf4' ? '4-bit W4G64 CUDA' : quant === 'bf16' ? 'BF16 (emulated on sm_75)' : 'FP16 (from BF16)';
  const splitText = Number.isInteger(p?.gpu_layers)
    ? (p.gpu_layers === m.layers ? m.layers + '/' + m.layers + ' GPU' : p.gpu_layers === 0 ? 'CPU fallback' : p.gpu_layers + '/' + m.layers + ' GPU + ' + (m.layers - p.gpu_layers) + ' CPU')
    : 'auto device';
  const strategy = 'Local Ouro · Weights ' + weightText + ' · KV ' + kv.toUpperCase() + ' · ' + splitText;
  const w = await startProcess(launchPy.bin, __dirname, (port, alias) => ouroLaunchArgs(o, m.dir, port, alias, p), {
    signal, name: m.name, aliasPrefix: 'ouro-local-', timeoutMs: 240000,
    env: {...launchPy.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', PYTHONDONTWRITEBYTECODE: '1', TOKENIZERS_PARALLELISM: 'false'},
    onStart: started => {
      Object.assign(started, {id: identity(o), opts: o, strategy, p});
      worker = started;
      started.child.once('exit', () => { if (worker === started) worker = undefined; });
      progress({state: 'loading', detail: started.id + ' · ' + strategy});
    }
  });
  if (w.meta) {
    if (w.meta.strategy_label) w.strategy = w.meta.strategy_label;
    w.p = {...(w.p || {}), gpu_layers: w.meta.gpu_layers ?? w.p?.gpu_layers, cpu_layers: w.meta.cpu_layers ?? w.p?.cpu_layers, kv: w.meta.kv_dtype || w.p?.kv, quant: w.meta.weight_dtype || w.p?.quant};
  }
  return w;
}
async function spawnOne(o, file, p, progress, signal) {
  const strategy = p?.recurrent_first
    ? 'Rattle BF16 recurrent-first · ' + p.gpu_layers + '/' + LAYERS + ' GPU (' + p.rec_gpu_layers + '/24 looped, ' + p.gpu_virtual_layers + '/' + p.total_virtual_layers + ' virtual) · ' + p.kv + ' cache'
    : p?.output_on_cpu
      ? 'Rattle plan · all ' + LAYERS + ' layers on GPU (output head on CPU) · ' + p.kv + ' cache'
      : p ? 'Rattle plan · ' + (p.gpu_layers === LAYERS ? 'all on the graphics card' : p.gpu_layers + ' of ' + LAYERS + ' layers on the graphics card') + ' · ' + p.kv + ' cache' : 'Automatic fit';
  // Pure-Rattle v3 MMVQ (dp4a.u32.s32 + even-Q6/odd-Q8 u32 + 2row) qualified on RTX 2060:
  // Q6_K 25.63 tok/s (+11.8% vs stock), Q7_K_M 24.02 tok/s (+9.2% vs stock), 0 spills, 100% occupancy.
  const w = await startServer((port, alias) => launchArgs(o, file, port, alias, p), {signal, name: 'model', env: rafMmvqEnv(o), onStart: started => {
    Object.assign(started, {id: identity(o), opts: o, strategy, p});
    worker = started;
    started.child.once('exit', () => {
      if (worker === started) worker = undefined;
      // It died by itself while in use: start it more carefully next time.
      if (started.loaded && started.wanted) { const s = setbacks.get(started.id); setbacks.set(started.id, {skip: Math.min((s?.until > Date.now() ? s.skip : 0) + 1, 2), until: Date.now() + 900000}); }
    });
    progress({state: 'loading', detail: started.id + ' · ' + strategy});
  }});
  // With the whole model on the card only one thread works here, and the card waits for it. On a busy PC that thread
  // must not queue behind everything else (36 instead of 30 tokens a second). A model that also runs on the
  // processor stays at normal priority, so the PC stays usable.
  if (p?.gpu_layers === LAYERS && !p?.output_on_cpu) try { os.setPriority(w.child.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL); } catch {}
  return w;
}
async function ensure(o, signal, progress) {
  signal.throwIfAborted();
  // Another request is loading a model. Use that one if it fits, otherwise wait for it and then switch.
  while (launch) {
    const w = await launch.catch(() => null);
    signal.throwIfAborted();
    if (w?.id === identity(o) && w.loaded && !hasExited(w.child)) return w;
  }
  if (gate) await gate.acquire(signal, progress);
  signal.throwIfAborted();
  if (worker?.loaded && !worker.stopState && worker.id === identity(o) && worker.child.exitCode === null && !worker.child.killed) { worker.opts = o; return worker; }
  if (launch) return ensure(o, signal, progress);
  launch = (async () => {
    const hadWorker = Boolean(worker);
    const slow = setTimeout(() => progress({state: 'loading', detail: 'Waiting for the last model to close'}), 3000);
    try { if (worker) await Promise.race([stopWorker(), new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason), {once: true}))]); } finally { clearTimeout(slow); }
    const reaped = await reapZombieWorkers().catch(() => ({reaped: []}));
    if (hadWorker || reaped.reaped.length > 0) await sleep(500, null, {signal});
    const m = MODELS[o.model];
    if (m?.backend === 'ouro') {
      const [p] = await plan(o);
      return spawnOuro(o, m, p, progress, signal);
    }
    if (!fs.existsSync(exe)) throw Error('Missing llama-server. Set DORY_BIN_DIR to the Dory-enabled runtime.');
    if (!fs.existsSync(m.file)) throw Error('The ' + m.name + ' model file is missing: ' + m.file);
    const setback = setbacks.get(identity(o));
    const plans = (await plan(o)).slice(setback?.until > Date.now() ? setback.skip : 0);
    for (const [i, p] of plans.entries()) {
      let w;
      try { w = await spawnOne(o, m.file, p, progress, signal); }
      catch (e) {
        signal.throwIfAborted();
        if (worker && !hasExited(worker.child)) throw e;
        progress({state: 'loading', detail: 'Trying a lighter start'});
        continue;
      }
      // Too much on the card does not fail here, it only gets very slow. Leave room if a lighter plan exists.
      const left = i + 1 < plans.length ? await freeVideoMemory() : null;
      if (left === null || left >= 96) return w;
      progress({state: 'loading', detail: 'The graphics card is nearly full. Starting again with a smaller cache'});
      await stopWorker();
    }
    return spawnOne(o, m.file, null, progress, signal);
  })().finally(() => { launch = undefined; });
  return launch;
}
async function warm(q, signal, progress = () => {}) {
  const o = options(q), m = MODELS[o.model];
  if (m?.remote === 'jetson') {
    const origin = await resolveJetsonOrigin(signal);
    progress({state: 'loading', detail: identity(o) + ' · Jetson 64GB API'});
    const r = await fetch(origin + '/api/config', {method: 'POST', redirect: 'error', headers: {'Content-Type': 'application/json', Accept: 'application/json'}, signal, body: JSON.stringify({quant: m.jetsonQuant, ctx: o.ctx, loops: o.loops})});
    if (!r.ok) { const txt = (await r.text().catch(() => '')).slice(0, 240); throw new EngineError('Jetson 64GB API could not switch model (' + r.status + ')' + (txt ? ': ' + txt : '.'), 'engine'); }
    await r.body?.cancel();
    return identity(o) + ' ready · Jetson 64GB API (' + new URL(origin).host + ')';
  }
  return using(o, async () => { const w = await ensure(o, signal, progress); return w.id + ' ready · ' + w.strategy; });
}
/** Lend the graphics card to another local engine (the picture reader). Dory loads again at its next request. */
async function borrow(signal, progress, work, {keepDory = false} = {}) {
  return using(null, async () => {
    while (launch) { await launch.catch(() => {}); signal.throwIfAborted(); }
    if (gate) await gate.acquire(signal, progress);
    signal.throwIfAborted();
    if (!keepDory) await stopWorker();
    return work({startServer, auth, freeVideoMemory});
  });
}

// ---- Talking to it ----------------------------------------------------------------------------------------
function engineError(error, o, status) {
  const text = String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (error?.type === 'exceed_context_size_error' || /exceed.{0,40}context|context.{0,30}(?:full|exceed)|too long/i.test(text))
    return new EngineError('The ' + size(o.ctx) + ' context is full. Choose a larger context or another overflow setting, or start a new chat.', 'context');
  if (/does not match the expected|failed to parse/i.test(text)) return new EngineError('Dory wrote something the engine could not read. ' + text, 'format');
  return new EngineError('The local model could not answer' + (status ? ' (' + status + ')' : '') + (text ? ': ' + text : '.'), 'engine');
}
async function readEvents(body, onDelta, {o = {ctx: DEFAULT_CTX}, stallMs = 300000} = {}) {
  const reader = body.getReader(), decoder = new TextDecoder();
  let pending = '', finished = false, heard = Date.now(), writing = false;
  // The engine sends an empty line every 30 seconds even when the model hangs, so only real events count.
  // Reading one piece of a long chat can take minutes on the processor; writing one word cannot.
  const next = async () => {
    let timer;
    const left = heard + (writing ? stallMs : stallMs * 3) - Date.now();
    try { return await Promise.race([reader.read(), new Promise((_, no) => { timer = setTimeout(() => no(Object.assign(new EngineError('The local model stopped answering.', 'stopped'), {stalled: true})), Math.max(0, left)); })]); }
    finally { clearTimeout(timer); }
  };
  try {
    for (;;) {
      const {done, value} = await next();
      pending += decoder.decode(value, {stream: !done});
      if (pending.length > 8388608) throw Error('Oversized inference event.');
      const lines = pending.split('\n');
      pending = done ? '' : lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        heard = Date.now();
        if (data === '[DONE]') { if (!finished) throw new EngineError('The local model broke off its reply.', 'stopped'); return; }
        const event = JSON.parse(data);
        if (event.error) throw engineError(event.error, o);
        if (event.prompt_progress) onDelta({progress: event.prompt_progress});
        if (event.usage) {
          onDelta({usage: event.usage, ...(event.timings?.predicted_per_second > 0 ? {speed: event.timings.predicted_per_second} : {})});
          if (event.usage.completion_tokens) onDelta({tokenCount: event.usage.completion_tokens});
        }
        const choice = event.choices?.[0];
        if (choice) {
          if (finished) throw Error('Unexpected data after final inference event.');
          writing = true;
          if (event.timings?.predicted_n > 0) choice.tokenCount = event.timings.predicted_n;
          onDelta(choice);
          if (choice.finish_reason) finished = true;
        }
      }
      if (done) break;
    }
    if (!finished) throw new EngineError('The local model broke off its reply.', 'stopped');
  } finally { await reader.cancel().catch(() => {}); }
}
// The connection broke. Make sure a process that is dying or stuck is gone, so the next request starts a new one.
async function recover(w, stuck) {
  for (let i = 0; i < 25 && !hasExited(w.child) && !stuck; i++) {
    const well = await fetch(w.url + '/health', {headers: auth(w), signal: AbortSignal.timeout(1500)}).then(async r => { await r.body?.cancel(); return r.ok; }, () => false);
    if (well) return;
    await sleep(100);
  }
  if (worker === w && !hasExited(w.child)) await stopWorker().catch(() => {});
}
async function stream(request, signal, onDelta, q = {}, progress = () => {}) {
  const o = options(q), m = MODELS[o.model];
  if (m?.remote === 'jetson') {
    signal.throwIfAborted();
    const origin = await resolveJetsonOrigin(signal);
    progress({state: 'prefill', detail: identity(o) + ' · Jetson 64GB'});
    let own = null;
    const pass = x => { try { onDelta(x); } catch (e) { own = e; throw e; } };
    try {
      const r = await fetch(origin + '/v1/chat/completions', {
        method: 'POST', redirect: 'error', headers: {'Content-Type': 'application/json', Accept: 'text/event-stream'}, signal,
        body: JSON.stringify({cache_prompt: true, ...request, model: m.jetsonModel, quant: m.jetsonQuant, ctx: o.ctx, loops: o.loops, switch_ctx: true, jetson_config: {quant: m.jetsonQuant, ctx: o.ctx, loops: o.loops}, stream: true})
      });
      if (!r.ok || !r.body) {
        const text = await r.text();
        let error = text.slice(0, 600);
        try { error = JSON.parse(text).error ?? error; } catch {}
        throw engineError(error, o, r.status);
      }
      await readEvents(r.body, pass, {o});
    } catch (e) {
      if (own) throw own;
      signal.throwIfAborted();
      if (e instanceof EngineError) throw e;
      throw new EngineError('The connection to the Jetson 64GB API was lost.', 'stopped');
    }
    return;
  }
  return using(o, async () => {
    const w = await ensure(o, signal, progress);
    signal.throwIfAborted();
    progress({state: 'prefill', detail: w.id});
    // Errors raised by onDelta (a turn the reply loop ends itself) must come through unchanged.
    let own = null;
    const pass = x => { try { onDelta(x); } catch (e) { own = e; throw e; } };
    try {
      const r = await fetch(w.url + '/v1/chat/completions', {method: 'POST', redirect: 'error', headers: auth(w), signal,
        body: JSON.stringify({cache_prompt: true, ...request, model: w.alias, stream: true})});
      if (!r.ok || !r.body) {
        const text = await r.text();
        let error = text.slice(0, 600);
        try { error = JSON.parse(text).error ?? error; } catch {}
        throw engineError(error, o, r.status);
      }
      await readEvents(r.body, pass, {o});
    } catch (e) {
      if (own) throw own;
      signal.throwIfAborted();
      if (e instanceof EngineError ? e.code !== 'stopped' : e?.name !== 'TypeError' && !hasExited(w.child)) throw e;
      await recover(w, e.stalled === true || e.cause?.code === 'UND_ERR_HEADERS_TIMEOUT');
      throw new EngineError(w.error || (e instanceof EngineError ? e.message : 'The connection to the local model was lost.'), 'stopped');
    }
  });
}
/** Exact number of tokens this request would take, or null when the engine cannot say. */
async function count(request, signal, q = {}, progress = () => {}) {
  const o = options(q);
  if (MODELS[o.model]?.remote === 'jetson') return null;
  return using(o, async () => {
    const w = await ensure(o, signal, progress);
    try {
      const r = await fetch(w.url + '/v1/chat/completions/input_tokens', {method: 'POST', redirect: 'error', headers: auth(w),
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]), body: JSON.stringify({...request, model: w.alias})});
      if (!r.ok) { await r.body?.cancel(); return null; }
      const n = (await r.json()).input_tokens;
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    } catch { signal.throwIfAborted(); return null; }
  });
}
function rafMmvqEnv(o) {
  if (process.env.GGML_CUDA_RAF_MMVQ === '0') return {GGML_CUDA_RAF_MMVQ: '0'};
  if (o && (o.model === 'q6' || o.model === 'q7' || o.model === 'q8' || o.model === 'q9' || o.model === 'bf')) {
    return {
      GGML_CUDA_RAF_MMVQ: '1',
      GGML_CUDA_RAF_MMVQ_MODE: process.env.GGML_CUDA_RAF_MMVQ_MODE || 'auto',
      ...(o.model === 'bf' ? {GGML_OP_OFFLOAD_MIN_BATCH: process.env.GGML_OP_OFFLOAD_MIN_BATCH || '16'} : {})
    };
  }
  return {};
}
let legacyWaitTimer = null;
function exportLiveState() {
  clearTimeout(idle);
  clearInterval(legacyWaitTimer);
  legacyWaitTimer = null;
  process.removeListener('exit', _onExit);
  return {worker, launch, active, holds, lastUse, lastOptions, children, setbacks, gate, card, known};
}
function adoptLiveState(s) {
  if (!s) return;
  worker = s.worker; launch = s.launch; active = s.active || 0; holds = s.holds || 0;
  lastUse = s.lastUse || 0; lastOptions = s.lastOptions;
  if (s.children) children = s.children;
  if (s.setbacks) setbacks = s.setbacks;
  if (s.gate !== undefined) gate = s.gate;
  if (gate && typeof gate.setDrop === 'function') {
    gate.setDrop(canYield, stopWorker);
  } else if (gate && process.platform === 'win32') {
    // Older gate instance inherited from pre-patch server: watch gpu-wait directly so peer yield still stops our worker.
    const marker = path.join(os.homedir(), '.dory-gui-ai-framework', 'gpu-wait');
    clearInterval(legacyWaitTimer);
    legacyWaitTimer = setInterval(() => {
      if (!worker || !canYield()) return;
      try {
        for (const name of fs.readdirSync(marker)) {
          if (!/^\d+-[0-9a-f]{10}$/.test(name)) continue;
          if (Date.now() - fs.statSync(path.join(marker, name)).mtimeMs < 2500) { release().catch(() => {}); break; }
        }
      } catch {}
    }, 500);
    legacyWaitTimer.unref();
  }
  if (s.card !== undefined) card = s.card;
  // Do not carry over cached `known` sizes across an engine.js hot-swap so planner updates take effect immediately.
  rearm();
}
module.exports = {MODELS, OURO_SIZES, OURO_UI_SIZES, OURO_MAX_LOOPS, current, createGate, shutdown, stream, count, hold, borrow, warm, release, reapZombieWorkers, sizes, launchArgs, ouroLaunchArgs, ouroPython, checkOuroDir, options, readEvents, engineError, plan, startServer, auth, canYield, resolveJetsonOrigin, rafMmvqEnv, exportLiveState, adoptLiveState, EngineError};
