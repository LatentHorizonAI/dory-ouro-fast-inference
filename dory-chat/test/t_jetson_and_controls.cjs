'use strict';
// Focused tests for explicit Jetson BF16 loopback consultation and tool control switches
// (frontend UI controls + backend effective switches + Tools-off sends zero tools).
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {test, done, TMP} = require('./h.cjs');
const {APP, agent, ctxm, engine, tools, go} = require('./fake.cjs');
const {createApp} = require(APP + '/server.cjs');
const jetsonMod = require(APP + '/jetson-consult.cjs');
const {openWindow, storage, wait} = require('./sim/page-lib.cjs');

const ok = r => {
  assert.equal(r.error, null, r.error && (r.error.stack || String(r.error)));
  assert.ok(r.done, 'expected done event');
};

async function startFakeJetson(handler) {
  const received = [];
  const srv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const entry = {
      method: req.method,
      url: req.url,
      headers: {...req.headers},
      body: raw ? JSON.parse(raw) : null
    };
    received.push(entry);
    if (handler) return handler(entry, res);
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        object: 'list',
        data: [{id: '/home/a/SSD/Models/Dory2/NVIDIA-Nemotron-Labs-Dory2.0-4B-BF16.gguf', owned_by: 'llamacpp'}]
      }));
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        id: 'chatcmpl-jetson-1',
        model: entry.body?.model || 'bf16',
        choices: [{
          index: 0,
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: 'Jetson BF16 answer to: ' + entry.body.messages.at(-1).content,
            ...(entry.body?.chat_template_kwargs?.enable_thinking ? {reasoning_content: 'BF16 chain of thought'} : {})
          }
        }],
        usage: {prompt_tokens: 18, completion_tokens: 12, total_tokens: 30},
        timings: {predicted_per_second: 14.25}
      }));
    }
    res.statusCode = 404;
    res.end('not found');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  return {
    endpoint: 'http://127.0.0.1:' + port + '/v1/chat/completions',
    received,
    close: () => new Promise(r => { srv.closeAllConnections(); srv.close(r); })
  };
}

// --- 1. Loopback-only enforcement & OpenAI-compatible client ---

test('jetson-consult enforces loopback-only endpoints and rejects overrides or credentials', () => {
  assert.equal(jetsonMod.DEFAULT_ENDPOINT, 'http://127.0.0.1:8080/v1/chat/completions');
  for (const bad of [
    'http://192.168.55.1:8080/v1/chat/completions',
    'https://127.0.0.1:8080/v1/chat/completions',
    'http://example.com/v1/chat/completions',
    'http://10.0.0.5:8080/v1/chat/completions',
    'http://user:pass@127.0.0.1:8080/v1/chat/completions',
    'not-a-url'
  ]) {
    assert.throws(() => jetsonMod.assertLoopbackUrl(bad), /loopback|credentials|valid/i, bad);
  }
  assert.equal(jetsonMod.assertLoopbackUrl('http://127.0.0.1:8080/v1/chat/completions').hostname, '127.0.0.1');
  assert.throws(() => jetsonMod.normalizeInput({prompt: 'hi', endpoint: 'http://192.168.55.1:8080/v1/chat/completions'}), /cannot be overridden/i);
  assert.throws(() => jetsonMod.normalizeInput({prompt: 'hi', url: 'http://evil.invalid'}), /cannot be overridden/i);
  assert.throws(() => jetsonMod.normalizeInput({prompt: 'hi', headers: {Authorization: 'Bearer x'}}), /cannot be overridden/i);
});

test('jetson-consult talks OpenAI-compatible JSON to loopback server without auth headers and blocks redirects', async () => {
  const srv = await startFakeJetson();
  try {
    const client = jetsonMod.createJetsonConsult({endpoint: srv.endpoint});
    const st = await client.status();
    assert.equal(st.reachable, true);
    assert.equal(st.endpoint, srv.endpoint);
    assert.match(st.model, /BF16\.gguf$/);

    const res = await client.consult({
      prompt: 'Verify 2+2',
      system: 'Be concise.',
      max_tokens: 128,
      temperature: 0.1,
      reasoning: true
    });
    assert.equal(res.ok, true);
    assert.equal(res.source, 'jetson-bf16');
    assert.equal(res.reply, 'Jetson BF16 answer to: Verify 2+2');
    assert.equal(res.reasoning, 'BF16 chain of thought');
    assert.equal(res.tokens_per_second, 14.25);
    assert.deepEqual(res.usage, {prompt_tokens: 18, completion_tokens: 12, total_tokens: 30});

    const post = srv.received.find(r => r.method === 'POST' && r.url === '/v1/chat/completions');
    assert.ok(post);
    assert.equal(post.headers.authorization, undefined);
    assert.equal(post.body.stream, false);
    assert.equal(post.body.max_tokens, 128);
    assert.equal(post.body.temperature, 0.1);
    assert.deepEqual(post.body.chat_template_kwargs, {enable_thinking: true});
    assert.deepEqual(post.body.messages, [
      {role: 'system', content: 'Be concise.'},
      {role: 'user', content: 'Verify 2+2'}
    ]);
  } finally {
    await srv.close();
  }

  // Redirects off loopback must fail closed.
  const redir = await startFakeJetson((entry, res) => {
    res.statusCode = 302;
    res.setHeader('Location', 'https://example.com/v1/chat/completions');
    res.end();
  });
  try {
    const client = jetsonMod.createJetsonConsult({endpoint: redir.endpoint});
    await assert.rejects(client.consult({prompt: 'hi'}), /Could not reach the Jetson (?:BF16 )?API/);
  } finally {
    await redir.close();
  }
});

