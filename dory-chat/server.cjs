'use strict';
const http = require('node:http'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), os = require('node:os');
const {setTimeout: sleep} = require('node:timers/promises');
const {createSettings} = require('./mcp-settings.cjs');
const {createConnectionSettings} = require('./mcp-connection-state.cjs');
const {failoverFor, withStandIn} = require('./mcp-failover.cjs');
const {run, systemText: defaultSystemText, estimateTokens} = require('./agent.cjs');
const previousChats = require('./chat-history.cjs');
const {createWorkers} = require('./dory-workers.cjs');
const {PersistentAutonomy, defaultDir} = require('./persistent-autonomy.cjs');
const {presets} = require('./presets.cjs');
const {createVision} = require('./vision.cjs');
const computer = require('./computer-tools.cjs');
const defaultJetson = require('./jetson-consult.cjs');
const {createHotLoader, HOT_SUPERVISOR_IGNORE} = require('./midchat-hotload.cjs');
const address = '127.0.0.1';
const IDLE_EXIT = 75;            // exit code that tells the supervisor: nobody is using the app, do not restart
const JS = 'text/javascript', CSS = 'text/css';
const publicFiles = {
  '/persistent-autonomy.js':['persistent-autonomy.js', JS], '/persistent-autonomy.css':['persistent-autonomy.css', CSS],
  '/chat-search.js':['chat-search.js','text/javascript'],'/dory-workers.js':['dory-workers.js','text/javascript'],'/chat-history.js':['chat-history.js','text/javascript'],'/chat-history.css':['chat-history.css','text/css'],
  '/': ['index.html', 'text/html'], '/chat.js': ['chat.js', JS], '/pictures.js': ['pictures.js', JS], '/hotreload.js': ['hotreload.js', JS],
  '/html-artifacts.js': ['html-artifacts.js', JS], '/renderer.js': ['renderer.js', JS], '/marked.umd.js': ['vendor/marked.umd.js', JS],
  '/style.css': ['style.css', CSS], '/html-artifacts.css': ['html-artifacts.css', CSS], '/renderer.css': ['renderer.css', CSS], '/framework.css': ['framework.css', CSS],
  '/wave.svg': ['wave.svg', 'image/svg+xml']
};
async function body(req, limit, tooBig) {
  const bytes = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > limit) throw Error(tooBig);
    bytes.push(part);
  }
  return Buffer.concat(bytes);
}
async function read(req, limit = 750000) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw Error('JSON required.');
  const text = (await body(req, limit, 'This chat is too large to send. Start a new chat.')).toString();
  try {
    const q = JSON.parse(text);
    if (q && typeof q === 'object' && !Array.isArray(q)) return q;
  } catch {}
  throw Error('Invalid request.');
}
function createApp({engine = require('./engine.js'), settings = withStandIn(createConnectionSettings(createSettings())), profiles = presets(), workspace = path.join(os.homedir(), 'Dory Workspace'), vision = createVision({engine}), jetson = defaultJetson, onIdle = null, idleMs = 600000, autonomyDir = process.env.DORY_AUTONOMY_DIR || null, runAgent = run, hotLoad = null, hotLoadDir = __dirname} = {}) {
  // Imported app factories, fake runners and UI test ports must never recover or
  // dispatch the desktop owner's live queue without an explicit state directory.
  const isolatedState = !autonomyDir && (require.main !== module || engine !== require('./engine.js') || runAgent !== run || process.env.DORY_TEST_PORT || process.argv.includes('--check-ui'));
  if (!autonomyDir) autonomyDir = isolatedState ? fs.mkdtempSync(path.join(os.tmpdir(), 'dory-app-state-')) : defaultDir();
  const key = crypto.randomBytes(24).toString('hex');
  let job = null, seen = Date.now();       // job: the one request that is using the model or the MCP settings
  const useHot = hotLoad !== null ? Boolean(hotLoad) : !isolatedState;
  const isDefaultEngine = engine === require('./engine.js');
  const isDefaultJetson = jetson === defaultJetson;
  const isDefaultAgent = runAgent === run;
  const hotLoader = createHotLoader({
    dir: hotLoadDir,
    watch: useHot,
    getInflight: () => (job ? 1 : 0),
    getWorkerAlive: () => Boolean(engine.current?.()),
    initialModules: {
      ...(isDefaultEngine ? {'engine.js': engine} : {}),
      ...(isDefaultJetson ? {'jetson-consult.cjs': jetson} : {}),
      ...(isDefaultAgent ? {'agent.cjs': {run: runAgent}} : {}),
      'dory-workers.cjs': {createWorkers},
      'presets.cjs': {presets},
    },
  });
  if (useHot && isDefaultEngine) engine = hotLoader.proxy('engine.js', engine);
  if (useHot && isDefaultJetson) jetson = hotLoader.proxy('jetson-consult.cjs', jetson);
  const runLiveAgent = (q, opts) => {
    const fn = useHot && isDefaultAgent ? (hotLoader.getModule('agent.cjs')?.run || runAgent) : runAgent;
    return fn(q, opts);
  };
  let workersMod = hotLoader.getModule('dory-workers.cjs');
  let doryWorkers = createWorkers({current: () => engine.current?.() ?? null, busy: () => Boolean(job)});
  const liveWorkers = () => {
    const mod = useHot ? hotLoader.getModule('dory-workers.cjs') : null;
    if (mod && mod !== workersMod && typeof mod.createWorkers === 'function') {
      workersMod = mod;
      doryWorkers = mod.createWorkers({current: () => engine.current?.() ?? null, busy: () => Boolean(job)});
    }
    return doryWorkers;
  };
  const persistent = new PersistentAutonomy({dir: autonomyDir, busy: () => Boolean(job), run: async (q, options) => {
    if (job) throw Error('Foreground Dory work has priority.');
    let finished;
    const mine = {signal: options.signal, background: true, done: new Promise(resolve => { finished = resolve; })};
    job = mine;
    try { const pin = hotLoader.pinChat(); try { await runLiveAgent(q, {...options, workspace, settings, engine, vision, jetsonClient: jetson}); } finally { pin.release(); } }
    finally { if (job === mine) job = null; finished(); }
  }});
  const server = http.createServer(async (req, res) => {
    const host = address + ':' + server.address().port, home = 'http://' + host;
    const end = (s, txt = '') => { if (req.method === 'POST' && !req.complete && Number(req.headers['content-length'] || 0) <= 65536) req.resume(); res.statusCode = s; res.end(txt); };
    const json = (s, x) => { res.setHeader('Content-Type', 'application/json'); end(s, JSON.stringify(x)); };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== home)) return end(403);
    if (req.method === 'GET') {
      if (req.url === '/ready') return end(200, 'dory-chat-2');
      if (req.url === '/hotload/state') return json(200, hotLoader.publicState());
      if (req.url === '/version') {
        const h = crypto.createHash('sha256');
        for (const [n] of Object.values(publicFiles)) { try { h.update(fs.readFileSync(path.join(__dirname, n))); } catch {} }
        return end(200, h.digest('hex').slice(0, 16) + '.' + crypto.createHash('sha256').update(key).digest('hex').slice(0, 12));
      }
      const preview = /^\/computer-preview\/([a-f0-9]{24})\.jpg$/.exec(req.url);
      if (preview) {
        const item = computer.getPreview(preview[1]);
        if (!item) return end(404);
        res.setHeader('Content-Type', item.mimeType);
        return end(200, item.bytes);
      }
      const picture = /^\/picture\/([a-f0-9]{32})$/.exec(req.url);
      if (picture) {
        const item = vision.find(picture[1]);
        if (!item) return end(404);
        try { const bytes = fs.readFileSync(item.file); res.setHeader('Content-Type', item.type); return end(200, bytes); } catch { return end(404); }
      }
      const cleanUrl = req.url.split('?')[0];
      if (!Object.hasOwn(publicFiles, cleanUrl)) return end(404);
      const [name, type] = publicFiles[cleanUrl];
      res.setHeader('Content-Type', type + '; charset=utf-8');
      try { return end(200, fs.readFileSync(path.join(__dirname, name), 'utf8').replace('__SESSION__', key)); }
      catch { return end(500, 'Reinstall the Dory application files.'); }
    }
    if (req.method !== 'POST' || req.headers.origin !== home || req.headers['x-dory'] !== key) return end(403);
    seen = Date.now();
    if (req.url === '/alive') return end(200, job ? 'busy' : 'ok');
    if (req.url === '/workers') return json(200, liveWorkers().status());
    if (req.url === '/workers/close') {
      try {
        const input = await read(req, 4096);
        const mode = typeof input.mode === 'string' ? input.mode : (Number.isInteger(input.pid) ? 'pid' : 'zombies');
        const result = await liveWorkers().closeWorkers({
          mode,
          pid: Number.isInteger(input.pid) ? input.pid : null,
          reapOwned: () => engine.reapZombieWorkers?.(),
        });
        return json(200, result);
      } catch (e) { return json(400, {error: String(e.message || 'Could not close workers.').slice(0, 300)}); }
    }
    if (req.url === '/hotload/status') return json(200, hotLoader.status());
    if (req.url === '/hotload/apply') {
      try {
        const input = await read(req, 16384);
        return json(200, await hotLoader.applyFile(input.file, {source: 'api'}));
      } catch (e) { return json(e.status || 400, {error: String(e.message || 'Hot-load failed.').slice(0, 350)}); }
    }
    if (req.url === '/hotload/edit') {
      try {
        const input = await read(req, 1024 * 1024);
        const res = await hotLoader.safeEdit(input.file, input.content);
        return json(res.ok ? 200 : 422, res);
      } catch (e) { return json(e.status || 400, {error: String(e.message || 'Mid-chat edit failed.').slice(0, 350)}); }
    }
    if (req.url === '/autonomy' || req.url === '/autonomy/schedule' || req.url === '/autonomy/trigger' || req.url === '/autonomy/event' || req.url === '/autonomy/workspace') {
      try {
        const input = await read(req, 64000);
        const result = req.url === '/autonomy' ? persistent.control(input) : req.url === '/autonomy/schedule' ? persistent.schedule(input) : req.url === '/autonomy/trigger' ? persistent.trigger(input) : req.url === '/autonomy/workspace' ? persistent.workspace(input) : persistent.ingest(input);
        return json(200, result);
      } catch (error) { return json(400, {error: String(error.message).slice(0, 500)}); }
    }
    if (req.url === '/history/sync' || req.url === '/history/search') {
      try { return json(200, await previousChats.handle(req.url, await read(req))); }
      catch (e) { return json(e.status || 400, {error: String(e.message || 'Chat history is unavailable.').slice(0, 300)}); }
    }
    if (req.url === '/jetson/status' || req.url === '/jetson/consult' || req.url === '/jetson/configure') {
      const ac = new AbortController();
      res.once('close', () => { if (!res.writableFinished) ac.abort(); });
      try {
        if (req.url === '/jetson/status') {
          const input = await read(req, 8192);
          return json(200, await jetson.status({signal: ac.signal, includeControl: input?.includeControl === true}));
        }
        if (req.url === '/jetson/configure') {
          const input = await read(req, 16384);
          return json(200, await jetson.configure(input, {signal: ac.signal}));
        }
        const input = await read(req, 250000);
        return json(200, await jetson.consult(input, {signal: ac.signal}));
      } catch (e) {
        if (ac.signal.aborted || res.destroyed) return;
        const msg = String(e?.message || 'Jetson request failed.').slice(0, 350);
        const status = Number.isInteger(e?.status) ? e.status :
          e?.code === 'BUSY' || e?.code === 'RESTART_REQUIRED' ? 409 :
          e?.code === 'NOT_INSTALLED' ? 501 :
          /^Could not reach|^Jetson (?:BF16 )?(?:API returned|consultation timed out)/.test(msg) ? 502 : 400;
        return json(status, {error: msg, ...(e?.code ? {code: e.code} : {}), ...(e?.details ? {details: e.details} : {})});
      }
    }
    if (req.url === '/approve') return end(409, 'Tool review is disabled (bypass mode).');
    // Quick requests that need neither the model nor the MCP settings. They also work while Dory is replying.
    try {
      if (req.url === '/picture') return json(200, vision.save(await body(req, 16 * 1024 * 1024, 'This picture is too large.')));
      if (req.url === '/picture/forget') return json(200, {removed: vision.forget((await read(req)).ids)});
      if (req.url === '/sizes') return json(200, await engine.sizes(await read(req)));
      if (req.url === '/precontext/default') {
        const q = await read(req, 8192);
        const agentMod = useHot ? hotLoader.getModule('agent.cjs') : null;
        const fn = typeof agentMod?.systemText === 'function' ? agentMod.systemText : defaultSystemText;
        const liveModels = engine?.MODELS || {};
        const modelKey = String(q.model || '').toLowerCase();
        const isOuro = liveModels[modelKey]?.backend === 'ouro';
        const toolsOn = q.tools === true;
        const defaultText = fn({
          tools: toolsOn,
          computer: toolsOn && q.computer === true,
          files: toolsOn && (q.computer === true || process.platform === 'win32'),
          remote: toolsOn && q.mcp === true,
          assistantName: isOuro ? liveModels[modelKey].name : 'Dory'
        });
        return json(200, {defaultText, chars: defaultText.length, estTokens: Math.max(1, estimateTokens({content: defaultText}) - 8)});
      }
    } catch (e) { return json(400, {error: String(e.message || 'That did not work.').slice(0, 300)}); }
    const action = /^\/mcp\/(status|save|test|remove|preset)$/.exec(req.url)?.[1];
    if (!action && !['/chat', '/warm', '/unload'].includes(req.url)) return end(404);
    // Checking a connection must not block model work. The checks themselves wait for each other.
    const exclusive = action !== 'status' && action !== 'test', ac = new AbortController(), signal = ac.signal;
    res.once('close', () => { if (!res.writableFinished) ac.abort(); });
    if (exclusive) {
      if (job?.background) await persistent.interrupt('Foreground Dory request has priority');
      // A reply that was just stopped may still be closing a program. Wait for it instead of refusing.
      for (let i = 0; i < 200 && job?.signal.aborted; i++) await Promise.race([job.done, sleep(100)]);
      // A message sent while another MCP server is being saved waits for that and then uses it.
      while (req.url === '/chat' && job?.action && !signal.aborted) await Promise.race([job.done, sleep(100)]);
      if (signal.aborted) return;
      if (job) return action ? json(409, {error: 'Wait for Dory to finish.'}) : end(409, 'Wait for Dory to finish.');
    }
    let finished = () => {};
    const mine = {signal, action, done: new Promise(r => { finished = r; })};
    if (exclusive) job = mine;
    const write = chunk => { signal.throwIfAborted(); if (!res.destroyed) res.write(JSON.stringify(chunk) + '\n'); };
    try {
      const q = await read(req, req.url === '/chat' ? 6 * 1024 * 1024 : 750000);
      signal.throwIfAborted();
      if (action) {
        const mcp = failoverFor(settings);
        // All the page needs before it sends a message. This contacts no server.
        if (action === 'status' && q.saved === true) return json(200, await mcp.saved(signal));
        const data = action === 'preset' ? await profiles.select(q.id, settings, signal) : await settings.action(action, q, signal);
        // The chosen server is down: say whether replies can use the node on this computer meanwhile.
        await mcp.checked(action, data, signal);
        const available = await profiles.list(signal);
        return json(200, available.length ? {...data, presets: available} : data);
      }
      if (req.url === '/unload') { await engine.release(); return end(200, 'ok'); }
      if (req.url === '/warm') return end(200, await engine.warm(q, signal));
      res.setHeader('Content-Type', 'application/x-ndjson');
      const pin = hotLoader.pinChat(); try { await runLiveAgent(q, {signal, write, workspace, settings, engine, vision, capability: persistent.capability(), jetsonClient: jetson}); } finally { pin.release(); }
      res.end();
    } catch (e) {
      if (signal.aborted || res.destroyed) return;
      const error = String(e.message || 'Dory could not finish.').slice(0, 350);
      if (action) return json(400, {error});
      if (req.url === '/chat') {
        if (!res.headersSent) res.setHeader('Content-Type', 'application/x-ndjson');
        write({error});
        res.end();
      } else end(400, error);
    } finally {
      if (job === mine) job = null;
      finished();
      seen = Date.now();
    }
  });
  server.requestTimeout = 60000;
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    // After sleep mode the clock has jumped. Give the open window time to report before closing.
    if (now - last > 150000) seen = now;
    last = now;
    if (job || persistent.keepAlive() || now - seen <= idleMs) return;
    clearInterval(timer);
    engine.shutdown();
    server.close();
    onIdle?.();
  }, Math.min(60000, idleMs));
  timer.unref();
  server.once('listening', () => { try { persistent.startTimer(); } catch(error) { console.error('Persistent Dory: '+error.message); } });
  server.autonomy = persistent;
  server.hotLoader = hotLoader;
  server.once('close', () => { clearInterval(timer); hotLoader.close(); persistent.close().then(() => { if (isolatedState) fs.rmSync(autonomyDir, {recursive:true,force:true}); }).catch(() => {}); });
  return server;
}
const appPort = () => Number(process.env.DORY_TEST_PORT) || (process.argv.includes('--check-ui') ? 18474 : 18473);
if (require.main === module && !process.env.DORY_WORKER) {
  // Hot reload (Scott, 2026-12-27): this process supervises a worker copy and restarts it when backend files change.
  require('./hot-supervisor.cjs').supervise({script: __filename, args: process.argv.slice(2), port: appPort(), ignore: HOT_SUPERVISOR_IGNORE, idleExit: IDLE_EXIT});
} else if (require.main === module) {
  const engine = require('./engine.js');
  const server = createApp({engine, onIdle: () => setTimeout(() => process.exit(IDLE_EXIT), 1500)}), port = appPort();
  let stopping = false;
  server.on('error', e => {
    console.error(e.message);
    process.exit(e.code === 'EADDRINUSE' ? IDLE_EXIT : 1);       // another copy has the port: leave it alone
  });
  server.listen(port, address);
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try { await server.autonomy.close(); } catch {}
    try { await engine.shutdown(); } catch {}
    server.close();
    setTimeout(() => process.exit(0), 3000).unref();
    server.closeAllConnections?.();
    if (process.connected) process.disconnect();
  };
  process.on('SIGTERM', stop);
  process.on('message', m => { if (m && m.cmd === 'shutdown') stop(); });
  process.on('disconnect', stop);
}
module.exports = {createApp, IDLE_EXIT};
