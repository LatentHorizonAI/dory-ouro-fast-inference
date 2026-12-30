'use strict';
// Explicit consultation and safe configuration client for the Jetson Dory 2.0 OpenAI-compatible
// API over the existing loopback SSH tunnel (http://127.0.0.1:8080, fallback http://127.0.0.1:8081).
// Strictly loopback-only, sends no credentials, follows no redirects, never alters the local
// model engine or SG MCP settings, and distinguishes startup-only settings (model/quant, ctx,
// loops) from per-request parameters.

const NAME = 'consult_jetson_bf16';
const DEFAULT_ENDPOINT = 'http://127.0.0.1:8080/v1/chat/completions';
const FALLBACK_ENDPOINT = 'http://127.0.0.1:8081/v1/chat/completions';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const MAX_PROMPT_CHARS = 24000;
const MAX_SYSTEM_CHARS = 4000;
const MAX_MESSAGES = 64;
const MAX_TOTAL_CHARS = 48000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TOKENS = 1024;
const DEFAULT_TEMPERATURE = 0.2;
const DEFAULT_TIMEOUT_SECONDS = 120;
const STATUS_TIMEOUT_MS = 4000;
const CONFIGURE_TIMEOUT_MS = 135000;

const JETSON_CTX_SIZES = Object.freeze([4096, 8192, 16384, 32768, 65536, 131072, 196608, 262144]);
const JETSON_LOOPS = Object.freeze([1, 2, 3, 4]);
const RESTART_REQUIRED_SETTINGS = Object.freeze(['model', 'ctx', 'loops']);
const PER_REQUEST_SETTINGS = Object.freeze(['temperature', 'max_tokens', 'reasoning', 'system']);

const KNOWN_MODELS = Object.freeze([
  Object.freeze({
    quant: 'bf16',
    model_id: 'dory2.0-4b-bf16',
    file: 'NVIDIA-Nemotron-Labs-Dory2.0-4B-BF16.gguf',
    label: '16-bit BF16 (Full Precision)',
    size_gib: 7.68
  }),
  Object.freeze({
    quant: 'q8_0',
    model_id: 'dory2.0-4b-q8_0',
    file: 'NVIDIA-Nemotron-Labs-Dory2.0-4B-Q8_0.gguf',
    label: '8-bit Q8_0 (Near-Lossless)',
    size_gib: 4.09
  }),
  Object.freeze({
    quant: 'q6_k',
    model_id: 'dory2.0-4b-q6_k',
    file: 'NVIDIA-Nemotron-Labs-Dory2.0-4B-Q6_K-Q8IO.gguf',
    label: '6-bit Q6_K-Q8IO (High Quality)',
    size_gib: 3.34
  }),
  Object.freeze({
    quant: 'q5_k_m',
    model_id: 'dory2.0-4b-q5_k_m',
    file: 'NVIDIA-Nemotron-Labs-Dory2.0-4B-Q5_K_M-Q8IO.gguf',
    label: '5-bit Q5_K_M-Q8IO (Balanced)',
    size_gib: 3.05
  }),
  Object.freeze({
    quant: 'dorypack_w4',
    model_id: 'dory2.0-4b-dorypack_w4',
    file: 'NVIDIA-Nemotron-Labs-Dory2.0-4B-DoryPack-W4G64.dpk',
    label: '4-bit DoryPack-W4G64 (Non-GGUF SM-87 CUDA · Fastest Accurate)',
    size_gib: 2.19
  }),
  Object.freeze({
    quant: 'dorypack_w3',
    model_id: 'dory2.0-4b-dorypack_w3',
    file: 'NVIDIA-Nemotron-Labs-Dory2.0-4B-DoryPack-W3G64.dpk',
    label: '3-bit DoryPack-W3G64 (Non-GGUF SM-87 CUDA · Ultra-Fast)',
    size_gib: 1.82
  }),
  Object.freeze({
    quant: 'q4_k_m',
    model_id: 'dory2.0-4b-q4_k_m',
    file: 'NVIDIA-Nemotron-Labs-Dory2.0-4B-Q4_K_M-Q8IO.gguf',
    label: '4-bit Q4_K_M-Q8IO (Fast GGUF)',
    size_gib: 2.79
  }),
  Object.freeze({
    quant: 'q3_k_m',
    model_id: 'dory2.0-4b-q3_k_m',
    file: 'NVIDIA-Nemotron-Labs-Dory2.0-4B-Q3_K_M-Q8IO.gguf',
    label: '3-bit Q3_K_M-Q8IO (Compact GGUF)',
    size_gib: 2.37
  })
]);

const MODEL_BY_QUANT = new Map(KNOWN_MODELS.map(m => [m.quant, m]));
const MODEL_BY_ID = new Map(KNOWN_MODELS.map(m => [m.model_id, m]));
const MODEL_BY_FILE = new Map(KNOWN_MODELS.map(m => [m.file.toLowerCase(), m]));