// --- 2. Agent explicit Jetson consult + preserving local model and SG MCP ---

test('Dory can explicitly consult Jetson BF16 while preserving local model and SG MCP', async () => {
  const srv = await startFakeJetson();
  const mcpCalls = [];
  const fakeRemote = {
    name: 'SG1',
    url: 'https://sg1.example.test/mcp',
    tools: [{name: 'sg_status', description: 'Check SG', inputSchema: {type: 'object', properties: {}, additionalProperties: false}, annotations: {readOnlyHint: true}}],
    call: async (name, args) => { mcpCalls.push([name, args]); return {content: [{type: 'text', text: 'sg ok'}]}; },
    ready: async () => {},
    close: async () => {}
  };
  try {
    const jetsonClient = jetsonMod.createJetsonConsult({endpoint: srv.endpoint});
    const events = [];
    const e = engine([
      {tool: 'consult_jetson_bf16', args: {prompt: 'Check BF16 precision'}},
      {tool: 'mcp_tools', args: {action: 'call', name: 'sg_status', arguments: {}}},
      {text: 'Combined local, Jetson BF16, and SG MCP answer.'}
    ]);
    await agent.run(
      {tools: true, mcp: true, computer: false, autonomous: false, think: false, ctx: 8192, messages: [{role: 'user', content: 'Consult Jetson and SG'}]},
      {signal: new AbortController().signal, write: x => events.push(JSON.parse(JSON.stringify(x))), workspace: path.join(TMP, 'tmp-jetson-ws'), settings: {open: async () => fakeRemote}, engine: e, computer: tools(), jetsonClient}
    );
    assert.equal(e.requests.length, 3);
    assert.ok(e.requests[0].tools.some(t => t.function.name === 'consult_jetson_bf16'));
    assert.ok(e.requests[0].tools.some(t => t.function.name === 'mcp_tools'));
    assert.deepEqual(mcpCalls, [['sg_status', {}]]);
    assert.ok(srv.received.some(r => r.method === 'POST' && r.url === '/v1/chat/completions'));
    assert.equal(events.filter(x => x.text).map(x => x.text).join(''), 'Combined local, Jetson BF16, and SG MCP answer.');
    const line = ctxm.stepLine('consult_jetson_bf16', {prompt: 'Check BF16'}, {ok: true, reply: 'Verified.'}, 'complete');
    assert.match(line, /consulted Jetson.*Verified\./);
  } finally {
    await srv.close();
  }
});

// --- 3. Backend effective switches & Tools off sends ZERO tools ---

