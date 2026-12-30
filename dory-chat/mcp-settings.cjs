'use strict';

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { constants: C } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { TextDecoder } = require('node:util');
const { connect, validateUrl, authentication } = require('./mcp-client.cjs');
const { loadConnection } = require('./portable-mcp.cjs');

const WINDOWS = process.platform === 'win32';
const LIMIT = 64 * 1024;
const own = x => WINDOWS || x.uid === process.getuid();
const blocked = () => { throw new Error('Unable to access private MCP settings.'); };
const invalid = () => { throw new Error('Invalid MCP profile. Check the name, URL and authentication.'); };
function stop(signal) {
  if (signal?.aborted) {
    const e = new Error('Settings operation cancelled.');
    e.name = 'AbortError';
    throw e;
  }
}
function parse(bytes) {
  try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)); }
  catch { invalid(); }
}
function normalise(body, saved, internal = false) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      !Object.hasOwn(body, 'url') || typeof body.url !== 'string' ||
      (body.name !== undefined && typeof body.name !== 'string') ||
      (body.token !== undefined && typeof body.token !== 'string') ||
      (body.username !== undefined && typeof body.username !== 'string') ||
      (body.password !== undefined && typeof body.password !== 'string') ||
      (body.authType !== undefined && !['none','bearer','basic'].includes(body.authType)) ||
      (body.authScheme !== undefined && !['Basic','Bearer'].includes(body.authScheme)) ||
      (body.clearToken !== undefined && typeof body.clearToken !== 'boolean') ||
      (!internal && Object.hasOwn(body,'headers'))) invalid();
  const url = validateUrl(body.url.trim());
  const name = (body.name || '').trim();
  if (name.length > 100 || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name)) invalid();
  const supplied = (body.token || '').trim();
  if (!/^[\x21-\x7e]{0,8192}$/.test(supplied)) invalid();
  const username = body.username || '', password = body.password || '';
  if (username.length > 512 || password.length > 4096 ||
      /[:\x00-\x1f\x7f]/.test(username) || /[\x00-\x1f\x7f]/.test(password)) invalid();
  const same = saved?.url === url;
  const oldHeaders = same ? authentication(saved).headers : {};
  const oldAuthorization = Object.entries(oldHeaders).find(([key])=>key.toLowerCase()==='authorization')?.[1] || '';
  let headers;
  if (body.clearToken === true || body.authType === 'none') headers = {};
  else if (internal && Object.hasOwn(body,'headers')) {
    if (username || password) invalid();
    headers = authentication({headers:body.headers,token:supplied,authScheme:body.authScheme}).headers;
  } else if (body.authType === 'basic') {
    if (supplied || (!!username !== !!password)) invalid();
    headers = username && password ? authentication({headers:{
      Authorization:'Basic '+Buffer.from(username+':'+password,'utf8').toString('base64')
    }}).headers : /^Basic\s/i.test(oldAuthorization) ? oldHeaders : {};
  } else {
    if (username || password) invalid();
    if (body.authType==='bearer' && body.authScheme==='Basic') invalid();
    headers = supplied ? authentication({token:supplied,authScheme:body.authScheme}).headers :
      body.authType === 'bearer' && !/^Bearer\s/i.test(oldAuthorization) ? {} : oldHeaders;
  }
  return {name,url,headers};
}
function status(profile, client = null) {
  const headers=profile?.headers || {};
  const authorization=Object.entries(headers).find(([name])=>name.toLowerCase()==='authorization')?.[1] || '';
  const authMode=/^Basic\s/i.test(authorization)?'basic':/^Bearer\s/i.test(authorization)?'bearer':Object.keys(headers).length?'custom':'none';
  const hasCredential=Object.keys(headers).length>0;
  return {
    configured:!!profile, name:profile?.name ?? '', url:profile?.url ?? '',
    hasToken:hasCredential, hasCredential, authType:authMode==='custom'?'none':authMode,
    authMode, connected:!!client,
    tools:client ? client.tools.map(t=>t.name) : []
  };
}