const QUANT_ALIASES = Object.freeze({
  bf: 'bf16', bf16: 'bf16', '16bit': 'bf16', '16-bit': 'bf16', full: 'bf16',
  jbf: 'bf16', 'jetson-bf16': 'bf16', 'dory2-jetson-bf16': 'bf16', 'dory2.0-4b-bf16': 'bf16',
  q8: 'q8_0', q8_0: 'q8_0', '8bit': 'q8_0', '8-bit': 'q8_0',
  jq8: 'q8_0', 'jetson-q8': 'q8_0', 'dory2-jetson-q8_0': 'q8_0', 'dory2.0-4b-q8_0': 'q8_0',
  q6: 'q6_k', q6_k: 'q6_k', 'q6_k-q8io': 'q6_k', '6bit': 'q6_k', '6-bit': 'q6_k',
  jq6: 'q6_k', 'jetson-q6': 'q6_k', 'dory2-jetson-q6_k': 'q6_k', 'dory2.0-4b-q6_k': 'q6_k',
  q5: 'q5_k_m', q5_k_m: 'q5_k_m', 'q5_k_m-q8io': 'q5_k_m', '5bit': 'q5_k_m', '5-bit': 'q5_k_m',
  jq5: 'q5_k_m', 'jetson-q5': 'q5_k_m', 'dory2-jetson-q5_k_m': 'q5_k_m', 'dory2.0-4b-q5_k_m': 'q5_k_m',
  q4: 'q4_k_m', q4_k_m: 'q4_k_m', 'q4_k_m-q8io': 'q4_k_m', '4bit': 'q4_k_m', '4-bit': 'q4_k_m',
  jq4: 'q4_k_m', 'jetson-q4': 'q4_k_m', 'dory2-jetson-q4_k_m': 'q4_k_m', 'dory2.0-4b-q4_k_m': 'q4_k_m',
  q3: 'q3_k_m', q3_k_m: 'q3_k_m', 'q3_k_m-q8io': 'q3_k_m', '3bit': 'q3_k_m', '3-bit': 'q3_k_m',
  jq3: 'q3_k_m', 'jetson-q3': 'q3_k_m', 'dory2-jetson-q3_k_m': 'q3_k_m', 'dory2.0-4b-q3_k_m': 'q3_k_m',
  dorypack: 'dorypack_w4', dorypack_w4: 'dorypack_w4', 'dorypack-w4': 'dorypack_w4', dorypack_w4g64: 'dorypack_w4',
  dpk: 'dorypack_w4', dpk4: 'dorypack_w4', w4g64: 'dorypack_w4', jdpk: 'dorypack_w4',
  'jetson-dorypack': 'dorypack_w4', 'dory2-jetson-dorypack_w4': 'dorypack_w4', 'dory2.0-4b-dorypack_w4': 'dorypack_w4',
  dorypack3: 'dorypack_w3', dorypack_w3: 'dorypack_w3', 'dorypack-w3': 'dorypack_w3', dorypack_w3g64: 'dorypack_w3',
  dpk3: 'dorypack_w3', w3g64: 'dorypack_w3', jdpk3: 'dorypack_w3',
  'jetson-dorypack3': 'dorypack_w3', 'dory2-jetson-dorypack_w3': 'dorypack_w3', 'dory2.0-4b-dorypack_w3': 'dorypack_w3'
});

const FORBIDDEN_KEYS = ['url', 'endpoint', 'host', 'baseUrl', 'base_url', 'headers', 'authorization'];
const object = x => Boolean(x) && typeof x === 'object' && !Array.isArray(x);

function makeError(message, {code = null, status = 400, details = null} = {}) {
  const err = Error(message);
  if (code) err.code = code;
  if (status) err.status = status;
  if (details) err.details = details;
  return err;
}

function virtualLayersForLoops(loops) {
  if (!JETSON_LOOPS.includes(loops)) return null;
  return 14 + 24 * loops + 14;
}

function assertLoopbackUrl(raw) {
  let u;
  try { u = new URL(String(raw || '')); }
  catch { throw makeError('Jetson API endpoint must be a valid loopback http:// URL.'); }
  if (u.protocol !== 'http:') throw makeError('Jetson API endpoint must use http:// on loopback only.');
  if (u.username || u.password) throw makeError('Jetson API endpoint must not include credentials.');
  if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) {
    throw makeError('Jetson API endpoint must be loopback-only (127.0.0.1, localhost, or [::1]).');
  }
  return u;
}

function rejectForbiddenKeys(input) {
  for (const forbidden of FORBIDDEN_KEYS) {
    if (Object.hasOwn(input, forbidden)) {
      throw makeError('Target endpoint and headers are fixed to the loopback Jetson tunnel and cannot be overridden.');
    }
  }
}

async function readBoundedText(res, maxBytes = MAX_RESPONSE_BYTES) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw makeError('Jetson API response exceeded size limit.', {status: 502});
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function cleanText(value, max, label) {
  if (typeof value !== 'string') throw makeError(label + ' must be a string.');
  const trimmed = value.replace(/\0/g, '').trim();
  if (trimmed.length > max) throw makeError(label + ' is too long (max ' + max + ' characters).');
  return trimmed;
}

