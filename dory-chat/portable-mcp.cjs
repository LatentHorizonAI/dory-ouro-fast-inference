'use strict';

// Portable connection profiles stay on the local Node server. Never send headers
// to the browser, model prompt, tool trace, or a diagnostic response.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

function settingsPath(env = process.env) {
  const root = env.LOCALAPPDATA || env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(root, 'DoryGUIAIFramework', 'mcp-connection.json');
}

function validateConnection(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid MCP connection profile.');
  if (value.disabled === true) return { schemaVersion: 1, disabled: true };
  if (value.schemaVersion !== 1) throw Error('Unsupported MCP connection profile version.');
  let url;
  try { url = new URL(value.url); } catch { throw Error('Enter a valid MCP server URL.'); }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw Error('Remote MCP servers require HTTPS.');
  if (url.username || url.password || url.hash) throw Error('Store authentication in headers, not the server URL.');
  if (url.search) throw Error('Use a server URL without query parameters; keep credentials in headers.');
  if (value.transport && value.transport !== 'streamable-http') throw Error('This profile requires Streamable HTTP MCP.');
  const incoming = value.headers || {};
  if (typeof incoming !== 'object' || Array.isArray(incoming)) throw Error('Invalid MCP authentication headers.');
  const headers = Object.create(null);
  const prohibited = new Set(['host', 'content-length', 'connection', 'accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version']);
  const seen = new Set();
  for (const [key, val] of Object.entries(incoming)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || prohibited.has(key.toLowerCase())) throw Error('Unsupported MCP request header.');
    if (seen.has(key.toLowerCase())) throw Error('Duplicate MCP request header.');
    if (typeof val !== 'string' || /[\r\n\0]/.test(val) || val.length > 8192) throw Error('Invalid MCP request header value.');
    seen.add(key.toLowerCase());
    headers[key] = val;
  }
  return { schemaVersion: 1, name: typeof value.name === 'string' ? value.name.slice(0, 100) : 'MCP server',
    url: url.href, transport: 'streamable-http', headers };
}

function loadConnection(options = {}) {
  const env = options.env || process.env;
  const appRoot = options.appRoot || __dirname;
  const userFile = options.userFile || settingsPath(env);
  const explicit = env.DORY_MCP_CONFIG;
  const candidates = explicit ? [[explicit, 'explicit']] : [
    [userFile, 'saved'], [path.join(appRoot, 'private', 'mcp-connection.json'), 'private-bundle']
  ];
  for (const [file, source] of candidates) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); }
    catch (err) {
      if (err.code === 'ENOENT' && !explicit) continue;
      throw Error('The selected MCP configuration cannot be read.');
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw Error('The MCP configuration is not valid JSON.'); }
    return { connection: validateConnection(parsed), source };
  }
  return { connection: null, source: 'unconfigured' };
}

function saveConnection(value, options = {}) {
  const connection = validateConnection(value);
  const file = options.userFile || settingsPath(options.env || process.env);
  const parent = path.dirname(file);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const temp = path.join(parent, '.mcp-' + crypto.randomBytes(12).toString('hex') + '.tmp');
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(connection, null, 2) + '\n');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
  return publicConnection({ connection, source: 'saved' });
}

function publicConnection(loaded) {
  const connection = loaded.connection;
  if (!connection || connection.disabled) return { configured: false, source: loaded.source, disabled: !!connection?.disabled };
  return { configured: true, name: connection.name, url: connection.url,
    transport: connection.transport, hasCredential: Object.keys(connection.headers).length > 0, source: loaded.source };
}

module.exports = { settingsPath, validateConnection, loadConnection, saveConnection, publicConnection };
