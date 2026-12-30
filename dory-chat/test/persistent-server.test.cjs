'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createApp} = require('../server.cjs');
const wait=ms=>new Promise(r=>setTimeout(r,ms));

test('an imported custom app without an explicit directory cannot load the desktop live queue',async t=>{
  const engine={current:()=>null,shutdown:async()=>{},release:async()=>{},sizes:async()=>[],warm:async()=>''};
  const server=createApp({engine,settings:{read:()=>({})},profiles:{list:async()=>[]},vision:{},runAgent:async()=>{throw Error('An isolated app must start stopped.');}});
  assert.notEqual(server.autonomy.dir,require('../persistent-autonomy.cjs').defaultDir());
  assert.equal(server.autonomy.state.enabled,false);assert.equal(server.autonomy.state.tasks.length,0);
  await new Promise((r,j)=>{server.once('error',j);server.listen(0,'127.0.0.1',r);});
  await server.autonomy.close();await new Promise(r=>server.close(r));
});

async function app(t,runAgent=async(q,o)=>o.write({text:'Test reply',done:true})) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dory-persistent-http-'));
  const engine={current:()=>null,shutdown:async()=>{},release:async()=>{},sizes:async()=>[],warm:async()=>''};
  const settings={read:()=>({}),action:async()=>({configured:false})};
  const server=createApp({engine,settings,profiles:{list:async()=>[]},vision:{},autonomyDir:dir,workspace:path.join(dir,'workspace'),runAgent});
  await new Promise((r,j)=>{server.once('error',j);server.listen(0,'127.0.0.1',r);});
  const home='http://127.0.0.1:'+server.address().port,page=await(await fetch(home+'/')).text(),key=/name="session" content="([0-9a-f]+)"/.exec(page)[1];
  const post=async(url,body,headers={})=>fetch(home+url,{method:'POST',headers:{Origin:home,'X-Dory':key,'Content-Type':'application/json',...headers},body:JSON.stringify(body||{})});
  t.after(async()=>{await server.autonomy.close();server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true});});
  return{server,home,post,dir,engine,settings};
}

test('autonomy control, scheduling, triggers and event ingress retain the existing session checks',async t=>{
  const a=await app(t);
  for(const route of ['/autonomy','/autonomy/schedule','/autonomy/trigger','/autonomy/event']) {
    assert.equal((await fetch(a.home+route,{method:'POST',headers:{Origin:a.home,'Content-Type':'application/json'},body:'{}'})).status,403);
    assert.equal((await a.post(route,{action:'status'},{Origin:'https://unrelated.invalid'})).status,403);
  }
  assert.equal((await a.post('/autonomy',{action:'status'})).status,200);
  assert.equal((await fetch(a.home+'/persistent-autonomy.js')).status,200);
  assert.equal((await fetch(a.home+'/persistent-autonomy.css')).status,200);
});

test('HTTP start creates one worker and its real runner can save its next wake',async t=>{
  let seenCapability=false;
  const a=await app(t,async(q,o)=>{seenCapability=!!o.capability;await o.capability.execute('dory_schedule',{action:'reschedule',delay_seconds:89,reason:'The local check completed; return for the next useful health check.'});o.write({text:'Verified the isolated fixture.',done:true});});
  await a.post('/autonomy',{action:'start'});await a.post('/autonomy',{action:'wake'});await a.server.autonomy.tick();
  const status=await(await a.post('/autonomy',{action:'status'})).json();
  assert.equal(seenCapability,true);assert.equal(status.cycles,1);assert.equal(status.tasks.length,1);assert.equal(status.tasks[0].decision.basis,'self-schedule');
  assert.equal(status.service.browserRequired,false);assert.equal(status.service.activated,true);
});

test('foreground chat cancels background work, waits for its unwind, and then uses the one runner',async t=>{
  const events=[];
  const a=await app(t,async(q,o)=>{
    if(q.messages.at(-1).content==='foreground') {events.push('foreground');o.write({text:'Foreground reply',done:true});return;}
    events.push('background');await new Promise((r,j)=>o.signal.addEventListener('abort',()=>setTimeout(()=>{events.push('unwound');j(o.signal.reason);},30),{once:true}));
  });
  await a.post('/autonomy',{action:'start'});await a.post('/autonomy',{action:'wake'});const active=a.server.autonomy.tick();
  const r=await a.post('/chat',{messages:[{role:'user',content:'foreground'}],tools:false});assert.equal(r.status,200);assert.match(await r.text(),/Foreground reply/);await active;
  assert.deepEqual(events,['background','unwound','foreground']);assert.equal(a.server.autonomy.status().enabled,true);
});

test('a losing HTTP bind does not alter a live background cycle or its recovery state',async t=>{
  let release;const a=await app(t,async()=>new Promise(r=>{release=r;}));
  await a.post('/autonomy',{action:'start'});await a.post('/autonomy',{action:'wake'});const active=a.server.autonomy.tick();
  const before=fs.readFileSync(a.server.autonomy.file,'utf8');
  const other=createApp({engine:a.engine,settings:a.settings,profiles:{list:async()=>[]},vision:{},autonomyDir:a.dir,runAgent:async()=>{throw Error('Must not run');}});
  const code=await new Promise(resolve=>{other.once('error',error=>resolve(error.code));other.listen(a.server.address().port,'127.0.0.1');});
  assert.equal(code,'EADDRINUSE');assert.equal(other.autonomy.activated,false);assert.equal(fs.readFileSync(a.server.autonomy.file,'utf8'),before);
  await other.autonomy.close();other.close();release();await active;
});

test('authenticated exit event filtering is visible through the API and remains idempotent',async t=>{
  const a=await app(t);
  await a.post('/autonomy/trigger',{action:'add',title:'Inspect external build completion',source:'external-build',type:'program.exit',exit_codes:[0]});
  const event={id:'external-build-receipt-1',source:'external-build',type:'program.exit',exitCode:0};
  const first=await(await a.post('/autonomy/event',event)).json(),second=await(await a.post('/autonomy/event',event)).json();
  assert.equal(first.matched,1);assert.equal(second.duplicate,true);
  const status=await(await a.post('/autonomy',{action:'status'})).json();assert.equal(status.triggers.length,1);assert.equal(status.recentEvents.length,1);assert.equal(status.tasks.length,1);
});
