'use strict';
// Lets Dory work with pictures (Scott, 2026-12-27). Dory only reads text, so a second model on this PC
// (Gemma 4 E4B) looks at the picture and writes down what it shows. Pictures never leave the computer.
// The graphics card holds one model at a time: Dory makes room, Gemma looks, Dory loads again.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {confirmedStop} = require('./confirmed-stop.cjs');

const folder = process.env.DORY_VISION_DIR || path.join(os.homedir(), '.lmstudio', 'models', 'lmstudio-community', 'gemma-4-E4B-it-GGUF');
const MODEL = path.join(folder, 'gemma-4-E4B-it-Q4_K_M.gguf'), EYES = path.join(folder, 'mmproj-gemma-4-E4B-it-BF16.gguf');
const MAX_BYTES = 16 * 1024 * 1024, KEEP_BYTES = 600 * 1024 * 1024, KEEP_MS = 90 * 86400000;
const oneLine = s => String(s ?? '').replace(/\s+/g, ' ').trim();

const SPEC = {type: 'function', function: {
  name: 'look_at_picture',
  description: 'Look again at a picture the user attached and answer one question about it. Use it only when the description in the chat lacks the detail; it takes about half a minute.',
  parameters: {type: 'object', properties: {
    picture: {type: 'integer', minimum: 1, description: 'Number of the picture, as in [Picture 1]'},
    question: {type: 'string', minLength: 1, maxLength: 1000, description: 'What to find out'}
  }, required: ['picture', 'question'], additionalProperties: false}
}};

/** Type and size of a PNG or JPEG, or null. The page converts every other format first. */
function inspect(b) {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a && b.toString('latin1', 12, 16) === 'IHDR')
    return {ext: 'png', type: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20)};
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length;) {
      if (b[i] !== 0xff) { i++; continue; }
      const mark = b[i + 1];
      if (mark === 0xff) { i++; continue; }
      if (mark >= 0xc0 && mark <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(mark)) return {ext: 'jpg', type: 'image/jpeg', width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5)};
      i += mark === 0x01 || (mark >= 0xd0 && mark <= 0xd9) ? 2 : 2 + b.readUInt16BE(i + 2);
    }
  }
  return null;
}
function helperArgs(roomy) {
  return (port, alias) => ['--model', MODEL, '--mmproj', EYES, '--alias', alias, '--host', '127.0.0.1', '--port', String(port), '--offline', '--no-ui',
    '--parallel', '1', '--ctx-size', '8192', '--batch-size', '2048', '--ubatch-size', '512', '--threads', '6', '--flash-attn', 'on', '--no-context-shift',
    '--jinja', '--reasoning', 'off', '--cache-ram', '0', '--ctx-checkpoints', '0', '--lazy-mode', 'on',
    ...(roomy ? ['--fit', 'off', '--gpu-layers', 'all'] : ['--fit', 'on', '--fit-target', '1100']),
    '--mmproj-offload', '--image-max-tokens', '1120'];
}
const describePrompt = question => 'You are the eyes of an assistant that cannot see pictures. Describe this picture so that it can help the user.\n' +
  'Begin with one sentence that says what it is. Then give the details that matter: people, objects, colours, numbers, positions and layout. ' +
  'Copy all readable text exactly, in reading order. For a screenshot, name the program and give its windows, buttons, messages and errors. ' +
  'If something is too small or unclear, say so instead of guessing.\n' +
  (question ? 'The user sent this message with the picture: "' + question + '"\nInclude everything needed to answer it, but do not answer it yourself.' : '');
const askPrompt = question => 'Answer this question from the picture only. Be exact with text, numbers and colours. If the picture does not show it, say so.\nQuestion: ' + question;