test('backend honors effective switches individually and Tools off sends no tools', async () => {
  const srv = await startFakeJetson();
  let mcpOpens = 0;
  const fakeSettings = {
    open: async () => {
      mcpOpens++;
      return {
        name: 'SG1', url: 'https://sg1.example.test/mcp',
        tools: [{name: 'sg_ping', description: 'ping', inputSchema: {type: 'object', properties: {}, additionalProperties: false}}],
        call: async () => ({content: [{type: 'text', text: 'pong'}]}),
        ready: async () => {},
        close: async () => {}
      };
    }
  };
  const fakeCapability = {
    tools: [{type: 'function', function: {name: 'dory_schedule', description: 'sched', parameters: {type: 'object', properties: {}, additionalProperties: false}}}],
    prompt: 'Persistent Dory is paused/stopped.',
    execute: async () => ({ok: true})
  };
  const jetsonClient = jetsonMod.createJetsonConsult({endpoint: srv.endpoint});

  async function runOne(q, script = ['Plain reply.']) {
    const events = [];
    const e = engine(script);
    const counted = [];
    const origCount = e.count;
    e.count = async req => { counted.push(JSON.parse(JSON.stringify(req))); return origCount(req); };
    let error = null;
    try {
      await agent.run(
        {think: false, ctx: 8192, messages: [{role: 'user', content: 'Hello'}], ...q},
        {signal: new AbortController().signal, write: x => events.push(JSON.parse(JSON.stringify(x))), workspace: path.join(TMP, 'tmp-switches-ws'), settings: fakeSettings, engine: e, computer: tools(), capability: fakeCapability, jetsonClient}
      );
    } catch (err) { error = err; }
    return {events, error, requests: e.requests, counted};
  }

  try {
    // 3a. Tools OFF (even with autonomous:true and persistent capability present) -> ZERO tools sent!
    const off = await runOne({tools: false, computer: false, autonomous: true, mcp: false});
    assert.equal(off.error, null);
    assert.equal(off.requests.length, 1);
    assert.equal(off.requests[0].tools, undefined);
    assert.equal('tools' in off.requests[0], false);
    assert.equal(off.requests[0].tool_choice, undefined);
    assert.equal(off.requests[0].parallel_tool_calls, undefined);
    for (const c of off.counted) assert.equal('tools' in c, false);
    assert.equal(mcpOpens, 0);
    assert.match(off.requests[0].messages[0].content, /Tools are switched off/);
    assert.doesNotMatch(off.requests[0].messages[0].content, /AUTONOMOUS MODE is on/);
    assert.doesNotMatch(off.requests[0].messages[0].content, /consult_jetson_bf16/);
    assert.doesNotMatch(off.requests[0].messages[0].content, /Persistent Dory/);

    // 3b. Direct invalid combinations with Tools OFF fail closed without calling engine or MCP.
    const badMcp = await runOne({tools: false, mcp: true});
    assert.match(badMcp.error.message, /Enable Tools before MCP/);
    assert.equal(badMcp.requests.length, 0);
    assert.equal(mcpOpens, 0);

    const badComp = await runOne({tools: false, computer: true});
    assert.match(badComp.error.message, /Enable Tools before Computer/);
    assert.equal(badComp.requests.length, 0);

    // 3c. Tools ON, all three sub-switches OFF (computer=false, autonomous=false, mcp=false).
    const toolsOnly = await runOne({tools: true, computer: false, autonomous: false, mcp: false}, [
      {tool: 'computer_observe', args: {}},
      'No screen tool.'
    ]);
    assert.equal(toolsOnly.error, null);
    const namesOnly = toolsOnly.requests[0].tools.map(t => t.function.name);
    if (process.platform === 'win32') {
      assert.ok(namesOnly.includes('write_pc_file'), 'PC file tools remain available when Tools is on');
      assert.ok(namesOnly.includes('run_cli'), 'CLI tool remains available when Tools is on');
    }
    assert.ok(namesOnly.includes('consult_jetson_bf16'), 'Jetson tool works with Tools on and MCP/Computer/Autonomous off');
    assert.ok(!namesOnly.some(n => n.startsWith('computer_')), 'no computer_* tools when computer=false');
    assert.ok(!namesOnly.includes('mcp_tools'), 'no mcp_tools when mcp=false');
    assert.equal(mcpOpens, 0);
    assert.doesNotMatch(toolsOnly.requests[0].messages[0].content, /AUTONOMOUS MODE is on/);
    assert.match(toolsOnly.requests[1].messages.at(-1).content, /There is no tool called computer_observe/);

    // 3d. Tools ON + Computer ON only (autonomous=false, mcp=false).
    const compOnly = await runOne({tools: true, computer: true, autonomous: false, mcp: false});
    assert.equal(compOnly.error, null);
    const namesComp = compOnly.requests[0].tools.map(t => t.function.name);
    assert.ok(namesComp.includes('computer_observe'));
    assert.ok(!namesComp.includes('mcp_tools'));
    assert.equal(mcpOpens, 0);
    assert.doesNotMatch(compOnly.requests[0].messages[0].content, /AUTONOMOUS MODE is on/);

    // 3e. Tools ON + Autonomous ON only (computer=false, mcp=false).
    const autoOnly = await runOne({tools: true, computer: false, autonomous: true, mcp: false}, [
      'Would you like me to proceed?',
      'DONE'
    ]);
    assert.equal(autoOnly.error, null);
    assert.match(autoOnly.requests[0].messages[0].content, /AUTONOMOUS MODE is on/);
    assert.equal(autoOnly.requests.length, 2, 'autonomous mode nudged permission question');
    assert.ok(!autoOnly.requests[0].tools.some(t => t.function.name.startsWith('computer_')));
    assert.ok(!autoOnly.requests[0].tools.some(t => t.function.name === 'mcp_tools'));
    assert.equal(mcpOpens, 0);

    // 3f. Tools ON + MCP ON only (computer=false, autonomous=false).
    const mcpOnly = await runOne({tools: true, computer: false, autonomous: false, mcp: true});
    assert.equal(mcpOnly.error, null);
    assert.equal(mcpOpens, 1);
    const namesMcp = mcpOnly.requests[0].tools.map(t => t.function.name);
    assert.ok(namesMcp.includes('mcp_tools'));
    assert.ok(!namesMcp.some(n => n.startsWith('computer_')));
    assert.doesNotMatch(mcpOnly.requests[0].messages[0].content, /AUTONOMOUS MODE is on/);

    assert.deepEqual(agent.effectiveSwitches({tools: false, computer: true, autonomous: true, mcp: true}), {tools: false, computer: false, autonomous: false, mcp: false});
    assert.deepEqual(agent.effectiveSwitches({tools: true, computer: false, autonomous: true, mcp: false}), {tools: true, computer: false, autonomous: true, mcp: false});
  } finally {
    await srv.close();
  }
});

// --- 4. Server endpoints for /jetson/status, /jetson/consult and /chat tools:false ---

