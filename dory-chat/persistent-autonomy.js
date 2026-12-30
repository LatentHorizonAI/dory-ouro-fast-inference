(() => {
  'use strict';
  const key = document.querySelector('[name=session]')?.content;
  const host = document.getElementById('side');
  if (!key || !host || document.getElementById('persistentDory')) return;
  const JETSON_MODELS = new Set(['jbf', 'jq8', 'jq6', 'jq5', 'jq4', 'jq3', 'jdpk', 'jdpk3']);
  const panel = document.createElement('details'); panel.id = 'persistentDory';
  try { panel.open = localStorage.getItem('dory.persistentPanel.open') === '1'; } catch { panel.open = false; }
  panel.addEventListener('toggle', () => { try { localStorage.setItem('dory.persistentPanel.open', panel.open ? '1' : '0'); } catch {} });
  panel.innerHTML =
    '<summary><span class="agentHead"><span>24/7 Agent</span><span class="agentPill">…</span></span></summary>' +
    '<p class="agentStatus" aria-live="polite">Connecting…</p>' +
    '<p class="agentLive" hidden></p>' +
    '<p class="agentHint">Runs 24/7 even with this window closed. Pick Jetson DoryPack-W4 (64K ctx) to offload background work off your laptop GPU.</p>' +
    '<div class="agentButtons"><button data-action="start">Start</button><button data-action="pause">Pause</button><button data-action="resume">Resume</button><button data-action="stop">Stop</button><button data-action="wake">Wake now</button></div>' +
    '<p class="agentNext"></p>' +
    '<details><summary>Objective &amp; Engine Settings</summary>' +
      '<label>Standing objective<textarea class="agentObjective" rows="4"></textarea></label>' +
      '<label>Background model<select class="agentModel">' +
        '<option value="jdpk">Jetson 64GB · DoryPack-W4 (Fastest Accurate · Offloaded)</option>' +
        '<option value="jdpk3">Jetson 64GB · DoryPack-W3 (3-bit Ultra-Fast · Offloaded)</option>' +
        '<option value="jq3">Jetson 64GB · Q3_K_M (3-bit · Offloaded)</option>' +
        '<option value="jq4">Jetson 64GB · Q4_K_M (Offloaded)</option>' +
        '<option value="jq6">Jetson 64GB · Q6_K (Offloaded)</option>' +
        '<option value="jq8">Jetson 64GB · Q8_0 (Offloaded)</option>' +
        '<option value="jbf">Jetson 64GB · BF16 (Offloaded)</option>' +
        '<option value="q6">Local Laptop · Q6_K</option>' +
        '<option value="q4">Local Laptop · Q4_K_M</option>' +
        '<option value="q8">Local Laptop · Q8_0</option>' +
        '<option value="q9">Local Laptop · Q9_K_M (9-bit)</option>' +
        '<option value="ouro14">Local Laptop · Ouro 1.4B (4-bit W4G64)</option>' +
        '<option value="ouro14q5">Local Laptop · Ouro 1.4B (5-bit W5G64)</option>' +
        '<option value="ouro14fp16">Local Laptop · Ouro 1.4B (Unquantized FP16 from BF16)</option>' +
        '<option value="ouro26">Local Laptop · Ouro 2.6B (4-bit W4G64)</option>' +
        '<option value="ouro26q5">Local Laptop · Ouro 2.6B (5-bit W5G64)</option>' +
        '<option value="ouro26fp16">Local Laptop · Ouro 2.6B (Unquantized FP16 · GPU+CPU)</option>' +
      '</select></label>' +
      '<div class="agentGrid">' +
        '<label>Context<select class="agentCtx"><option value="4096">4K</option><option value="8192">8K</option><option value="16384">16K</option><option value="32768">32K</option><option value="65536">64K</option><option value="131072">128K</option></select></label>' +
        '<label>Loops<select class="agentLoops"><option value="1">K=1</option><option value="2">K=2</option><option value="3">K=3</option><option value="4">K=4</option><option value="5">K=5 (Ouro)</option><option value="6">K=6 (Ouro)</option><option value="7">K=7 (Ouro)</option><option value="8">K=8 (Ouro)</option></select></label>' +
        '<label>Interval (s)<input class="agentInterval" type="number" min="30" step="1" value="300"></label>' +
        '<label>Steps/cycle (0=∞)<input class="agentSteps" type="number" min="0" max="200" step="1" value="32"></label>' +
      '</div>' +
      '<div class="agentChecks">' +
        '<label><input class="agentMcp" type="checkbox" checked> SG MCP + Web Search</label>' +
        '<label><input class="agentComputer" type="checkbox"> Computer (Screen/Mouse)</label>' +
        '<label><input class="agentThink" type="checkbox"> Reasoning (&lt;think&gt;)</label>' +
      '</div>' +
      '<button class="agentSave">Save settings</button>' +
    '</details>' +
    '<details><summary>Workspace Memory (PLAN / MEMORY / JOURNAL)</summary>' +
      '<label>File<select class="agentMemFile"><option value="PLAN.md">PLAN.md</option><option value="MEMORY.md">MEMORY.md</option><option value="JOURNAL.md">JOURNAL.md</option></select></label>' +
      '<textarea class="agentMemText" rows="5" placeholder="Durable notes across 24/7 cycles…"></textarea>' +
      '<div class="agentButtons"><button type="button" class="agentMemSave">Save memory file</button><button type="button" class="agentMemReload">Reload</button></div>' +
    '</details>' +
    '<details><summary>Schedules and recent work</summary><div class="agentTasks"></div></details>' +
    '<details><summary>Event triggers</summary><p>Program exits, file changes and authenticated events can wake Dory without waiting for a timer.</p><div class="agentTriggers"></div><form class="agentTriggerForm"><label>Name<input name="title" required maxlength="160" placeholder="Continue after model download"></label><label>Event source<input name="source" required pattern="[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}" placeholder="dory-model-download"></label><label>Trigger<select name="type"><option value="program.exit">Program exit code</option><option value="file.changed">File changed</option><option value="external.event">External event</option></select></label><label>Exit codes, comma separated<input name="codes" placeholder="0 (leave blank for any)"></label><label>File path, for file changes<input name="file" placeholder="C:\\path\\to\\status.json"></label><label>What Dory should do<textarea name="prompt" rows="2" placeholder="Check the result and continue the current task."></textarea></label><button>Add trigger</button></form><p class="agentEventCount"></p></details>' +
    '<p class="agentError" role="status"></p>';
  host.appendChild(panel);
  const one = s => panel.querySelector(s), buttons = [...panel.querySelectorAll('[data-action]')];
  let latest = null, pending = false, connected = false, memLoaded = false;
  const time = v => v ? new Date(v).toLocaleString('en-GB', {timeZone: 'Europe/London', hour12: false}) : 'none';
  async function call(endpoint, body) {
    const r = await fetch(endpoint, {method: 'POST', headers: {'Content-Type': 'application/json', 'X-Dory': key}, body: JSON.stringify(body)});
    const data = await r.json(); if (!r.ok || data.error && !data.status) throw Error(data.error || 'Dory returned ' + r.status); return data;
  }
  function row(title, description) { const p = document.createElement('p'), b = document.createElement('strong'); b.textContent = title; p.append(b, document.createElement('br'), document.createTextNode(description)); return p; }
  function collectSettings() {
    const model = one('.agentModel').value || 'q6';
    const ctx = Number(one('.agentCtx').value || (JETSON_MODELS.has(model) ? 65536 : 8192));
    const loops = Number(one('.agentLoops').value || 2);
    const toolSteps = Number(one('.agentSteps').value);
    return {
      model, ctx, loops,
      toolSteps: Number.isSafeInteger(toolSteps) && toolSteps >= 0 ? toolSteps : 32,
      mcp: one('.agentMcp').checked,
      computer: one('.agentComputer').checked,
      think: one('.agentThink').checked,
      autonomous: true
    };
  }
  function render(s) {
    latest = s; connected = true;
    const cfg = s.settings || {};
    const ctxK = Math.round((cfg.ctx || s.service?.agentContext || 8192) / 1024) + 'K';
    const shortState = s.status === 'running' ? 'Working' : s.status === 'waiting' ? 'Active' : s.status === 'paused' ? 'Paused' : s.status === 'error' ? 'Error' : 'Stopped';
    const pill = one('.agentPill');
    if (pill) {
      pill.textContent = shortState + ' · ' + s.cycles;
      pill.dataset.state = s.status || 'stopped';
    }
    one('.agentStatus').textContent = (s.status === 'running' ? 'Working: ' + (s.current?.title || 'Dory task') : s.status === 'waiting' ? 'Active 24/7 · waiting' : s.status === 'paused' ? 'Paused' : s.status === 'error' ? 'Needs attention' : 'Stopped') + ' · ' + s.cycles + ' cycles · ' + (s.model || 'q6') + ' ' + ctxK;
    const liveEl = one('.agentLive');
    if (s.status === 'running' && s.current) {
      const toolsTxt = (s.current.tools || []).slice(-4).map(t => t.name + (t.status === 'error' ? '!' : '✓')).join(' → ');
      liveEl.hidden = false;
      liveEl.textContent = 'Live (' + (s.current.elapsedSeconds || 0) + 's): ' + (s.current.progress || 'running') + (toolsTxt ? ' · ' + toolsTxt : '');
    } else {
      liveEl.hidden = true;
    }
    const due = s.tasks.filter(t => t.enabled && t.nextAt).sort((a,b) => Date.parse(a.nextAt)-Date.parse(b.nextAt))[0];
    one('.agentNext').textContent = s.enabled && !s.paused && due ? 'Next wake: ' + time(due.nextAt) : 'Schedules are saved.';
    if (document.activeElement !== one('.agentObjective')) one('.agentObjective').value = s.objective;
    if (document.activeElement !== one('.agentInterval')) one('.agentInterval').value = s.intervalSeconds;
    if (document.activeElement !== one('.agentModel') && cfg.model && [...one('.agentModel').options].some(o => o.value === cfg.model)) one('.agentModel').value = cfg.model;
    if (document.activeElement !== one('.agentCtx') && cfg.ctx) one('.agentCtx').value = String(cfg.ctx);
    if (document.activeElement !== one('.agentLoops') && cfg.loops) one('.agentLoops').value = String(cfg.loops);
    if (document.activeElement !== one('.agentSteps') && cfg.toolSteps !== undefined) one('.agentSteps').value = String(cfg.toolSteps);
    if (document.activeElement !== one('.agentMcp')) one('.agentMcp').checked = cfg.mcp !== false;
    if (document.activeElement !== one('.agentComputer')) one('.agentComputer').checked = cfg.computer === true;
    if (document.activeElement !== one('.agentThink')) one('.agentThink').checked = cfg.think === true;
    if (!memLoaded && s.workspace) { memLoaded = true; showMemFile(); }
    for (const button of buttons) { const action = button.dataset.action; button.hidden = action === 'start' ? s.enabled : action === 'resume' ? !s.enabled || !s.paused : ['pause', 'wake'].includes(action) ? !s.enabled || s.paused : !s.enabled; button.disabled = pending; }
    one('.agentTasks').replaceChildren(...s.tasks.map(t => row(t.title, 'Next: ' + time(t.nextAt) + (t.continuous ? ' · continuous' : '') + (t.lastOutcome ? '\nLast: ' + t.lastOutcome.state + ' (' + Math.round(t.lastOutcome.elapsedSeconds || 0) + 's) · ' + (t.lastOutcome.summary || t.lastOutcome.error || '').slice(-500) : '') + (t.decision ? '\nWake reason: ' + t.decision.reason : ''))));
    one('.agentTriggers').replaceChildren(...s.triggers.map(t => { const p = row(t.title, t.source + ' · ' + t.type + (t.exit_codes ? ' · codes ' + t.exit_codes.join(', ') : '')); const remove = document.createElement('button'); remove.textContent = 'Remove'; remove.addEventListener('click', () => change('/autonomy/trigger', {action:'remove',id:t.id})); p.append(document.createElement('br'), remove); return p; }));
    one('.agentEventCount').textContent = s.recentEvents.length ? 'Latest event: ' + s.recentEvents.at(-1).source + ' · matched ' + s.recentEvents.at(-1).matched + ' trigger(s)' : 'No events received yet.';
    one('.agentError').textContent = s.error || '';
  }
  async function showMemFile() {
    try {
      const f = one('.agentMemFile').value;
      const r = await call('/autonomy/workspace', {action: 'read', file: f});
      if (document.activeElement !== one('.agentMemText')) one('.agentMemText').value = r.content || '';
    } catch {}
  }
  async function refresh() { if (pending || document.hidden) return; try { render(await call('/autonomy', {action:'status'})); } catch (error) { one('.agentStatus').textContent = connected ? 'Reconnecting to Dory…' : 'Persistent agent unavailable'; one('.agentError').textContent = error.message; } }
  async function change(endpoint, body) {
    if (pending) return; pending = true; buttons.forEach(b => b.disabled = true);
    try { await call(endpoint, body); render(await call('/autonomy', {action:'status'})); }
    catch (error) { one('.agentError').textContent = error.message; }
    finally { pending = false; buttons.forEach(b => b.disabled = false); }
  }
  one('.agentModel').addEventListener('change', () => {
    const m = one('.agentModel').value;
    one('.agentCtx').value = JETSON_MODELS.has(m) ? '65536' : (m === 'ouro14fp16' || m === 'ouro26' || m === 'ouro26q5' || m === 'ouro26fp16') ? '4096' : '8192';
  });
  buttons.forEach(button => button.addEventListener('click', () => change('/autonomy', {action:button.dataset.action, ...(button.dataset.action === 'start' ? {objective:one('.agentObjective').value, intervalSeconds:Number(one('.agentInterval').value), settings:collectSettings()} : {})})));
  one('.agentSave').addEventListener('click', () => change('/autonomy', {action:'update', objective:one('.agentObjective').value, intervalSeconds:Number(one('.agentInterval').value), settings:collectSettings()}));
  one('.agentMemFile').addEventListener('change', showMemFile);
  one('.agentMemReload').addEventListener('click', showMemFile);
  one('.agentMemSave').addEventListener('click', async () => {
    try {
      await call('/autonomy/workspace', {action: 'write', file: one('.agentMemFile').value, content: one('.agentMemText').value});
      one('.agentError').textContent = 'Saved ' + one('.agentMemFile').value + '.';
    } catch (e) { one('.agentError').textContent = e.message; }
  });
  one('.agentTriggerForm').addEventListener('submit', event => { event.preventDefault(); const f = new FormData(event.currentTarget), codes = String(f.get('codes')).split(',').map(x=>x.trim()).filter(Boolean); if (codes.some(x=>! /^-?\d+$/.test(x) || !Number.isSafeInteger(Number(x)))) { one('.agentError').textContent='Use whole-number exit codes, separated by commas.'; return; } change('/autonomy/trigger', {action:'add', title:f.get('title'), source:f.get('source'), type:f.get('type'), ...(codes.length ? {exit_codes:codes.map(Number)} : {}), ...(f.get('file') ? {file:f.get('file')} : {}), ...(f.get('prompt') ? {prompt:f.get('prompt')} : {})}); });
  refresh(); setInterval(() => { if (!document.hidden) refresh(); }, 3000); document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
})();
