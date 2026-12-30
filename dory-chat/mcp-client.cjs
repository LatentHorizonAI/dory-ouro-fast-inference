'use strict';

// Streamable HTTP client. No stdio, background stream, server-initiated tool
// execution or automatic replay of POSTs. Call approval belongs to the app.
const { TextDecoder } = require('node:util');
const { setTimeout: sleep } = require('node:timers/promises');
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_RPC = 2 * 1024 * 1024;
const MAX_CATALOG = 12 * 1024 * 1024;
const MAX_REQUEST = 256 * 1024;
const MAX_PAGES = 24;
const MAX_TOOLS = 1024;
const object = x => !!x && typeof x === 'object' && !Array.isArray(x);

class MCPError extends Error {}
// True if the connection was never made, so the request never left this computer.
const neverSent = cause => cause?.code === 'UND_ERR_CONNECT_TIMEOUT' || ['connect', 'getaddrinfo'].includes(cause?.syscall) ||
  (Array.isArray(cause?.errors) && cause.errors.length > 0 && cause.errors.every(neverSent));
function fail(message = 'Invalid MCP response.') { throw new MCPError(message); }
function validateUrl(str) {
  const bad = () => fail('Use an HTTPS MCP URL or loopback HTTP, without credentials, query or fragment.');
  if (typeof str !== 'string' || str.length > 2048 || !/^https?:\/\/[^/]/i.test(str) ||
      /[\s\\?#\x00-\x1f\x7f]/.test(str) || /[@%]/.test(str.split('/')[2])) bad();
  let url;
  try { url = new URL(str); } catch { bad(); }
  if (url.username || url.password || !url.hostname || url.port === '0') bad();
  if (url.protocol === 'http:' && url.hostname !== 'localhost' &&
      url.hostname !== '[::1]' && !/^127(?:\.\d+){3}$/.test(url.hostname)) bad();
  return url.href;
}

// Authentication belongs to the local server. The browser may supply a new
// bearer token through settings; portable private profiles may supply Basic or
// another explicit authentication header. Protocol/routing headers are fixed.
function authentication(config = {}) {
  const token = config.token ?? '';
  if (typeof token !== 'string' || !/^[\x21-\x7e]{0,8192}$/.test(token)) fail('Invalid MCP token.');
  const scheme = config.authScheme ?? 'Bearer';
  if (scheme !== 'Bearer' && scheme !== 'Basic') fail('Unsupported MCP authentication scheme.');
  const source = config.headers ?? {};
  if (!object(source) || ![null, Object.prototype].includes(Object.getPrototypeOf(source))) fail('Invalid MCP authentication headers.');
  const reserved = new Set(['host','content-length','connection','accept','content-type','mcp-session-id','mcp-protocol-version','origin','referer','cookie','proxy-authorization','transfer-encoding','upgrade']);
  const headers = Object.create(null), secrets = [], names = new Set(), strict = new Set();
  const entries = Object.entries(source);
  if (token) {
    if (entries.some(([name])=>name.toLowerCase()==='authorization')) fail('Choose one MCP authentication method.');
    entries.push(['Authorization',scheme+' '+token]);
  } else if (scheme === 'Basic' && !entries.some(([name])=>name.toLowerCase()==='authorization')) {
    fail('Invalid MCP Basic credentials.');
  }
  let bytes = 0;
  for (const [name,value] of entries) {
    const key = name.toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || reserved.has(key) || names.has(key) ||
        typeof value !== 'string' || !/^[\x20-\x7e]{0,8192}$/.test(value)) fail('Invalid MCP authentication header.');
    bytes += name.length + value.length;
    if (bytes > 16384 || names.size >= 20) fail('MCP authentication headers are too large.');
    names.add(key); headers[name] = value; secrets.push(value);
    if (key === 'authorization') {
      const credential = /^(?:Bearer|Basic)\s+(.+)$/i.exec(value);
      if (credential) secrets.push(credential[1]);
      if (/^Basic(?:\s|$)/i.test(value)) {
        const invalid = () => fail('Invalid MCP Basic credentials.');
        const payload=credential?.[1] || '';
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) invalid();
        const decoded = Buffer.from(payload,'base64'), encoded=decoded.toString('base64');
        if (encoded!==payload && encoded.replace(/=+$/,'')!==payload) invalid();
        let pair;
        try {pair=new TextDecoder('utf-8',{fatal:true}).decode(decoded);} catch {invalid();}
        const colon=pair.indexOf(':');
        if (colon<0 || /[\x00-\x1f\x7f]/.test(pair)) invalid();
        const username=pair.slice(0,colon), password=pair.slice(colon+1);
        secrets.push(encoded,encoded.replace(/=+$/,''),pair,password);
        // A user name is no secret, and hiding it spoils paths and tool names. Some services take the key as the user name: that stays hidden.
        if (!password || /^[\w.-]{20,}$/.test(username)) secrets.push(username);
        for (const secret of [encoded,encoded.replace(/=+$/,''),pair,password]) strict.add(secret);
      }
    }
  }
  return { headers, secrets, strict };
}

function abortError() {
  const err = new Error('MCP request cancelled.');
  err.name = 'AbortError';
  return err;
}