function createVision({engine, root = path.join(os.homedir(), '.dory-gui-ai-framework', 'pictures')} = {}) {
  const known = new Map();        // picture + question -> answer, for this run of the app
  const valid = id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
  function find(id) {
    if (!valid(id)) return null;
    for (const [ext, type] of [['png', 'image/png'], ['jpg', 'image/jpeg']]) {
      const file = path.join(root, id + '.' + ext);
      if (fs.existsSync(file)) return {file, type};
    }
    return null;
  }
  function prune() {
    try {
      const all = fs.readdirSync(root).filter(n => /^[a-f0-9]{32}\.(?:png|jpg)$/.test(n)).map(n => { const file = path.join(root, n), s = fs.statSync(file); return {file, size: s.size, at: s.mtimeMs}; }).sort((a, b) => b.at - a.at);
      let total = 0;
      for (const f of all) { total += f.size; if (total > KEEP_BYTES || Date.now() - f.at > KEEP_MS) fs.unlinkSync(f.file); }
    } catch {}
  }
  function save(bytes) {
    if (bytes.length > MAX_BYTES) throw Error('This picture is too large.');
    const info = inspect(bytes);
    if (!info || !info.width || !info.height || info.width > 16384 || info.height > 16384) throw Error('This picture could not be read. Use a PNG or JPEG file.');
    const id = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 32), file = path.join(root, id + '.' + info.ext);
    fs.mkdirSync(root, {recursive: true, mode: 0o700});
    if (fs.existsSync(file)) { const now = new Date(); fs.utimesSync(file, now, now); }
    else { fs.writeFileSync(file + '.tmp', bytes, {mode: 0o600}); fs.renameSync(file + '.tmp', file); prune(); }
    return {id, width: info.width, height: info.height, bytes: bytes.length};
  }
  function forget(ids) {
    let n = 0;
    for (const id of Array.isArray(ids) ? ids.slice(0, 2000) : []) { const f = find(id); if (f) try { fs.unlinkSync(f.file); n++; } catch {} }
    return n;
  }

  /** Run `work` with the picture reader loaded. It is stopped before this returns, whatever happens. */
  async function withReader(signal, write, work) {
    for (const f of [MODEL, EYES]) if (!fs.existsSync(f)) throw Error('the picture reader (Gemma 4 E4B) is not installed: ' + f);
    return engine.borrow(signal, write, async ({startServer, auth}) => {
      let w;
      try {
        try { w = await startServer(helperArgs(true), {signal, name: 'picture reader'}); }
        catch (e) { signal.throwIfAborted(); w = await startServer(helperArgs(false), {signal, name: 'picture reader'}); }
        return await work(async (picture, prompt) => {
          const f = find(picture.id);
          if (!f) throw Error('the picture file is no longer stored');
          const r = await fetch(w.url + '/v1/chat/completions', {method: 'POST', redirect: 'error', headers: auth(w), signal: AbortSignal.any([signal, AbortSignal.timeout(240000)]),
            body: JSON.stringify({model: w.alias, stream: false, cache_prompt: false, max_tokens: 1200, temperature: 0.4, top_p: 0.95, top_k: 64, min_p: 0, chat_template_kwargs: {enable_thinking: false},
              messages: [{role: 'user', content: [{type: 'image_url', image_url: {url: 'data:' + f.type + ';base64,' + fs.readFileSync(f.file).toString('base64')}}, {type: 'text', text: prompt}]}]})});
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw Error(oneLine(data.error?.message || 'the picture reader answered with ' + r.status).slice(0, 240));
          const text = String(data.choices?.[0]?.message?.content || '').trim();
          if (!text) throw Error('the picture reader gave no description');
          return text.slice(0, 6000);
        });
      } finally { if (w) { w.wanted = false; await confirmedStop(w); } }
    });
  }
  async function read(picture, prompt, see) {
    const key = picture.id + '\n' + prompt;
    if (!known.has(key)) known.set(key, await see(picture, prompt));
    if (known.size > 200) known.delete(known.keys().next().value);
    return known.get(key);
  }

  /** Returns the chat with a description on every picture. A picture that cannot be read never ends the reply. */
  async function fill(messages, {signal, write}) {
    const chat = messages.map(m => Array.isArray(m?.images) ? {...m, images: m.images.map(x => ({...x}))} : m), jobs = [];
    chat.forEach((m, i) => { for (const x of m.images || []) if (!oneLine(x.description) && (!x.error || i === chat.length - 1)) jobs.push({x, prompt: describePrompt(String(m.content || '').slice(0, 1500))}); });
    const tell = x => write({images: [{id: x.id, ...(x.description ? {description: x.description} : {error: x.error})}]});
    const cached = jobs.filter(j => known.has(j.x.id + '\n' + j.prompt)), rest = jobs.filter(j => !cached.includes(j));
    for (const j of cached) { j.x.description = known.get(j.x.id + '\n' + j.prompt); delete j.x.error; tell(j.x); }
    if (!rest.length) return chat;
    const say = n => write({state: 'looking', detail: rest.length > 1 ? 'Looking at picture ' + n + ' of ' + rest.length : 'Looking at the picture'});
    write({state: 'looking', detail: 'Loading the picture reader'});
    try {
      await withReader(signal, write, async see => {
        for (const [i, j] of rest.entries()) {
          say(i + 1);
          try { j.x.description = await read(j.x, j.prompt, see); delete j.x.error; }
          catch (e) { signal.throwIfAborted(); j.x.error = oneLine(e.message).slice(0, 240); write({notice: 'A picture could not be read: ' + j.x.error.replace(/\.$/, '') + '.'}); }
          tell(j.x);
        }
      });
    } catch (e) {
      signal.throwIfAborted();
      const why = oneLine(e.message).replace(/\.$/, '').slice(0, 240);
      const missed = rest.filter(j => !j.x.description && !j.x.error);
      for (const j of missed) { j.x.error = why; tell(j.x); }
      if (missed.length) write({notice: 'The picture could not be read: ' + why + '.'});
    }
    return chat;
  }
  /** The look_at_picture tool. */
  async function look(pictures, args, {signal, write}) {
    const picture = pictures[args.picture - 1];
    if (!picture) return {ok: false, error: 'There is no picture ' + args.picture + '. This chat has ' + pictures.length + '.'};
    write({state: 'looking', detail: 'Looking at the picture again'});
    return {ok: true, picture: args.picture, answer: await withReader(signal, write, see => read(picture, askPrompt(args.question), see))};
  }
  return {save, forget, find, fill, look, spec: SPEC};
}
module.exports = {createVision, inspect, helperArgs, SPEC, MODEL, EYES};
