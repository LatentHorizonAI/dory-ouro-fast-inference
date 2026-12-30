'use strict';

// A successful check verifies initialize + tools/list; it does not leave a
// background socket open. `connected` is retained for older UI compatibility.
const {createHash} = require('node:crypto');

const cancelled = (signal, error) => signal?.aborted || error?.name === 'AbortError';
function stop(signal) {
  if (!signal?.aborted) return;
  const error = new Error('MCP connection check cancelled.');
  error.name = 'AbortError';
  throw error;
}
function authentication(profile) {
  const entry = Object.entries(profile?.headers || {}).find(([k]) => k.toLowerCase() === 'authorization');
  const value = typeof entry?.[1] === 'string' ? entry[1] : '';
  if (/^Basic\s/i.test(value)) return 'Basic';
  if (/^Bearer\s/i.test(value)) return 'Bearer';
  if (profile?.token) return profile.authScheme === 'Basic' ? 'Basic' : 'Bearer';
  return 'None';
}
function metadata(profile) {
  return {
    configured: !!profile, name: profile?.name || '', url: profile?.url || '',
    hasToken: !!profile?.token || Object.values(profile?.headers || {}).some(v => !!v),
    authentication: authentication(profile),
    connected: false, verified: false,
    connectionState: profile ? 'unchecked' : 'disconnected',
    checkedAt: null, tools: [], toolCount: 0, connectionError: ''
  };
}
function identity(profile) {
  if (!profile) return '';
  const headers = Object.entries(profile.headers || {}).sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256').update(JSON.stringify({
    name: profile.name || '', url: profile.url || '', token: profile.token || '',
    authScheme: profile.authScheme || '', headers
  })).digest('hex');
}
function toolNames(value) {
  return Array.isArray(value) ? value.map(t => typeof t === 'string' ? t : t?.name)
    .filter(t => typeof t === 'string') : [];
}
function safeError(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  const http = /^MCP HTTP error (\d{3})\.$/.exec(message);
  if (http) {
    if (http[1] === '401') return 'The server rejected the saved login (HTTP 401).';
    if (http[1] === '403') return 'The saved login does not have access (HTTP 403).';
    if (http[1] === '404') return 'The MCP endpoint was not found (HTTP 404).';
    return 'MCP HTTP error ' + http[1] + '.';
  }
  if (/timed out/i.test(message)) return 'The MCP connection timed out. Check the server and try Test again.';
  const fixed = new Set([
    'MCP session expired. Reconnect before continuing.', 'Unsupported MCP protocol version.',
    'Unsupported MCP response format.', 'Malformed MCP JSON.', 'Invalid MCP tool list.',
    'Invalid or duplicate MCP tool.', 'MCP tool catalogue is too large.',
    'MCP catalogue page limit reached.', 'MCP server returned a JSON-RPC error.',
    'Configure the MCP server first.'
  ]);
  return fixed.has(message) ? message : 'MCP connection failed. Check the server address and saved login.';
}