function normalizeModelChoice(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw makeError('Jetson model must be a string (e.g. bf16, q8_0, q6_k, q5_k_m, q4_k_m, q3_k_m, dorypack_w4, dorypack_w3, or complete model filename).');
  const s = raw.replace(/\0/g, '').trim();
  if (!s) return null;
  if (/[/\\]|\.\./.test(s)) throw makeError('Jetson model must be a model key or plain filename without path separators.');
  const lower = s.toLowerCase();
  if (lower.endsWith('.partial') || lower.endsWith('.tmp')) {
    throw makeError('Incomplete .partial model files cannot be loaded on the Jetson.');
  }
  const alias = QUANT_ALIASES[lower];
  if (alias && MODEL_BY_QUANT.has(alias)) return MODEL_BY_QUANT.get(alias);
  if (MODEL_BY_ID.has(lower)) return MODEL_BY_ID.get(lower);
  if (MODEL_BY_FILE.has(lower)) return MODEL_BY_FILE.get(lower);
  throw makeError('Unknown Jetson model "' + s + '". Choose bf16, q8_0, q6_k, q5_k_m, q4_k_m, q3_k_m, dorypack_w4, dorypack_w3, or one of the complete Dory 2.0 4B model filenames.');
}

function normalizeCtxChoice(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || !JETSON_CTX_SIZES.includes(n)) {
    throw makeError('Jetson context length must be one of: ' + JETSON_CTX_SIZES.map(v => (v / 1024) + 'K').join(', ') + '.');
  }
  return n;
}

function normalizeLoopsChoice(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || !JETSON_LOOPS.includes(n)) {
    throw makeError('Jetson passes/loops must be 1, 2, 3, or 4.');
  }
  return n;
}

function normalizeConfigInput(input) {
  if (!object(input)) throw makeError('Jetson configuration input must be a JSON object.');
  rejectForbiddenKeys(input);
  const model = normalizeModelChoice(input.model ?? input.quant);
  const ctx = normalizeCtxChoice(input.ctx ?? input.context_length);
  const loops = normalizeLoopsChoice(input.loops ?? input.passes);
  if (input.allow_restart !== undefined && typeof input.allow_restart !== 'boolean') {
    throw makeError('allow_restart must be true or false.');
  }
  return {
    model,
    ctx,
    loops,
    allowRestart: input.allow_restart === true
  };
}

function normalizeInput(input) {
  if (!object(input)) throw makeError('Consultation input must be a JSON object.');
  rejectForbiddenKeys(input);

  const requestedModel = normalizeModelChoice(input.model ?? input.quant);
  const requestedCtx = normalizeCtxChoice(input.ctx ?? input.context_length);
  const requestedLoops = normalizeLoopsChoice(input.loops ?? input.passes);

  const hasMessages = Array.isArray(input.messages);
  const hasPrompt = typeof input.prompt === 'string' && input.prompt.trim().length > 0;
  if (!hasMessages && !hasPrompt) throw makeError('Provide a non-empty prompt to consult Jetson.');

  const messages = [];
  let totalChars = 0;

  if (input.system !== undefined && input.system !== null && input.system !== '') {
    const sys = cleanText(input.system, MAX_SYSTEM_CHARS, 'System instruction');
    if (sys) {
      messages.push({role: 'system', content: sys});
      totalChars += sys.length;
    }
  }

  if (hasMessages) {
    if (!input.messages.length || input.messages.length > MAX_MESSAGES) {
      throw makeError('Provide between 1 and ' + MAX_MESSAGES + ' messages.');
    }
    for (const m of input.messages) {
      if (!object(m) || !['user', 'assistant', 'system'].includes(m.role)) {
        throw makeError('Each message must have role user, assistant, or system.');
      }
      const content = cleanText(m.content, MAX_PROMPT_CHARS, 'Message content');
      if (!content) continue;
      if (m.role === 'system' && messages.some(x => x.role === 'system')) continue;
      totalChars += content.length;
      if (totalChars > MAX_TOTAL_CHARS) throw makeError('Consultation messages exceed maximum total length.');
      messages.push({role: m.role, content});
    }
  }

  if (hasPrompt) {
    const prompt = cleanText(input.prompt, MAX_PROMPT_CHARS, 'Prompt');
    totalChars += prompt.length;
    if (totalChars > MAX_TOTAL_CHARS) throw makeError('Consultation prompt exceeds maximum total length.');
    messages.push({role: 'user', content: prompt});
  }

  if (!messages.some(m => m.role === 'user')) {
    throw makeError('Provide at least one non-empty user message to consult Jetson.');
  }

  let maxTokens = DEFAULT_MAX_TOKENS;
  if (input.max_tokens !== undefined && input.max_tokens !== null) {
    const n = Number(input.max_tokens);
    if (!Number.isSafeInteger(n) || n < 1 || n > 8192) throw makeError('max_tokens must be a whole number from 1 to 8192.');
    maxTokens = n;
  }

  let temperature = DEFAULT_TEMPERATURE;
  if (input.temperature !== undefined && input.temperature !== null) {
    const t = Number(input.temperature);
    if (!Number.isFinite(t) || t < 0 || t > 2) throw makeError('temperature must be a number between 0 and 2.');
    temperature = t;
  }

  let reasoning = false;
  if (input.reasoning !== undefined && input.reasoning !== null) {
    if (typeof input.reasoning !== 'boolean') throw makeError('reasoning must be true or false.');
    reasoning = input.reasoning;
  }

  let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
  if (input.timeout_seconds !== undefined && input.timeout_seconds !== null) {
    const s = Number(input.timeout_seconds);
    if (!Number.isSafeInteger(s) || s < 5 || s > 300) throw makeError('timeout_seconds must be a whole number from 5 to 300.');
    timeoutSeconds = s;
  }

  return {
    messages,
    maxTokens,
    temperature,
    reasoning,
    timeoutSeconds,
    requestedModel,
    requestedCtx,
    requestedLoops
  };
}