async function bounded(signals, ms, work) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, ms);
  const active = signals.filter(Boolean);
  try {
    for (const s of active) {
      if (s.aborted) throw abortError();
      s.addEventListener('abort', abort, { once: true });
    }
    return await work(controller.signal);
  } catch (err) {
    // Never surface endpoint, bearer, session, server error body or transport exceptions.
    if (active.some(s => s.aborted)) throw abortError();
    if (controller.signal.aborted) fail('MCP request timed out. Check the outcome before retrying.');
    if (err instanceof MCPError) throw err;
    throw Object.assign(new MCPError('MCP connection failed. Check the outcome before retrying.'), { notSent: err?.notSent === true });
  } finally {
    clearTimeout(timer);
    for (const s of active) s.removeEventListener('abort', abort);
    controller.abort();
  }
}

function parse(text) {
  try { return JSON.parse(text); } catch { fail('Malformed MCP JSON.'); }
}
function reply(message, id, allowUnrelated = false) {
  if (!object(message) || message.jsonrpc !== '2.0') fail();
  // No sampling, elicitation, resource roots, or other client capabilities.
  if ('method' in message || message.id !== id) {
    if (allowUnrelated) return;
    fail('Unexpected MCP response ID.');
  }
  if ('error' in message) {
    // Pass the server's own explanation on. The caller removes saved secrets before anyone sees it.
    const text = object(message.error) && typeof message.error.message === 'string' ? message.error.message.replace(/\s+/g, ' ').trim() : '';
    throw Object.assign(new MCPError('MCP server returned a JSON-RPC error.'), {detail: text});
  }
  if (!object(message.result)) fail();
  return message.result;
}
function discard(response) {
  if (response.body) response.body.cancel().catch(() => {});
}