test('server exposes authenticated loopback /jetson endpoints without touching local model and /chat tools:false sends no tools', async () => {
  const srv = await startFakeJetson();
  const seenRequests = [];
  let localReleases = 0;
  const fakeEngine = {
    hold: () => () => {},
    count: async () => 20,
    sizes: async () => [],
    warm: async () => 'ready',
    release: async () => { localReleases++; },
    shutdown: () => {},
    current: () => null,
    stream: async (req, signal, on) => {
      seenRequests.push(JSON.parse(JSON.stringify(req)));
      on({delta: {content: 'Local reply'}});
      on({delta: {}, finish_reason: 'stop', tokenCount: 2});
    }
  };
  const appDir = fs.mkdtempSync(path.join(TMP, 'tmp-jetson-app-'));
  const app = createApp({
    engine: fakeEngine,
    settings: {read: () => ({}), action: async () => ({configured: false})},
    profiles: {list: async () => [], select: async () => ({})},
    workspace: path.join(appDir, 'ws'),
    autonomyDir: path.join(appDir, 'autonomy'),
    vision: {find: () => null, save: () => ({}), forget: () => 0},
    jetson: jetsonMod.createJetsonConsult({endpoint: srv.endpoint})
  });
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  const home = 'http://127.0.0.1:' + app.address().port;
  const page = await (await fetch(home + '/')).text();
  const key = /name="session" content="([0-9a-f]+)"/.exec(page)[1];
  const post = (p, body) => fetch(home + p, {
    method: 'POST',
    headers: {Origin: home, 'X-Dory': key, 'Content-Type': 'application/json'},
    body: JSON.stringify(body || {})
  });
  try {
    // Session protection holds on new Jetson endpoints.
    for (const p of ['/jetson/status', '/jetson/consult']) {
      assert.equal((await fetch(home + p, {method: 'POST', headers: {Origin: home, 'Content-Type': 'application/json'}, body: '{}'})).status, 403, p);
      assert.equal((await fetch(home + p, {method: 'POST', headers: {'X-Dory': key, 'Content-Type': 'application/json'}, body: '{}'})).status, 403, p);
    }

    // Status and consult succeed without invoking or unloading local engine.
    const st = await (await post('/jetson/status', {})).json();
    assert.equal(st.reachable, true);
    const consulted = await (await post('/jetson/consult', {prompt: 'Hello Jetson'})).json();
    assert.equal(consulted.ok, true);
    assert.equal(consulted.reply, 'Jetson BF16 answer to: Hello Jetson');
    assert.equal(seenRequests.length, 0, 'explicit Jetson consult does not call local model');
    assert.equal(localReleases, 0, 'explicit Jetson consult does not unload local model');

    // /chat with tools:false sends zero tools even when persistent capability is wired on server.cjs.
    const chatRes = await post('/chat', {
      messages: [{role: 'user', content: 'Plain local turn'}],
      tools: false, computer: false, autonomous: false, mcp: false
    });
    assert.equal(chatRes.status, 200);
    const ndjson = await chatRes.text();
    assert.match(ndjson, /Local reply/);
    assert.equal(seenRequests.length, 1);
    assert.equal('tools' in seenRequests[0], false);
    assert.equal(seenRequests[0].tools, undefined);
  } finally {
    await app.autonomy.close();
    app.closeAllConnections();
    await new Promise(r => app.close(r));
    fs.rmSync(appDir, {recursive: true, force: true});
    await srv.close();
  }
});

// --- 5. Frontend UI controls: Computer, Autonomous and MCP individually switchable off + Jetson button ---

test('UI allows switching Computer, Autonomous and MCP off individually even when Tools is off, and sends effective switches', async () => {
  const s = storage();
  s.setItem('dory.tools', 'false');
  s.setItem('dory.computer', 'true');
  s.setItem('dory.autonomous', 'true');
  s.setItem('dory.mcp', 'true');

  const sentBodies = [];
  const win = openWindow('UI', s, body => {
    sentBodies.push(body);
    return [{text: 'ok'}, {done: true, tokens: 2}];
  });
  await wait(30);

  // With Tools OFF, previously ticked Computer, Autonomous, and MCP must NOT be stuck disabled.
  assert.equal(win.ids('tools').checked, false);
  assert.equal(win.ids('computer').checked, true);
  assert.equal(win.ids('autonomous').checked, true);
  assert.equal(win.ids('mcp').checked, true);
  assert.equal(win.ids('computer').disabled, false, 'Computer must be switchable off while Tools is off');
  assert.equal(win.ids('autonomous').disabled, false, 'Autonomous must be switchable off while Tools is off');
  assert.equal(win.ids('mcp').disabled, false, 'MCP must be switchable off while Tools is off');
  assert.equal(win.ids('computerLabel').classList.contains('inactive'), true);
  assert.equal(win.ids('autonomousLabel').classList.contains('inactive'), true);
  assert.equal(win.ids('mcpLabel').classList.contains('inactive'), true);

  // Sending while Tools is OFF sends effective all-false switches to backend.
  await win.send('Plain chat while sub-switches still ticked');
  assert.equal(sentBodies.length, 1);
  assert.equal(sentBodies[0].tools, false);
  assert.equal(sentBodies[0].computer, false);
  assert.equal(sentBodies[0].autonomous, false);
  assert.equal(sentBodies[0].mcp, false);
  assert.equal(sentBodies[0].mcpURL, undefined);

  // User switches off Computer, Autonomous, and MCP individually while Tools remains off.
  win.ids('computer').checked = false;
  win.ids('computer').onchange();
  assert.equal(s.getItem('dory.computer'), 'false');
  assert.equal(win.ids('computer').disabled, true, 'once switched off with Tools off, cannot enable without Tools');
  assert.equal(win.ids('autonomous').disabled, false, 'Autonomous still switchable off individually');
  assert.equal(win.ids('mcp').disabled, false, 'MCP still switchable off individually');

  win.ids('autonomous').checked = false;
  win.ids('autonomous').onchange();
  assert.equal(s.getItem('dory.autonomous'), 'false');
  assert.equal(win.ids('autonomous').disabled, true);
  assert.equal(win.ids('mcp').disabled, false, 'MCP still switchable off individually');

  win.ids('mcp').checked = false;
  win.ids('mcp').onchange();
  assert.equal(s.getItem('dory.mcp'), 'false');
  assert.equal(win.ids('mcp').disabled, true);

  // Now turn Tools ON with a configured MCP server and toggle each switch individually.
  win.eval("server = {configured:true, connected:true, url:'https://sg1.example.test/mcp', name:'SG1', tools:['t1'], authentication:'Bearer', hasToken:true};");
  win.ids('tools').checked = true;
  win.ids('tools').onchange();
  assert.equal(win.ids('computer').disabled, false);
  assert.equal(win.ids('autonomous').disabled, false);
  assert.equal(win.ids('mcp').disabled, false);

  win.ids('computer').checked = true; win.ids('computer').onchange();
  win.ids('autonomous').checked = true; win.ids('autonomous').onchange();
  win.ids('mcp').checked = true; win.ids('mcp').onchange();

  // Switch off only Computer -> backend gets computer:false, autonomous:true, mcp:true.
  win.ids('computer').checked = false; win.ids('computer').onchange();
  await win.send('No computer');
  assert.equal(sentBodies.at(-1).tools, true);
  assert.equal(sentBodies.at(-1).computer, false);
  assert.equal(sentBodies.at(-1).autonomous, true);
  assert.equal(sentBodies.at(-1).mcp, true);

  // Switch off only Autonomous -> backend gets autonomous:false, mcp:true.
  win.ids('autonomous').checked = false; win.ids('autonomous').onchange();
  await win.send('No autonomous');
  assert.equal(sentBodies.at(-1).autonomous, false);
  assert.equal(sentBodies.at(-1).mcp, true);

  // Switch off only MCP -> backend gets mcp:false and no mcpURL.
  win.ids('mcp').checked = false; win.ids('mcp').onchange();
  await win.send('No mcp');
  assert.equal(sentBodies.at(-1).mcp, false);
  assert.equal(sentBodies.at(-1).mcpURL, undefined);
});