// The command is fixed. Raw profile bytes cross anonymous pipes only. Do not
// allow script/profile arguments, shell interpolation or an unprotected fallback.
function dpapi(bytes, protect, signal) {
  stop(signal);
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows',
    'System32','WindowsPowerShell','v1.0','powershell.exe');
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$buffer=New-Object System.IO.MemoryStream",
    "[Console]::OpenStandardInput().CopyTo($buffer)",
    "$scope=[System.Security.Cryptography.DataProtectionScope]::CurrentUser",
    "$outputBytes=[System.Security.Cryptography.ProtectedData]::" +
      (protect ? 'Protect' : 'Unprotect') + "($buffer.ToArray(),$null,$scope)",
    "$stdout=[Console]::OpenStandardOutput()",
    "$stdout.Write($outputBytes,0,$outputBytes.Length)",
    "$stdout.Flush()"
  ].join(';');
  return new Promise((resolve,reject) => {
    const child=spawn(executable,[
      '-NoLogo','-NoProfile','-NonInteractive','-WindowStyle','Hidden',
      '-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')
    ],{ shell:false, windowsHide:true, stdio:['pipe','pipe','ignore'] });
    const chunks=[];
    let size=0, ended=false;
    function finish(success) {
      if (ended) return;
      ended=true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',cancel);
      if (!success || !size) {
        if (child.exitCode === null) child.kill();
        reject(new Error('Could not protect or read MCP settings for this Windows user.'));
      } else resolve(Buffer.concat(chunks));
    }
    const cancel=()=>finish(false);
    const timer=setTimeout(cancel,15000);
    signal?.addEventListener('abort',cancel,{once:true});
    child.on('error',cancel);
    child.stdin.on('error',cancel);
    child.stdout.on('error',cancel);
    child.stdout.on('data',chunk=>{
      size+=chunk.length;
      if (size>LIMIT) return cancel();
      chunks.push(chunk);
    });
    child.on('close',code=>finish(code===0));
    child.stdin.end(bytes);
  });
}

async function inspect(file) {
  try { return await fs.lstat(file); }
  catch (err) { if (err.code==='ENOENT') return null; throw err; }
}
function regular(s, restricted) {
  if (!s.isFile() || s.isSymbolicLink() || s.nlink!==1 || s.size > LIMIT ||
      (restricted && (!own(s) || (!WINDOWS && (s.mode & 0o077))))) blocked();
}
async function readBounded(file, restricted = true) {
  const before=await inspect(file);
  if (!before) return null;
  regular(before,restricted);
  const h=await fs.open(file,C.O_RDONLY | (C.O_NOFOLLOW || 0) | (C.O_NONBLOCK || 0));
  try {
    const s=await h.stat();
    regular(s,restricted);
    if (s.dev!==before.dev || s.ino!==before.ino) blocked();
    const data=Buffer.alloc(s.size);
    let at=0;
    while(at<data.length) {
      const {bytesRead}=await h.read(data,at,data.length-at,at);
      if (!bytesRead) blocked();
      at+=bytesRead;
    }
    if ((await h.stat()).size!==s.size) blocked();
    return data;
  } finally { await h.close(); }
}