function createConnectionSettings(baseSettings = require('./mcp-settings.cjs').createSettings(), options = {}) {
  const now = options.now || Date.now;
  const cacheMs = Math.min(60000, Math.max(0, options.cacheMs ?? 60000));
  let verification = null, activeKey = '', queue = Promise.resolve();

  function serial(work, signal) {
    const next = queue.then(() => {
      stop(signal);
      return baseSettings.withRead ? baseSettings.withRead(work) : work(baseSettings);
    });
    queue = next.then(() => {}, () => {});
    return next;
  }
  async function current(signal, source) {
    const profile = await source.get(signal);
    stop(signal);
    const key = identity(profile);
    if (activeKey !== key) verification = null;
    activeKey = key;
    return {profile, key};
  }
  function remember(profile, key, tools, error = '') {
    const at = now();
    const result = {
      ...metadata(profile), connected: !error, verified: !error,
      connectionState: error ? 'error' : 'ready', checkedAt: new Date(at).toISOString(),
      tools: error ? [] : toolNames(tools), connectionError: error
    };
    result.toolCount = result.tools.length;
    if (activeKey === key) verification = {key, at, result};
    return {...result, tools: [...result.tools]};
  }
  async function check(profile, key, signal, source) {
    if (!profile) { verification = null; return metadata(null); }
    try {
      // The base implementation closes the probe session before returning.
      const result = await source.action('test', {}, signal);
      stop(signal);
      const latest = await current(signal, source);
      if (latest.key !== key) return {
        ...metadata(latest.profile), connectionError: 'Settings changed during verification. Test again.'
      };
      if (!result?.connected) throw new Error('MCP connection was not verified.');
      return remember(profile, key, result.tools);
    } catch (error) {
      if (cancelled(signal, error)) throw error;
      const latest = await current(signal, source);
      if (latest.key !== key) return {
        ...metadata(latest.profile), connectionError: 'Settings changed during verification. Test again.'
      };
      return remember(profile, key, [], safeError(error));
    }
  }
  async function action(kind, body = {}, signal) {
    const asked = now();
    return serial(async source => {
      if (kind === 'remove') {
        verification = null; activeKey = '';
        await baseSettings.action('remove', body, signal);
        const {profile} = await current(signal, source);
        return metadata(profile);
      }
      if (kind === 'save') {
        // Delegate blank-login preservation and durable storage to the base.
        // A failed connection check must not discard successfully saved settings.
        await baseSettings.action('save', body, signal);
        verification = null;
        const {profile, key} = await current(signal, source);
        return check(profile, key, signal, source);
      }
      if (kind === 'status' || kind === 'test') {
        const {profile, key} = await current(signal, source);
        const draftTest = kind === 'test' && body && Object.hasOwn(body, 'url');
        if (!profile && !draftTest) return metadata(null);
        if (draftTest) {
          // A test of unsaved fields never marks the saved profile as connected.
          try {
            const result = await source.action('test', body, signal);
            stop(signal);
            if (!result?.connected) throw new Error('MCP connection was not verified.');
            // Only the base's validated public metadata may be reflected. In
            // particular, never echo an invalid URL containing pasted secrets.
            let credentials = result.url === profile?.url ? profile : {};
            if (body.clearToken === true) credentials = {};
            else if (typeof body.token === 'string' && body.token.trim()) {
              credentials = {token: body.token.trim(), authScheme: body.authScheme};
            } else if (body.headers && Object.keys(body.headers).length) {
              credentials = {headers: body.headers};
            }
            const tested = {...credentials, name: result.name || '', url: result.url || ''};
            const output = remember(tested, null, result.tools);
            if (typeof result.hasToken === 'boolean') output.hasToken = result.hasToken;
            const auth = String(result.authentication || result.authType || '').toLowerCase();
            if (auth === 'basic') output.authentication = 'Basic';
            if (auth === 'bearer') output.authentication = 'Bearer';
            if (!output.hasToken) output.authentication = 'None';
            return {...output, draft: true};
          } catch (error) {
            if (cancelled(signal, error)) throw error;
            return {...remember(profile, null, [], safeError(error)), draft: true};
          }
        }
        // A check that ended after this question was asked answers it too.
        if (verification?.key === key && now() >= verification.at && (kind === 'test' ? verification.at >= asked :
            verification.result.verified && now() - verification.at < cacheMs)) {
          return {...verification.result, tools: [...verification.result.tools]};
        }
        return check(profile, key, signal, source);
      }
      throw new Error('Unknown MCP settings action.');
    }, signal);
  }
  async function importConnection(profile, signal) {
    return serial(async source => {
      if (typeof baseSettings.importConnection !== 'function') {
        throw new Error('This settings store cannot import a bundled connection.');
      }
      // Preset profiles contain normalized headers and use the base's private
      // importer, never the browser-facing save API. Empty headers deliberately
      // clear previous credentials; selecting a preset can re-enable a saved
      // disconnect marker because that is an explicit user selection.
      await baseSettings.importConnection(profile, signal);
      verification = null;
      const saved = await current(signal, source);
      return check(saved.profile, saved.key, signal, source);
    }, signal);
  }
  async function open(signal) {
    return serial(async source => {
      const {profile, key} = await current(signal, source);
      let client;
      try {
        client = await source.open(signal);
        stop(signal);
        const latest = await current(signal, source);
        if (latest.key !== key) throw new Error('MCP settings changed. Reconnect before continuing.');
        remember(profile, key, client.tools);
      } catch (error) {
        if (client) await client.close();
        if (!cancelled(signal, error) && activeKey === key) remember(profile, key, [], safeError(error));
        throw error;
      }
      return {
        ...client,
        async call(name, args, callSignal) {
          try {
            const result = await client.call(name, args, callSignal);
            // A tool-level isError response is not a broken connection.
            if (activeKey === key) remember(profile, key, client.tools);
            return result;
          } catch (error) {
            if (!cancelled(callSignal, error) && activeKey === key) {
              remember(profile, key, [], safeError(error));
            }
            throw error;
          }
        },
        close: () => client.close()
      };
    }, signal);
  }
  return {get: signal => baseSettings.get(signal), action, open, importConnection};
}

module.exports = {createConnectionSettings};