test('UI Jetson BF16 button checks status when empty and consults /jetson/consult when prompt is given', async () => {
  const s = storage();
  const win = openWindow('JetsonUI', s, () => [{text: 'local'}, {done: true, tokens: 1}]);
  await wait(20);

  const origFetch = win.ctx.fetch;
  const jetsonCalls = [];
  win.ctx.fetch = async (url, o = {}) => {
    const u = String(url);
    if (u.endsWith('/jetson/status')) {
      jetsonCalls.push({url: u, body: JSON.parse(o.body)});
      return Response.json({ok: true, reachable: true, endpoint: 'http://127.0.0.1:8080/v1/chat/completions', model: '/home/a/SSD/Models/Dory2/NVIDIA-Nemotron-Labs-Dory2.0-4B-BF16.gguf'});
    }
    if (u.endsWith('/jetson/consult')) {
      jetsonCalls.push({url: u, body: JSON.parse(o.body)});
      return Response.json({ok: true, source: 'jetson-bf16', endpoint: 'http://127.0.0.1:8080/v1/chat/completions', model: '/home/a/SSD/Models/Dory2/NVIDIA-Nemotron-Labs-Dory2.0-4B-BF16.gguf', reply: 'Explicit BF16 answer.', usage: {completion_tokens: 4}, tokens_per_second: 15.0});
    }
    return origFetch(url, o);
  };

  // Empty prompt checks /jetson/status.
  win.ids('prompt').value = '';
  await win.ids('consultJetson').onclick();
  assert.equal(jetsonCalls.length, 1);
  assert.match(jetsonCalls[0].url, /\/jetson\/status$/);
  assert.match(win.activity(), /Jetson reachable/);

  // Non-empty prompt posts to /jetson/consult (not /chat) and renders answer with Jetson stats.
  const chatCountBefore = win.requests.filter(r => r.url.endsWith('/chat')).length;
  win.ids('prompt').value = 'Compare BF16 vs Q6';
  await win.ids('consultJetson').onclick();
  assert.equal(win.requests.filter(r => r.url.endsWith('/chat')).length, chatCountBefore, 'must not call local /chat');
  assert.equal(jetsonCalls.length, 2);
  assert.match(jetsonCalls[1].url, /\/jetson\/consult$/);
  assert.equal(jetsonCalls[1].body.messages.at(-1).content, 'Compare BF16 vs Q6');
  assert.match(win.shownText(), /Explicit BF16 answer\./);
  assert.match(win.eval('chats[0].messages[1].stats'), /Jetson \(127\.0\.0\.1:8080\)/);
});

test('jetson-consult validates all 5 complete Dory models, ctx, loops and rejects partial/traversal paths', () => {
  assert.equal(jetsonMod.normalizeModelChoice('bf16').quant, 'bf16');
  assert.equal(jetsonMod.normalizeModelChoice('dory2.0-4b-q8_0').quant, 'q8_0');
  assert.equal(jetsonMod.normalizeModelChoice('q6').quant, 'q6_k');
  assert.equal(jetsonMod.normalizeModelChoice('NVIDIA-Nemotron-Labs-Dory2.0-4B-Q5_K_M-Q8IO.gguf').quant, 'q5_k_m');
  assert.equal(jetsonMod.normalizeModelChoice('jq4').quant, 'q4_k_m');
  assert.throws(() => jetsonMod.normalizeModelChoice('NVIDIA-Nemotron-Labs-Dory2.0-4B-Q4_K_M.gguf.partial'), /partial/i);
  assert.throws(() => jetsonMod.normalizeModelChoice('../etc/passwd'), /path separators/i);
  assert.throws(() => jetsonMod.normalizeModelChoice('/home/a/model.gguf'), /path separators/i);
  assert.throws(() => jetsonMod.normalizeModelChoice('unknown.gguf'), /Unknown Jetson model/i);

  assert.equal(jetsonMod.normalizeCtxChoice(65536), 65536);
  assert.equal(jetsonMod.normalizeCtxChoice(262144), 262144);
  assert.throws(() => jetsonMod.normalizeCtxChoice(9000), /context length/i);
  assert.equal(jetsonMod.normalizeLoopsChoice(1), 1);
  assert.equal(jetsonMod.normalizeLoopsChoice(4), 4);
  assert.throws(() => jetsonMod.normalizeLoopsChoice(5), /1, 2, 3, or 4/);
  assert.equal(jetsonMod.virtualLayersForLoops(1), 52);
  assert.equal(jetsonMod.virtualLayersForLoops(2), 76);
  assert.equal(jetsonMod.virtualLayersForLoops(3), 100);
  assert.equal(jetsonMod.virtualLayersForLoops(4), 124);
  assert.deepEqual([...jetsonMod.RESTART_REQUIRED_SETTINGS], ['model', 'ctx', 'loops']);
});