function modelInfoFromAny(val) {
  if (!val || typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  const base = trimmed.split(/[\\/]/).pop();
  try { return normalizeModelChoice(base); } catch {}
  try { return normalizeModelChoice(trimmed); } catch {}
  return null;
}

function normalizeAvailableModels(rawQuants, activeQuant) {
  const list = [];
  if (Array.isArray(rawQuants) && rawQuants.length) {
    for (const q of rawQuants) {
      if (!object(q)) continue;
      const file = String(q.filename || q.file || '').trim();
      if (file.toLowerCase().endsWith('.partial') || file.toLowerCase().endsWith('.tmp')) continue;
      const known = modelInfoFromAny(q.quant || q.model_id || file);
      const quant = String(q.quant || known?.quant || '').trim().toLowerCase();
      if (!quant) continue;
      list.push({
        quant,
        model_id: String(q.model_id || known?.model_id || ('dory2.0-4b-' + quant)),
        file: file || known?.file || '',
        label: String(q.label || known?.label || quant.toUpperCase()),
        size_gib: Number.isFinite(Number(q.size_gib)) ? Number(q.size_gib) : (known?.size_gib ?? null),
        active: quant === activeQuant
      });
    }
  }
  if (!list.length) {
    return KNOWN_MODELS.map(m => ({...m, active: m.quant === activeQuant}));
  }
  return list;
}

const toolSpec = {
  type: 'function',
  function: {
    name: NAME,
    description: 'Jetson Dory (127.0.0.1:8080): consult, status, or configure(model,ctx,loops,allow_restart).',
    parameters: {
      type: 'object',
      properties: {
        action: {type: 'string', enum: ['consult', 'status', 'configure']},
        prompt: {type: 'string'},
        model: {type: 'string'},
        ctx: {type: 'integer'},
        loops: {type: 'integer'},
        allow_restart: {type: 'boolean'},
        reasoning: {type: 'boolean'}
      }
    }
  }
};

function createJetsonConsult({
  endpoint = process.env.DORY_JETSON_URL || DEFAULT_ENDPOINT,
  fetchImpl = fetch,
  controlRunner = null
} = {}) {
  const parsed = assertLoopbackUrl(endpoint);
  const chatUrl = parsed.toString();
  const endpoints = !process.env.DORY_JETSON_URL && chatUrl === DEFAULT_ENDPOINT ? [chatUrl, 'http://127.0.0.1:8082/v1/chat/completions', FALLBACK_ENDPOINT] : [chatUrl];
  const headers = {'Content-Type': 'application/json', Accept: 'application/json'};

  async function fetchJson(url, {method = 'GET', body = null, timeoutMs = STATUS_TIMEOUT_MS, signal} = {}) {
    assertLoopbackUrl(url);
    const limit = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, limit]) : limit;
    const init = {
      method,
      redirect: 'error',
      headers: body !== null ? headers : {Accept: 'application/json'},
      signal: combined
    };
    if (body !== null) init.body = JSON.stringify(body);
    const res = await fetchImpl(url, init);
    const text = await readBoundedText(res, 512 * 1024);
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    return {res, data, text};
  }

  async function probeSlots(origin, signal) {
    try {
      const {res, data} = await fetchJson(new URL('/slots', origin).toString(), {signal});
      if (!res.ok || !Array.isArray(data)) return {slots: null, busy: false, slotCtx: null};
      const busy = data.some(s => Boolean(s && s.is_processing));
      const ctxs = data.map(s => Number(s?.n_ctx)).filter(n => Number.isSafeInteger(n) && n > 0);
      return {
        slots: data.map(s => ({
          id: s?.id ?? 0,
          n_ctx: Number.isSafeInteger(Number(s?.n_ctx)) ? Number(s.n_ctx) : null,
          is_processing: Boolean(s?.is_processing)
        })),
        busy,
        slotCtx: ctxs[0] ?? null
      };
    } catch (e) {
      if (signal?.aborted) throw e;
      return {slots: null, busy: false, slotCtx: null};
    }
  }

  async function probeEndpoint(ep, {signal, includeControl = false} = {}) {
    const origin = new URL(ep).origin;
    let managed = false;
    let apiStatus = null;
    try {
      const st = await fetchJson(new URL('/api/status', origin).toString(), {signal});
      if (st.res.ok && object(st.data) && object(st.data.active)) {
        managed = true;
        apiStatus = st.data;
      }
    } catch (e) {
      if (signal?.aborted) throw e;
    }

    let modelsData = null;
    if (!managed) {
      const m = await fetchJson(new URL('/v1/models', origin).toString(), {signal});
      if (!m.res.ok) throw makeError('HTTP ' + m.res.status, {status: 502});
      modelsData = m.data;
    }

    const slotInfo = await probeSlots(origin, signal);

    let model = null;
    let quant = null;
    let modelFile = null;
    let ctx = slotInfo.slotCtx;
    let loops = null;
    let kvCache = null;
    let pid = null;
    let loadMs = null;
    let switching = false;
    let models = [];
    let availableModels = [];
    let contextChoices = [...JETSON_CTX_SIZES];
    let loopChoices = [...JETSON_LOOPS];

    if (managed && apiStatus) {
      const a = apiStatus.active;
      const known = modelInfoFromAny(a.quant || a.model_id || a.filename);
      quant = String(a.quant || known?.quant || '').trim().toLowerCase() || null;
      model = String(a.model_id || known?.model_id || '') || null;
      modelFile = String(a.filename || known?.file || '') || null;
      if (Number.isSafeInteger(Number(a.ctx)) && Number(a.ctx) > 0) ctx = Number(a.ctx);
      if (Number.isSafeInteger(Number(a.loops)) && JETSON_LOOPS.includes(Number(a.loops))) loops = Number(a.loops);
      if (typeof a.kv_cache === 'string') kvCache = a.kv_cache;
      if (Number.isSafeInteger(Number(apiStatus.pid))) pid = Number(apiStatus.pid);
      if (Number.isSafeInteger(Number(a.load_ms))) loadMs = Number(a.load_ms);
      switching = Boolean(apiStatus.switching);
      availableModels = normalizeAvailableModels(apiStatus.available_quants, quant);
      models = availableModels.map(x => x.model_id);
      if (Array.isArray(apiStatus.context_choices) && apiStatus.context_choices.length) {
        const valid = apiStatus.context_choices.map(Number).filter(n => Number.isSafeInteger(n) && JETSON_CTX_SIZES.includes(n));
        if (valid.length) contextChoices = valid;
      }
      if (Array.isArray(apiStatus.loop_choices) && apiStatus.loop_choices.length) {
        const valid = apiStatus.loop_choices.map(Number).filter(n => Number.isSafeInteger(n) && JETSON_LOOPS.includes(n));
        if (valid.length) loopChoices = valid;
      }
    } else if (object(modelsData)) {
      const entries = Array.isArray(modelsData.data) ? modelsData.data : [];
      const activeEntry = entries.find(x => x?.active === true) || entries[0] || null;
      models = entries.map(x => x?.id).filter(id => typeof id === 'string' && id);
      if (!models.length && Array.isArray(modelsData.models)) {
        models = modelsData.models.map(x => x?.model || x?.name).filter(id => typeof id === 'string' && id);
      }
      model = activeEntry?.id || models[0] || null;
      const known = modelInfoFromAny(activeEntry?.quant || model);
      quant = known?.quant || null;
      modelFile = known?.file || (model ? String(model).split(/[\\/]/).pop() : null);
      const metaCtx = Number(activeEntry?.meta?.n_ctx ?? activeEntry?.context_length);
      if (!ctx && Number.isSafeInteger(metaCtx) && metaCtx > 0) ctx = metaCtx;
      const metaLoops = Number(activeEntry?.loops ?? activeEntry?.meta?.loops ?? modelsData.active_config?.loops);
      if (Number.isSafeInteger(metaLoops) && JETSON_LOOPS.includes(metaLoops)) loops = metaLoops;
      availableModels = normalizeAvailableModels(null, quant);
    }

    let controlAvailable = managed;
    let controlMode = managed ? 'http-api' : 'none';
    let controlNote = managed
      ? 'Managed Jetson API (/api/config) is active on loopback; safe restarts for model/ctx/loops are supported when idle.'
      : 'Jetson is running single-model llama-server without /api/config. Changing model/quant, context length, or loops requires a safe server restart.';

    if (!managed && includeControl && typeof controlRunner === 'function') {
      try {
        const ctrl = await controlRunner({action: 'status', signal});
        if (object(ctrl) && ctrl.ok) {
          controlAvailable = true;
          controlMode = 'custom';
          controlNote = 'Jetson safe-restart controller is available.';
          if (ctrl.model) {
            const known = modelInfoFromAny(ctrl.model);
            if (known) { quant = known.quant; model = known.model_id; modelFile = known.file; }
          }
          if (Number.isSafeInteger(Number(ctrl.ctx))) ctx = Number(ctrl.ctx);
          if (Number.isSafeInteger(Number(ctrl.loops)) && JETSON_LOOPS.includes(Number(ctrl.loops))) loops = Number(ctrl.loops);
          if (Array.isArray(ctrl.available_models) && ctrl.available_models.length) {
            availableModels = normalizeAvailableModels(ctrl.available_models, quant);
          }
        }
      } catch (e) {
        if (signal?.aborted) throw e;
        controlNote = String(e?.message || controlNote);
      }
    }

    return {
      ok: true,
      reachable: true,
      endpoint: ep,
      origin,
      managed,
      model,
      quant,
      model_file: modelFile,
      models,
      available_models: availableModels,
      ctx,
      context_choices: contextChoices,
      loops,
      loop_choices: loopChoices,
      virtual_layers: virtualLayersForLoops(loops),
      kv_cache: kvCache,
      pid,
      load_ms: loadMs,
      busy: Boolean(slotInfo.busy || switching),
      switching,
      ...(slotInfo.slots ? {slots: slotInfo.slots} : {}),
      control_available: controlAvailable,
      control_mode: controlMode,
      control_note: controlNote,
      capabilities: {
        restart_required: [...RESTART_REQUIRED_SETTINGS],
        per_request: [...PER_REQUEST_SETTINGS],
        supported_ctx: contextChoices,
        supported_loops: loopChoices
      }
    };
  }

  async function discover(opts = {}) {
    let lastErr = null;
    for (const ep of endpoints) {
      try {
        return await probeEndpoint(ep, opts);
      } catch (e) {
        if (opts.signal?.aborted) throw e;
        lastErr = e;
      }
    }
    throw lastErr || makeError('Unreachable', {status: 502});
  }

  async function status({signal, includeControl = false} = {}) {
    try {
      return await discover({signal, includeControl});
    } catch (e) {
      if (signal?.aborted) throw e;
      return {
        ok: false,
        reachable: false,
        endpoint: chatUrl,
        origin: parsed.origin,
        managed: false,
        model: null,
        quant: null,
        model_file: null,
        models: [],
        available_models: KNOWN_MODELS.map(m => ({...m, active: false})),
        ctx: null,
        context_choices: [...JETSON_CTX_SIZES],
        loops: null,
        loop_choices: [...JETSON_LOOPS],
        virtual_layers: null,
        busy: false,
        control_available: false,
        control_mode: 'none',
        capabilities: {
          restart_required: [...RESTART_REQUIRED_SETTINGS],
          per_request: [...PER_REQUEST_SETTINGS],
          supported_ctx: [...JETSON_CTX_SIZES],
          supported_loops: [...JETSON_LOOPS]
        },
        error: 'Could not reach the Jetson API at ' + endpoints.join(' or ') + '. Check that the loopback SSH tunnel is running.'
      };
    }
  }

  function diffChanges(live, target) {
    const changes = [];
    if (target.model) {
      const liveKnown = modelInfoFromAny(live.quant || live.model_file || live.model);
      if (!liveKnown || liveKnown.quant !== target.model.quant) changes.push('model');
    }
    if (target.ctx !== null && live.ctx !== target.ctx) changes.push('ctx');
    if (target.loops !== null && live.loops !== target.loops) changes.push('loops');
    return changes;
  }

  async function configure(input, {signal} = {}) {
    const req = normalizeConfigInput(input);
    signal?.throwIfAborted();
    if (!req.model && req.ctx === null && req.loops === null) {
      return status({signal, includeControl: true});
    }

    const live = await status({signal, includeControl: true});
    if (!live.reachable) {
      throw makeError(live.error || 'Could not reach the Jetson API.', {code: 'UNREACHABLE', status: 502});
    }

    const changes = diffChanges(live, req);
    const requested = {
      model: req.model ? req.model.model_id : live.model,
      quant: req.model ? req.model.quant : live.quant,
      model_file: req.model ? req.model.file : live.model_file,
      ctx: req.ctx ?? live.ctx,
      loops: req.loops ?? live.loops,
      virtual_layers: virtualLayersForLoops(req.loops ?? live.loops)
    };
    const current = {
      model: live.model,
      quant: live.quant,
      model_file: live.model_file,
      ctx: live.ctx,
      loops: live.loops,
      virtual_layers: live.virtual_layers,
      busy: live.busy
    };

    if (!changes.length) {
      return {
        ok: true,
        restarted: false,
        unchanged: true,
        restart_required: false,
        verified: true,
        endpoint: live.endpoint,
        changes_required: [],
        current,
        requested,
        model: live.model,
        quant: live.quant,
        model_file: live.model_file,
        ctx: live.ctx,
        loops: live.loops,
        virtual_layers: live.virtual_layers,
        note: 'Jetson is already running with the requested model, context length, and loop count; no restart needed.'
      };
    }

    if (live.busy) {
      throw makeError(
        'Jetson is currently processing an active request. Refusing to restart while busy so the running work is not interrupted.',
        {code: 'BUSY', status: 409, details: {changes_required: changes, current, requested}}
      );
    }

    if (!req.allowRestart) {
      return {
        ok: true,
        restarted: false,
        unchanged: false,
        restart_required: true,
        verified: false,
        endpoint: live.endpoint,
        changes_required: changes,
        current,
        requested,
        control_available: live.control_available,
        control_mode: live.control_mode,
        note: 'Changing ' + changes.join(', ') + ' requires a safe Jetson llama-server restart (startup-only settings). Pass allow_restart: true when idle to apply.'
      };
    }

    if (!live.control_available) {
      throw makeError(
        live.control_note || 'Safe restart controller is not available on this Jetson endpoint.',
        {code: 'NOT_INSTALLED', status: 501, details: {changes_required: changes, current, requested}}
      );
    }

    if (live.managed) {
      const payload = {};
      if (req.model) payload.quant = req.model.quant;
      if (req.ctx !== null) payload.ctx = req.ctx;
      if (req.loops !== null) payload.loops = req.loops;

      const {res, data, text} = await fetchJson(new URL('/api/config', live.origin).toString(), {
        method: 'POST',
        body: payload,
        timeoutMs: CONFIGURE_TIMEOUT_MS,
        signal
      });
      if (!res.ok) {
        const detail = String(data?.error?.message ?? data?.error ?? text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
        throw makeError('Jetson API returned HTTP ' + res.status + ' while reconfiguring' + (detail ? ': ' + detail : '.'), {
          code: res.status === 409 ? 'BUSY' : 'CONFIGURE_FAILED',
          status: res.status >= 400 && res.status < 600 ? res.status : 502
        });
      }
    } else if (typeof controlRunner === 'function') {
      const ctrlRes = await controlRunner({
        action: 'apply',
        model: requested.model_file,
        quant: requested.quant,
        ctx: requested.ctx,
        loops: requested.loops,
        signal
      });
      if (!object(ctrlRes) || !ctrlRes.ok) {
        throw makeError(String(ctrlRes?.error || 'Jetson safe restart failed.'), {
          code: ctrlRes?.code || 'CONFIGURE_FAILED',
          status: ctrlRes?.code === 'BUSY' ? 409 : 502
        });
      }
    }

    // Independently re-verify post-restart active state and /slots on loopback
    const after = await probeEndpoint(live.endpoint, {signal, includeControl: true});
    const mismatches = [];
    if (req.model && after.quant !== req.model.quant) {
      mismatches.push('model (expected ' + req.model.quant + ', got ' + (after.quant || after.model || 'unknown') + ')');
    }
    if (req.ctx !== null) {
      if (after.ctx !== req.ctx) mismatches.push('ctx (expected ' + req.ctx + ', got ' + after.ctx + ')');
      const slotCtx = after.slots?.[0]?.n_ctx;
      if (Number.isSafeInteger(slotCtx) && slotCtx !== req.ctx) {
        mismatches.push('slot n_ctx (expected ' + req.ctx + ', got ' + slotCtx + ')');
      }
    }
    if (req.loops !== null && after.loops !== req.loops) {
      mismatches.push('loops (expected ' + req.loops + ', got ' + after.loops + ')');
    }
    if (mismatches.length) {
      throw makeError('Jetson restarted, but post-restart verification failed: ' + mismatches.join('; ') + '.', {
        code: 'VERIFY_FAILED',
        status: 502,
        details: {after, requested}
      });
    }

    return {
      ok: true,
      restarted: true,
      unchanged: false,
      restart_required: true,
      verified: true,
      endpoint: after.endpoint,
      changes_applied: changes,
      model: after.model,
      quant: after.quant,
      model_file: after.model_file,
      ctx: after.ctx,
      loops: after.loops,
      virtual_layers: after.virtual_layers,
      kv_cache: after.kv_cache,
      pid: after.pid,
      load_ms: after.load_ms,
      busy: after.busy,
      available_models: after.available_models
    };
  }

  async function consult(input, {signal} = {}) {
    const {
      messages,
      maxTokens,
      temperature,
      reasoning,
      timeoutSeconds,
      requestedModel,
      requestedCtx,
      requestedLoops
    } = normalizeInput(input);
    const started = Date.now();
    signal?.throwIfAborted();

    let live = null;
    try {
      live = await discover({signal, includeControl: false});
    } catch (e) {
      if (signal?.aborted) throw e;
    }

    if (requestedModel || requestedCtx !== null || requestedLoops !== null) {
      if (!live) {
        throw makeError(
          'Cannot verify requested model/ctx/loops while Jetson status is unreachable. Changing model, ctx, or loops requires a safe server restart via action "configure".',
          {status: 502}
        );
      }
      const mismatches = diffChanges(live, {model: requestedModel, ctx: requestedCtx, loops: requestedLoops});
      if (mismatches.length) {
        throw makeError(
          'Jetson ' + mismatches.join(', ') + ' cannot be changed per-request (startup-only setting; currently ' +
          (live.quant || live.model || 'unknown') + ', ctx=' + (live.ctx ?? 'unknown') + ', loops=' + (live.loops ?? 'unknown') +
          '). Use Jetson settings or action "configure" with allow_restart: true when Jetson is idle.',
          {code: 'RESTART_REQUIRED', status: 409, details: {mismatches, active: {model: live.model, quant: live.quant, ctx: live.ctx, loops: live.loops}}}
        );
      }
    }

    const activeUrl = live?.endpoint || chatUrl;
    const activeModel = live?.model || 'jetson-bf16';

    const limit = AbortSignal.timeout(timeoutSeconds * 1000);
    const combined = signal ? AbortSignal.any([signal, limit]) : limit;
    let res;
    try {
      res = await fetchImpl(activeUrl, {
        method: 'POST',
        redirect: 'error',
        headers,
        signal: combined,
        body: JSON.stringify({
          model: activeModel,
          messages,
          stream: false,
          temperature,
          max_tokens: maxTokens,
          chat_template_kwargs: {enable_thinking: reasoning}
        })
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      if (limit.aborted) throw makeError('Jetson consultation timed out after ' + timeoutSeconds + ' seconds.', {status: 502});
      throw makeError('Could not reach the Jetson API at ' + endpoints.join(' or ') + '. Check that the loopback SSH tunnel is running.', {status: 502});
    }

    const raw = await readBoundedText(res);
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch {}

    if (!res.ok) {
      const detail = String(data?.error?.message ?? data?.error ?? raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
      throw makeError('Jetson API returned HTTP ' + res.status + (detail ? ': ' + detail : '.'), {status: 502});
    }
    if (!object(data) || !Array.isArray(data.choices) || !object(data.choices[0])) {
      throw makeError('Jetson API returned an unexpected response shape.', {status: 502});
    }

    const choice = data.choices[0];
    const msg = object(choice.message) ? choice.message : {};
    const reply = typeof msg.content === 'string' ? msg.content.trim() : '';
    const reasoningText = typeof msg.reasoning_content === 'string' ? msg.reasoning_content.trim() : '';
    if (!reply && !reasoningText) throw makeError('Jetson API returned an empty reply.', {status: 502});

    const speed = Number(data.timings?.predicted_per_second);
    const usage = object(data.usage) ? {
      ...(Number.isSafeInteger(data.usage.prompt_tokens) ? {prompt_tokens: data.usage.prompt_tokens} : {}),
      ...(Number.isSafeInteger(data.usage.completion_tokens) ? {completion_tokens: data.usage.completion_tokens} : {}),
      ...(Number.isSafeInteger(data.usage.total_tokens) ? {total_tokens: data.usage.total_tokens} : {})
    } : null;

    const jMeta = object(data.jetson) ? data.jetson : null;
    const effQuant = jMeta?.quant || live?.quant || null;
    const effCtx = Number.isSafeInteger(Number(jMeta?.ctx)) ? Number(jMeta.ctx) : (live?.ctx ?? null);
    const effLoops = Number.isSafeInteger(Number(jMeta?.loops)) ? Number(jMeta.loops) : (live?.loops ?? null);

    return {
      ok: true,
      source: 'jetson-bf16',
      endpoint: activeUrl,
      model: typeof data.model === 'string' && data.model ? data.model : activeModel,
      ...(effQuant ? {quant: effQuant} : {}),
      ...(effCtx !== null ? {ctx: effCtx} : {}),
      ...(effLoops !== null ? {loops: effLoops, virtual_layers: virtualLayersForLoops(effLoops)} : {}),
      reply: reply || reasoningText,
      ...(reasoningText ? {reasoning: reasoningText} : {}),
      finish_reason: typeof choice.finish_reason === 'string' ? choice.finish_reason : 'stop',
      ...(usage && Object.keys(usage).length ? {usage} : {}),
      ...(Number.isFinite(speed) && speed > 0 ? {tokens_per_second: Number(speed.toFixed(2))} : {}),
      durationMs: Date.now() - started
    };
  }

  const enabled = q => q?.tools === true && q.jetson !== false;
  const isMutation = args => object(args) && args.action === 'configure' && args.allow_restart === true;

  return {
    NAME,
    endpoint: chatUrl,
    tools: [toolSpec],
    owns: name => name === NAME,
    isMutation,
    enabled,
    promptLine: () => '',
    status,
    configure,
    consult,
    async execute(name, args, opts = {}) {
      if (name !== NAME) throw makeError('Unknown tool: ' + name);
      if (!object(args)) throw makeError('Tool arguments must be a JSON object.');
      const action = args.action || 'consult';
      if (action === 'status') return status({signal: opts.signal, includeControl: true});
      if (action === 'configure') return configure(args, opts);
      if (action === 'consult') return consult(args, opts);
      throw makeError('Unknown action "' + action + '". Use "consult", "status", or "configure".');
    }
  };
}

const defaultClient = createJetsonConsult();

module.exports = {
  ...defaultClient,
  NAME,
  DEFAULT_ENDPOINT,
  FALLBACK_ENDPOINT,
  JETSON_CTX_SIZES,
  JETSON_LOOPS,
  KNOWN_MODELS,
  RESTART_REQUIRED_SETTINGS,
  PER_REQUEST_SETTINGS,
  virtualLayersForLoops,
  assertLoopbackUrl,
  normalizeModelChoice,
  normalizeCtxChoice,
  normalizeLoopsChoice,
  normalizeConfigInput,
  normalizeInput,
  createJetsonConsult
};