async function readReply(response, id, state, signal, resumed) {
  const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const sse = type === 'text/event-stream';
  if (!response.body || (!sse && (type !== 'application/json' || resumed))) {
    discard(response);
    fail('Unsupported MCP response format.');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let data = [], pendingId, tail = '', skipLF = false;
  function line(s) {
    if (++state.lines > 16384) fail('Too many SSE lines.');
    if (!s) {
      if (pendingId !== undefined) state.eventId = pendingId;
      pendingId = undefined;
      const payload = data.join('\n');
      data = [];
      if (payload.trim()) {
        if (++state.messages > 512) fail('Too many SSE messages.');
        return reply(parse(payload), id, true);
      }
      return;
    }
    if (s.startsWith(':')) return;
    const colon = s.indexOf(':');
    const field = colon < 0 ? s : s.slice(0, colon);
    const value = colon < 0 ? '' : s.slice(colon + 1).replace(/^ /, '');
    if (field === 'data') data.push(value);
    if (field === 'id') {
      if (!/^[\x21-\x7e]{0,512}$/.test(value)) fail('Invalid SSE event ID.');
      pendingId = value;
    }
    if (field === 'retry' && /^\d+$/.test(value)) state.delay = Number(value);
  }
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (value) state.bytes += value.byteLength;
      if (state.bytes > state.limit) fail('MCP response is too large.');
      const text = decoder.decode(value, { stream: !done });
      if (!sse) {
        tail += text;
        if (done) return reply(parse(tail), id);
        continue;
      }
      let start = 0;
      for (let i = 0; i < text.length; ++i) {
        const c = text[i];
        if (skipLF) {
          skipLF = false;
          if (c === '\n') { start = i + 1; continue; }
        }
        if (c !== '\r' && c !== '\n') continue;
        const result = line(tail + text.slice(start, i));
        if (result) return result;
        tail = '';
        start = i + 1;
        skipLF = c === '\r';
      }
      tail += text.slice(start);
      if (done) {
        if (tail) line(tail);
        return line('');
      }
    }
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function sanitise(value, secrets, depth = 0) {
  if (depth > 64) fail('MCP response is too deeply nested.');
  if (typeof value === 'string') {
    for (const secret of secrets) {
      if (!secret) continue;
      if (value === secret) return '[redacted]';
      if (secret.length >= 6 || secrets.strict?.has(secret)) value = value.replaceAll(secret, '[redacted]');
    }
  } else if (Array.isArray(value)) {
    return value.map(v => sanitise(v, secrets, depth + 1));
  } else if (object(value)) {
    return Object.fromEntries(Object.entries(value).map(([k,v]) => [
      sanitise(k, secrets, depth + 1), sanitise(v, secrets, depth + 1)
    ]));
  }
  return value;
}

async function connect(config, signal) {
  const url = validateUrl(config?.url);
  const auth = authentication(config);
  function redact(data) {
    return sanitise(data,Object.assign([...auth.secrets,session],{strict:auth.strict}));
  }
  const lifetime = new AbortController();
  const allowed = new Set();
  const tools = [];
  let id = 0, version, session, closing;
  function headers(extra) {
    const h = { ...auth.headers, ...extra };
    if (session) h['Mcp-Session-Id'] = session;
    if (version) h['MCP-Protocol-Version'] = version;
    return h;
  }
  async function request(method, params, sig, notify = false) {
    const rpcId = notify ? undefined : ++id;
    const body = JSON.stringify({ jsonrpc:'2.0', id:rpcId, method, params });
    if (Buffer.byteLength(body) > MAX_REQUEST) fail('MCP request is too large.');
    const state = { limit:method === 'tools/list' ? MAX_CATALOG : MAX_RPC, eventId:'', delay:500, bytes:0, messages:0, lines:0 };
    for (let attempt = 0; ; ++attempt) {
      const resume = attempt > 0;
      if (resume) {
        if (!state.eventId || attempt > 2 || state.delay > 10000) {
          fail('MCP stream ended without a result. Check the outcome before retrying.');
        }
        await sleep(Math.max(20, state.delay), undefined, { signal:sig });
      }
      const response = await fetch(url, {
        method: resume ? 'GET' : 'POST', redirect:'error', credentials:'omit',
        headers: headers(resume ? { Accept:'text/event-stream', 'Last-Event-ID':state.eventId } :
          { Accept:'application/json, text/event-stream', 'Content-Type':'application/json' }),
        body: resume ? undefined : body, signal:sig
      }).catch(err => {
        // A failed resume follows a request that did arrive.
        throw Object.assign(err, { notSent: !resume && neverSent(err.cause) });
      });
      if (!response.ok) {
        discard(response);
        if (resume) fail('MCP stream ended without a result. Check the outcome before retrying.');
        if (response.status === 404 && session) fail('MCP session expired. Reconnect before continuing.');
        fail('MCP HTTP error ' + response.status + '.');
      }
      const assigned = response.headers.get('Mcp-Session-Id');
      if (assigned !== null) {
        if (!/^[\x21-\x7e]{1,512}$/.test(assigned) ||
            (session ? assigned !== session : method !== 'initialize')) {
          discard(response);
          fail('Invalid MCP session.');
        }
        session = assigned;
      }
      if (notify) {
        discard(response);
        return;
      }
      const result = await readReply(response, rpcId, state, sig, resume);
      if (result) return result;
    }
  }

  async function close() {
    if (closing) return closing;
    lifetime.abort();
    closing = (async () => {
      if (!session) return;
      try {
        await bounded([], 3000, async sig => {
          const response = await fetch(url, {
            method:'DELETE', headers:headers({}), signal:sig, redirect:'error', credentials:'omit'
          });
          discard(response);
        });
      } catch { /* Local shutdown is final. Session deletion is best effort. */ }
    })();
    return closing;
  }

  async function call(name, args, callSignal) {
    if (lifetime.signal.aborted) fail('MCP client is closed.');
    if (!allowed.has(name)) fail('Unknown MCP tool.');
    if (!object(args)) fail('MCP arguments must be an object.');
    return bounded([lifetime.signal, callSignal], 60000, async sig => {
      let result;
      try { result = await request('tools/call', { name, arguments:args }, sig); }
      catch (err) {
        // The server answered and refused this call. That is a result Dory can act on, not a lost connection.
        if (!(err instanceof MCPError) || !err.detail) throw err;
        return Object.defineProperty({ isError:true, content:[{type:'text', text:redact(err.detail).slice(0, 500)}] }, 'rpcError', { value:true });
      }
      return redact(result);
    });
  }

  try {
    await bounded([signal], 30000, async sig => {
      const init = await request('initialize', {
        protocolVersion:versions[0], capabilities:{}, clientInfo:{name:'DoryDesktop', version:'1.0.0'}
      }, sig);
      if (!versions.includes(init.protocolVersion)) fail('Unsupported MCP protocol version.');
      version = init.protocolVersion;
      await request('notifications/initialized', undefined, sig, true);
      let cursor, bytes = 0;
      const cursors = new Set();
      for (let page = 0; page < MAX_PAGES; page++) {
        const data = await request('tools/list', cursor ? { cursor } : {}, sig);
        bytes += Buffer.byteLength(JSON.stringify(data));
        if (!Array.isArray(data.tools)) fail('Invalid MCP tool list.');
        if (bytes > MAX_CATALOG || data.tools.length + tools.length > MAX_TOOLS) fail('MCP tool catalogue is too large.');
        for (const raw of data.tools) {
          if (!object(raw) || typeof raw.name !== 'string' || !/^[^\x00-\x20\x7f]{1,256}$/.test(raw.name) ||
              !object(raw.inputSchema) || allowed.has(raw.name)) fail('Invalid or duplicate MCP tool.');
          const tool = redact(raw);
          if (typeof tool.description !== 'string') delete tool.description;
          if (tool.name !== raw.name) fail('Invalid MCP tool name.');
          tools.push(tool);
          allowed.add(raw.name);
        }
        cursor = data.nextCursor;
        if (cursor == null || cursor === '') return;
        if (typeof cursor !== 'string' || cursor.length > 4096 || cursors.has(cursor)) fail('Invalid MCP pagination cursor.');
        cursors.add(cursor);
      }
      fail('MCP catalogue page limit reached.');
    });
    return { tools, call, close };
  } catch (err) {
    await close();
    throw err;
  }
}

module.exports = { connect, validateUrl, authentication };