test('jetson-consult talks safely to managed Jetson API: busy guard, dry-run, safe restart + verification, mismatch refusal', async () => {
  let state = {quant: 'bf16', model_id: 'dory2.0-4b-bf16', filename: 'NVIDIA-Nemotron-Labs-Dory2.0-4B-BF16.gguf', ctx: 65536, loops: 4, kv_cache: 'f16', load_ms: 4100};
  let slotBusy = false;
  let corruptVerify = false;
  let configCalls = [];
  let chatBodies = [];

  const srv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    if (req.url === '/api/status') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        ok: true, ready: true, switching: false, pid: 56289,
        active: state,
        available_quants: [
          {quant: 'bf16', model_id: 'dory2.0-4b-bf16', filename: 'NVIDIA-Nemotron-Labs-Dory2.0-4B-BF16.gguf', label: '16-bit BF16', size_gib: 7.68},
          {quant: 'q6_k', model_id: 'dory2.0-4b-q6_k', filename: 'NVIDIA-Nemotron-Labs-Dory2.0-4B-Q6_K-Q8IO.gguf', label: '6-bit Q6_K', size_gib: 3.34},
          {quant: 'q4_k_m', model_id: 'dory2.0-4b-q4_k_m', filename: 'NVIDIA-Nemotron-Labs-Dory2.0-4B-Q4_K_M-Q8IO.gguf', label: '4-bit Q4_K_M', size_gib: 2.79},
          {quant: 'bad', model_id: 'bad', filename: 'NVIDIA-Nemotron-Labs-Dory2.0-4B-Q4_K_M.gguf.partial', label: 'Partial'}
        ],
        context_choices: [8192, 16384, 32768, 65536, 131072, 262144],
        loop_choices: [1, 2, 3, 4]
      }));
    }
    if (req.url === '/slots') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify([{id: 0, n_ctx: state.ctx, is_processing: slotBusy}]));
    }
    if (req.url === '/api/config' && req.method === 'POST') {
      const body = JSON.parse(raw);
      configCalls.push(body);
      if (!corruptVerify) {
        if (body.quant) {
          const info = jetsonMod.normalizeModelChoice(body.quant);
          state = {...state, quant: info.quant, model_id: info.model_id, filename: info.file};
        }
        if (body.ctx) state = {...state, ctx: body.ctx};
        if (body.loops) state = {...state, loops: body.loops};
      }
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ok: true, active: state}));
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      const body = JSON.parse(raw);
      chatBodies.push(body);
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        model: state.model_id,
        choices: [{message: {content: 'Verified reply'}, finish_reason: 'stop'}],
        usage: {prompt_tokens: 4, completion_tokens: 2, total_tokens: 6},
        timings: {predicted_per_second: 14.2},
        jetson: {quant: state.quant, model_id: state.model_id, ctx: state.ctx, loops: state.loops}
      }));
    }
    res.statusCode = 404; res.end();
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + srv.address().port + '/v1/chat/completions';
  const client = jetsonMod.createJetsonConsult({endpoint: url});

  try {
    // 1. status() reads managed config, excludes .partial, computes virtual_layers
    const st = await client.status({includeControl: true});
    assert.equal(st.ok, true);
    assert.equal(st.managed, true);
    assert.equal(st.quant, 'bf16');
    assert.equal(st.ctx, 65536);
    assert.equal(st.loops, 4);
    assert.equal(st.virtual_layers, 124);
    assert.equal(st.busy, false);
    assert.equal(st.control_available, true);
    assert.ok(!st.available_models.some(m => m.file.endsWith('.partial')), '.partial must be excluded');

    // 2. consult() refuses mismatched startup-only settings instead of pretending they are per-request
    await assert.rejects(() => client.consult({prompt: 'hi', ctx: 131072}), e => e.code === 'RESTART_REQUIRED' && e.status === 409);
    await assert.rejects(() => client.consult({prompt: 'hi', loops: 2}), e => e.code === 'RESTART_REQUIRED');
    await assert.rejects(() => client.consult({prompt: 'hi', model: 'q6_k'}), e => e.code === 'RESTART_REQUIRED');
    assert.equal(configCalls.length, 0);

    // 3. consult() with matching settings succeeds without sending switch fields
    const okConsult = await client.consult({prompt: 'hi', model: 'bf16', ctx: 65536, loops: 4});
    assert.equal(okConsult.reply, 'Verified reply');
    assert.equal(okConsult.loops, 4);
    assert.equal(okConsult.virtual_layers, 124);
    assert.equal(chatBodies[0].quant, undefined);
    assert.equal(chatBodies[0].ctx, undefined);
    assert.equal(chatBodies[0].loops, undefined);
    assert.equal(chatBodies[0].switch_ctx, undefined);

    // 4. configure() no-op when already matching -> zero restart
    const noop = await client.configure({model: 'bf16', ctx: 65536, loops: 4, allow_restart: true});
    assert.equal(noop.unchanged, true);
    assert.equal(noop.restarted, false);
    assert.equal(configCalls.length, 0);

    // 5. configure() refuses 409 BUSY when /slots reports is_processing: true
    slotBusy = true;
    await assert.rejects(() => client.configure({model: 'q6_k', ctx: 131072, loops: 2, allow_restart: true}), e => e.code === 'BUSY' && e.status === 409);
    assert.equal(configCalls.length, 0);
    slotBusy = false;

    // 6. configure() dry-run when allow_restart: false -> reports restart_required without calling /api/config
    const plan = await client.configure({model: 'q6_k', ctx: 131072, loops: 2, allow_restart: false});
    assert.equal(plan.restarted, false);
    assert.equal(plan.restart_required, true);
    assert.deepEqual(plan.changes_required, ['model', 'ctx', 'loops']);
    assert.equal(configCalls.length, 0);

    // 7. configure() with allow_restart: true when idle applies and independently verifies
    const applied = await client.configure({model: 'q6_k', ctx: 131072, loops: 2, allow_restart: true});
    assert.equal(applied.restarted, true);
    assert.equal(applied.verified, true);
    assert.equal(applied.quant, 'q6_k');
    assert.equal(applied.ctx, 131072);
    assert.equal(applied.loops, 2);
    assert.equal(applied.virtual_layers, 76);
    assert.deepEqual(configCalls[0], {quant: 'q6_k', ctx: 131072, loops: 2});

    // 8. Post-restart verification mismatch throws VERIFY_FAILED
    corruptVerify = true;
    await assert.rejects(() => client.configure({loops: 1, allow_restart: true}), e => e.code === 'VERIFY_FAILED');
  } finally {
    srv.closeAllConnections();
    await new Promise(r => srv.close(r));
  }

  // 9. Bare single-model llama-server (404 on /api/status) fails closed with 501 NOT_INSTALLED
  const bareSrv = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({data: [{id: '/home/a/SSD/Models/Dory2/NVIDIA-Nemotron-Labs-Dory2.0-4B-BF16.gguf', meta: {n_ctx: 65536}}]}));
    }
    if (req.url === '/slots') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify([{id: 0, n_ctx: 65536, is_processing: false}]));
    }
    res.statusCode = 404; res.end();
  });
  await new Promise(r => bareSrv.listen(0, '127.0.0.1', r));
  try {
    const bareClient = jetsonMod.createJetsonConsult({endpoint: 'http://127.0.0.1:' + bareSrv.address().port + '/v1/chat/completions'});
    const bst = await bareClient.status({includeControl: true});
    assert.equal(bst.managed, false);
    assert.equal(bst.control_available, false);
    await assert.rejects(() => bareClient.configure({ctx: 32768, allow_restart: true}), e => e.code === 'NOT_INSTALLED' && e.status === 501);
  } finally {
    bareSrv.closeAllConnections();
    await new Promise(r => bareSrv.close(r));
  }
});