function createSettings(dataDir = path.join(os.homedir(),'.dory-gui-ai-framework'), portable = {}) {
  const dir=path.resolve(dataDir);
  if (!dataDir || dir===path.parse(dir).root || /^[\\/]{2}/.test(dir)) blocked();
  const file=path.join(dir,'mcp-settings.json');
  let queue=Promise.resolve();
  function serial(fn, signal) {
    const next=queue.then(async()=>{
      stop(signal);
      try { return await fn(); }
      catch { stop(signal); blocked(); }
    });
    queue=next.then(()=>{},()=>{});
    return next;
  }
  async function directory(create) {
    if (create) await fs.mkdir(dir,{recursive:true,mode:0o700});
    const s=await inspect(dir);
    if (!s && !create) return false;
    if (!s || !s.isDirectory() || s.isSymbolicLink() || !own(s) ||
        (!WINDOWS && (s.mode & 0o022))) blocked();
    return true;
  }
  async function load(signal,memo) {
    if (!await directory(false)) return null;
    const bytes=await readBounded(file);
    if (!bytes) return null;
    const record=parse(bytes);
    if (record?.version!==1) blocked();
    if (record.disabled===true) return {disabled:true};
    let profile;
    if (WINDOWS) {
      if (record.protection!=='DPAPI-CurrentUser' || typeof record.data!=='string') blocked();
      // The file, ownership and record are rechecked on every read. Reuse a
      // DPAPI decode only for identical protected bytes within this operation.
      if (memo?.bytes?.equals(bytes)) profile=memo.profile;
      else {
        profile=parse(await dpapi(Buffer.from(record.data,'base64'),false,signal));
        if (memo) { memo.bytes=bytes; memo.profile=profile; }
      }
    } else {
      if (record.protection!=='owner-only') blocked();
      profile=record.profile;
    }
    stop(signal);
    return normalise(profile,undefined,true);
  }
  async function save(profile,signal) {
    await directory(true);
    const existing=await inspect(file);
    if (existing) regular(existing,true);
    const record=profile===null ? {version:1,disabled:true} : WINDOWS ? {
      version:1, protection:'DPAPI-CurrentUser',
      data:(await dpapi(Buffer.from(JSON.stringify(profile)),true,signal)).toString('base64')
    } : {version:1,protection:'owner-only',profile};
    const data=Buffer.from(JSON.stringify(record));
    if (data.length>LIMIT) blocked();
    const tmp=path.join(dir,'.mcp-settings-'+randomUUID()+'.tmp');
    stop(signal);
    const handle=await fs.open(tmp,'wx',0o600);
    let renamed=false;
    try {
      try {
        if (!WINDOWS) await handle.chmod(0o600);
        await handle.writeFile(data);
        await handle.sync();
      } finally { await handle.close(); }
      stop(signal);
      await fs.rename(tmp,file);
      renamed=true;
    } finally {
      if (!renamed) await fs.unlink(tmp).catch(()=>{});
    }
    return status(profile);
  }
  // Existing encrypted GUI settings win. On a fresh installation, import the
  // private profile (if present) once, immediately into the ordinary protected
  // store. A saved disconnect marker prevents the bundle re-enabling itself.
  async function effective(signal,memo) {
    const saved=await load(signal,memo);
    if (saved?.disabled || (!saved && memo?.bytes)) return null;
    if (saved) return saved;
    if (portable.enabled===false) return null;
    const loaded=loadConnection({appRoot:portable.appRoot || __dirname,
      ...(portable.userFile ? {userFile:portable.userFile} : {}), env:portable.env || process.env});
    if (!loaded.connection || loaded.connection.disabled) return null;
    const profile=normalise(loaded.connection,undefined,true);
    await save(profile,signal);
    return profile;
  }
  const get=async (signal,memo,pinned=false)=>serial(async()=>{
    const before=pinned && memo?.bytes;
    const result=await effective(signal,memo);
    if (before && (!result || memo.bytes!==before)) blocked();
    return result;
  },signal);
  async function open(signal,memo) {
    const p=await get(signal,memo,true);
    if (!p) throw new Error('Configure the MCP server first.');
    const client=await connect(p,signal);
    return {name:p.name,url:p.url,...client};
  }
  async function action(action, body={}, signal, memo) {
    stop(signal);
    switch (action) {
      case 'status': return status(await get(signal));
      case 'save': {
        // Validate before scheduling and copy just the allowed primitive fields.
        normalise(body);
        const clean={name:body.name,url:body.url,token:body.token,authType:body.authType,authScheme:body.authScheme,
          username:body.username,password:body.password,clearToken:body.clearToken===true};
        return serial(async()=>{
          const saved=await effective(signal);
          return save(normalise(clean,saved),signal);
        },signal);
      }
      case 'test': {
        const saved=await get(signal,memo,true);
        const profile=body && Object.hasOwn(body,'url') ? normalise(body,saved) : saved;
        if (!profile) throw new Error('Configure the MCP server first.');
        const client=await connect(profile,signal);
        try { return status(profile,client); }
        finally { await client.close(); }
      }
      case 'remove': return serial(()=>save(null,signal),signal);
      default: throw new Error('Unknown MCP settings action.');
    }
  }
  const importConnection=(profile,signal)=>{
    const validated=normalise(profile,undefined,true);
    return serial(()=>save(validated,signal),signal);
  };
  // Keep the memo private and destroy its references on success, failure or
  // cancellation. The memo does not outlive this operation.
  async function withRead(work) {
    const memo={};
    try {
      return await work({
        get:signal=>get(signal,memo),
        open:signal=>open(signal,memo),
        action:(kind,body,signal)=>action(kind,body,signal,memo)
      });
    } finally { memo.bytes=memo.profile=null; }
  }
  return {get:signal=>get(signal),action:(kind,body,signal)=>action(kind,body,signal),
    open:signal=>open(signal),importConnection,withRead};
}

async function importProfile(argv) {
  if (argv[0]!=='--import' || argv.length>2) invalid();
  let bytes;
  if (argv[1] && argv[1]!=='-') {
    bytes=await readBounded(path.resolve(argv[1]),false);
  } else {
    const parts=[];
    let total=0;
    if (process.stdin.isTTY) invalid();
    for await (const part of process.stdin) {
      total+=part.length;
      if (total>LIMIT) invalid();
      parts.push(part);
    }
    bytes=Buffer.concat(parts);
  }
  if (!bytes) invalid();
  const profile=normalise(parse(bytes),undefined,true);
  const settings=createSettings();
  await settings.importConnection(profile);
  process.stdout.write('MCP profile imported.\n');
}
if (require.main===module) {
  importProfile(process.argv.slice(2)).catch(()=>{
    process.stderr.write('MCP profile import failed. Check the profile and user permissions.\n');
    process.exitCode=1;
  });
}
module.exports={createSettings};