test('engine.js supports all 5 Jetson quants, 256K ctx, and sends top-level quant/ctx/switch_ctx/loops on stream()', async () => {
  const engineMod = require(APP + '/engine.js');
  for (const [alias, expected] of [['jbf', 'jbf'], ['jq8', 'jq8'], ['jq6', 'jq6'], ['jq5', 'jq5'], ['jq4', 'jq4'], ['dory2-jetson-q5_k_m', 'jq5'], ['dory2-jetson-q4_k_m', 'jq4']]) {
    assert.equal(engineMod.options({model: alias}).model, expected);
  }
  assert.equal(engineMod.options({model: 'jq5', ctx: 262144, loops: 3}).ctx, 262144);

  let gotStreamBody = null;
  const srv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    if (req.url === '/v1/models') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({data: [{id: 'dory2.0-4b-q5_k_m'}]}));
    }
    if (req.url === '/v1/chat/completions') {
      gotStreamBody = JSON.parse(raw);
      res.setHeader('Content-Type', 'text/event-stream');
      return res.end('data: ' + JSON.stringify({choices: [{delta: {content: 'ok'}}]}) + '\n\ndata: ' + JSON.stringify({choices: [{delta: {}, finish_reason: 'stop'}]}) + '\n\ndata: [DONE]\n\n');
    }
    res.statusCode = 404; res.end();
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const prev = process.env.DORY_JETSON_URL;
  process.env.DORY_JETSON_URL = 'http://127.0.0.1:' + srv.address().port + '/v1/chat/completions';
  try {
    const out = [];
    await engineMod.stream({messages: [{role: 'user', content: 'hi'}]}, new AbortController().signal, x => out.push(x), {model: 'jq5', ctx: 32768, loops: 1});
    assert.ok(['q5', 'q5_k_m'].includes(gotStreamBody.quant));
    assert.equal(gotStreamBody.ctx, 32768);
    assert.equal(gotStreamBody.switch_ctx, true);
    assert.equal(gotStreamBody.loops, 1);
    assert.equal(gotStreamBody.jetson_config.ctx, 32768);
    assert.equal(gotStreamBody.jetson_config.loops, 1);
  } finally {
    if (prev === undefined) delete process.env.DORY_JETSON_URL; else process.env.DORY_JETSON_URL = prev;
    srv.closeAllConnections();
    await new Promise(r => srv.close(r));
  }
});

test('server /jetson/configure enforces session auth, busy status codes, and UI jetsonConfig dialog refreshes and applies', async () => {
  let busyFlag = true;
  let active = {quant: 'bf16', model_id: 'dory2.0-4b-bf16', filename: 'NVIDIA-Nemotron-Labs-Dory2.0-4B-BF16.gguf', ctx: 65536, loops: 4};
  const mockJetson = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    if (req.url === '/api/status') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        ok: true, ready: true, switching: false, pid: 1234, active,
        available_quants: [
          {quant: 'bf16', model_id: 'dory2.0-4b-bf16', filename: 'NVIDIA-Nemotron-Labs-Dory2.0-4B-BF16.gguf', label: '16-bit BF16', size_gib: 7.68},
          {quant: 'q4_k_m', model_id: 'dory2.0-4b-q4_k_m', filename: 'NVIDIA-Nemotron-Labs-Dory2.0-4B-Q4_K_M-Q8IO.gguf', label: '4-bit Q4_K_M', size_gib: 2.79}
        ],
        context_choices: [8192, 32768, 65536, 131072, 262144],
        loop_choices: [1, 2, 3, 4]
      }));
    }
    if (req.url === '/slots') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify([{id: 0, n_ctx: active.ctx, is_processing: busyFlag}]));
    }
    if (req.url === '/api/config') {
      const b = JSON.parse(raw);
      if (b.quant) active = {...active, quant: b.quant, model_id: 'dory2.0-4b-' + b.quant};
      if (b.ctx) active = {...active, ctx: b.ctx};
      if (b.loops) active = {...active, loops: b.loops};
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ok: true, active}));
    }
    res.statusCode = 404; res.end();
  });
  await new Promise(r => mockJetson.listen(0, '127.0.0.1', r));

  const appDir = fs.mkdtempSync(path.join(TMP, 'jetson-cfg-srv-'));
  const jetsonClient = jetsonMod.createJetsonConsult({endpoint: 'http://127.0.0.1:' + mockJetson.address().port + '/v1/chat/completions'});
  const fakeEng = {
    hold: () => () => {}, count: async () => 20, sizes: async () => [],
    warm: async () => 'ready', release: async () => {}, shutdown: () => {},
    current: () => null, stream: async (r, s, on) => { on({delta: {content: 'ok'}}); on({delta: {}, finish_reason: 'stop'}); }
  };
  const app = createApp({
    engine: fakeEng,
    settings: {read: () => ({}), action: async () => ({configured: false})},
    profiles: {list: async () => [], select: async () => ({})},
    workspace: path.join(appDir, 'ws'),
    autonomyDir: path.join(appDir, 'autonomy'),
    vision: {find: () => null, save: () => ({}), forget: () => 0},
    jetson: jetsonClient
  });
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + app.address().port;

  try {
    const html = await (await fetch(url + '/')).text();
    const key = /name="session" content="([0-9a-f]+)"/.exec(html)[1];
    const authHeaders = {Origin: url, 'X-Dory': key, 'Content-Type': 'application/json'};

    // Unauthenticated POST /jetson/configure rejected with 403
    const unauth = await fetch(url + '/jetson/configure', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ctx: 32768, allow_restart: true})});
    assert.equal(unauth.status, 403);

    // Busy Jetson returns 409 BUSY
    const busyRes = await fetch(url + '/jetson/configure', {method: 'POST', headers: authHeaders, body: JSON.stringify({model: 'q4_k_m', ctx: 131072, loops: 1, allow_restart: true})});
    assert.equal(busyRes.status, 409);
    assert.equal((await busyRes.json()).code, 'BUSY');

    // Idle Jetson applies & verifies with 200
    busyFlag = false;
    const okRes = await fetch(url + '/jetson/configure', {method: 'POST', headers: authHeaders, body: JSON.stringify({model: 'q4_k_m', ctx: 131072, loops: 1, allow_restart: true})});
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.restarted, true);
    assert.equal(okBody.verified, true);
    assert.equal(okBody.quant, 'q4_k_m');
    assert.equal(okBody.ctx, 131072);
    assert.equal(okBody.loops, 1);
    assert.equal(okBody.virtual_layers, 52);

    // UI jetsonConfig dialog opens, refreshes status, disables apply when busy, and applies when idle
    const win = openWindow('JetsonDialogUI', storage(), () => [{text: 'ok'}, {done: true, tokens: 1}]);
    await wait(20);
    const origFetch = win.ctx.fetch;
    let cfgReq = null;
    let uiBusy = true;
    win.ctx.fetch = async (u, o = {}) => {
      const s = String(u);
      if (s.endsWith('/jetson/status')) {
        return Response.json({
          ok: true, reachable: true, managed: true, control_available: true,
          endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
          quant: 'bf16', model: 'dory2.0-4b-bf16', ctx: 65536, loops: 4, virtual_layers: 124, busy: uiBusy,
          available_models: [
            {quant: 'bf16', label: '16-bit BF16', size_gib: 7.68},
            {quant: 'q4_k_m', label: '4-bit Q4_K_M', size_gib: 2.79}
          ]
        });
      }
      if (s.endsWith('/jetson/configure')) {
        cfgReq = JSON.parse(o.body);
        return Response.json({ok: true, restarted: true, verified: true, quant: cfgReq.model, ctx: cfgReq.ctx, loops: cfgReq.loops, virtual_layers: 52, load_ms: 2100});
      }
      return origFetch(u, o);
    };
    await win.ids('jetsonSettings').onclick();
    assert.equal(win.ids('jetsonConfig').open, true);
    assert.equal(win.ids('jetsonApply').disabled, true, 'Apply must be disabled when Jetson is busy');
    uiBusy = false;
    await win.ids('jetsonRefresh').onclick();
    assert.equal(win.ids('jetsonApply').disabled, false);
    win.ids('jetsonModel').value = 'q4_k_m';
    win.ids('jetsonCtx').value = '131072';
    win.ids('jetsonLoops').value = '1';
    await win.ids('jetsonApply').onclick();
    assert.deepEqual(cfgReq, {model: 'q4_k_m', ctx: 131072, loops: 1, allow_restart: true});
  } finally {
    app.closeAllConnections();
    await new Promise(r => app.close(r));
    mockJetson.closeAllConnections();
    await new Promise(r => mockJetson.close(r));
  }
});

done().then(() => process.exit(process.exitCode));
