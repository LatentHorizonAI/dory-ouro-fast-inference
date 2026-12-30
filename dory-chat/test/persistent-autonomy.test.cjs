'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {PersistentAutonomy, writeEvent} = require('../persistent-autonomy.cjs');
const {runProgram} = require('../event-runner.cjs');

function fixture(t, run = async () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dory-persistent-test-'));
  let now = Date.now();
  const worker = new PersistentAutonomy({dir, run, clock: () => now}); worker.activate();
  t.after(async () => { await worker.close(); fs.rmSync(dir, {recursive:true, force:true}); });
  return {dir, worker, clock:()=>now, advance:(ms)=>{now+=ms;}, start:()=>worker.control({action:'start'})};
}

test('one continuous worker uses a model-chosen wake and survives reload', async t => {
  const f = fixture(t, async (q, options) => {
    assert.equal(q.model, 'q6'); assert.equal(q.ctx, 8192);
    const receipt = await options.capability.execute('dory_schedule', {action:'reschedule', delay_seconds:97, reason:'The download status reports another minute of work before verification.'});
    options.write({text:'Verified local task; next wake saved.'}); assert.equal(receipt.saved, true);
  });
  f.start(); f.worker.control({action:'wake'}); await f.worker.tick();
  assert.equal(f.worker.state.tasks.length, 1); assert.equal(f.worker.state.tasks[0].nextAt, f.clock()+97000);
  assert.equal(f.worker.state.cycles, 1); assert.equal(f.worker.state.tasks[0].lastOutcome.state, 'done');
  await f.worker.close();
  const restored = new PersistentAutonomy({dir:f.dir,run:async()=>{},clock:f.clock});
  restored.activate(); assert.equal(restored.enabled(), true); assert.equal(restored.state.tasks[0].nextAt, f.clock()+97000);
  assert.equal(restored.state.tasks[0].decision.basis, 'self-schedule'); await restored.close();
});

test('completing a continuous cycle keeps the service and next wake', async t => {
  const f=fixture(t,async(q,o)=>{await o.capability.execute('dory_schedule',{action:'complete',reason:'The Dory connection status was checked and is healthy.'});});
  f.start();f.worker.control({action:'wake'});await f.worker.tick();
  assert.equal(f.worker.enabled(),true);assert.equal(f.worker.state.tasks[0].enabled,true);assert.ok(f.worker.state.tasks[0].nextAt>f.clock());
});

test('repeated start reuses one standing schedule', t => {
  const f=fixture(t);for(let i=0;i<6;i++)f.start();assert.equal(f.worker.state.tasks.length,1);
});

test('a running cycle never overlaps, and foreground busy state prevents dispatch', async t => {
  let release, runs=0;
  const f=fixture(t,async()=>{runs++;await new Promise(r=>{release=r;});});
  f.start();f.worker.control({action:'wake'});f.worker.busy=()=>true;await f.worker.tick();assert.equal(runs,0);
  f.worker.busy=()=>false;const first=f.worker.tick();await f.worker.tick();await f.worker.tick();assert.equal(runs,1);release();await first;
});

test('pause and stop abort owned work and persist without erasing schedules', async t => {
  let reached=false;
  const f=fixture(t,async(q,o)=>{reached=true;await new Promise((r,j)=>o.signal.addEventListener('abort',()=>j(o.signal.reason),{once:true}));});
  f.start();f.worker.control({action:'wake'});const active=f.worker.tick();assert.equal(reached,true);
  f.worker.control({action:'pause'});await active;assert.equal(f.worker.status().status,'paused');assert.equal(f.worker.state.tasks[0].lastOutcome.state,'interrupted');
  f.worker.control({action:'stop'});assert.equal(f.worker.keepAlive(),false);assert.equal(f.worker.state.tasks.length,1);
  assert.equal(JSON.parse(fs.readFileSync(f.worker.file)).enabled,false);
});

test('real subprocess codes 0, 7 and 1 are recorded; chosen-code filtering only wakes on 7', async t => {
  const f=fixture(t);f.worker.trigger({action:'add',title:'Review the completed build',source:'build',type:'program.exit',exit_codes:[7]});
  for(const code of [0,7,1]) {
    const r=await runProgram({command:process.execPath,args:['-e','process.exit('+code+')'],source:'build',dir:f.dir,eventId:'build-'+code});
    assert.equal(r.exitCode,code);assert.equal(r.recorded,true);
  }
  await f.worker.tick();
  assert.deepEqual(f.worker.state.recentEvents.map(e=>[e.exitCode,e.matched]).sort((a,b)=>a[0]-b[0]),[[0,0],[1,0],[7,1]]);
  assert.equal(f.worker.state.tasks.length,1);assert.equal(f.worker.state.tasks[0].runs,0);
  const next=f.worker.state.tasks[0].nextAt;
  assert.equal(f.worker.ingest({id:'build-7',source:'build',type:'program.exit',exitCode:7}).duplicate,true);
  assert.equal(f.worker.state.tasks[0].nextAt,next);
});

test('an event written with Dory stopped is recovered across process reconstruction',async t=>{
  const f=fixture(t);f.worker.trigger({action:'add',title:'Continue after download',source:'download',type:'program.exit',exit_codes:[0]});
  await f.worker.close();writeEvent(f.dir,{id:'download-one',source:'download',type:'program.exit',exitCode:0});
  let runs=0;const next=new PersistentAutonomy({dir:f.dir,run:async()=>{runs++;},clock:f.clock});
  next.activate(); await next.tick();assert.equal(next.state.tasks.length,1);assert.equal(runs,0);
  next.control({action:'start'});f.advance(31000);await next.tick();assert.equal(runs,1);await next.close();
});

test('event IDs remain idempotent after a restart',async t=>{
  const f=fixture(t);f.worker.trigger({action:'add',title:'React to status change',source:'status',type:'external.event'});
  const e={id:'status-event-001',source:'status',type:'external.event',message:'Ready'};
  assert.equal(f.worker.ingest(e).matched,1);await f.worker.close();
  const next=new PersistentAutonomy({dir:f.dir,run:async()=>{}});next.activate();assert.equal(next.ingest(e).duplicate,true);assert.equal(next.state.recentEvents.length,1);await next.close();
});

test('file metadata changes wake one saved task and unchanged files do not repeat',async t=>{
  const f=fixture(t),file=path.join(f.dir,'..',path.basename(f.dir)+'.status');t.after(()=>fs.rmSync(file,{force:true}));fs.writeFileSync(file,'one');
  f.worker.trigger({action:'add',title:'Inspect download change',source:'download-file',type:'file.changed',file});
  await f.worker.tick();assert.equal(f.worker.state.recentEvents.length,0);
  fs.writeFileSync(file,'completed download');await f.worker.tick();assert.equal(f.worker.state.recentEvents.length,0);f.advance(30000);await f.worker.tick();assert.equal(f.worker.state.recentEvents.length,1);
  await f.worker.tick();assert.equal(f.worker.state.recentEvents.length,1);
});

test('process crash recovery marks an in-flight cycle interrupted before any new dispatch',t=>{
  const f=fixture(t);const modulePath=path.resolve(__dirname,'../persistent-autonomy.cjs');
  const code="const {PersistentAutonomy}=require("+JSON.stringify(modulePath)+");const w=new PersistentAutonomy({dir:"+JSON.stringify(f.dir)+",run:async()=>process.exit(42)});w.activate();w.control({action:'start'});w.control({action:'wake'});w.tick();";
  const child=spawnSync(process.execPath,['-e',code],{encoding:'utf8'});assert.equal(child.status,42,child.stderr);
  assert.ok(JSON.parse(fs.readFileSync(f.worker.file)).inFlight);
  const restarted=new PersistentAutonomy({dir:f.dir,run:async()=>{},clock:f.clock});
  restarted.activate(); assert.equal(restarted.state.inFlight,null);assert.equal(restarted.state.tasks[0].lastOutcome.state,'interrupted');assert.ok(restarted.state.tasks[0].nextAt>f.clock());
  assert.match(restarted.state.tasks[0].lastOutcome.summary,/Verify current state/);restarted.close();
});

test('an event arriving during its active task retains a later follow-up',async t=>{
  let release;const f=fixture(t,async()=>new Promise(r=>{release=r;}));
  f.worker.trigger({action:'add',title:'Inspect build completion',source:'build',type:'program.exit'});
  f.worker.ingest({id:'first-build',source:'build',type:'program.exit',exitCode:0});f.start();f.advance(31000);
  const running=f.worker.tick();f.worker.ingest({id:'second-build',source:'build',type:'program.exit',exitCode:0});release();await running;
  const task=f.worker.state.tasks.find(t=>t.key.startsWith('event-'));assert.equal(task.enabled,true);assert.ok(task.nextAt>=f.clock()+30000);assert.equal(task.runs,1);
});

test('failed cycles back off and remain enabled rather than silently stopping',async t=>{
  const f=fixture(t,async()=>{throw Error('Local model is still downloading');});f.start();f.worker.control({action:'wake'});await f.worker.tick();
  assert.equal(f.worker.enabled(),true);assert.equal(f.worker.state.tasks[0].lastOutcome.state,'error');assert.equal(f.worker.state.tasks[0].nextAt,f.clock()+300000);
  f.advance(300000);await f.worker.tick();assert.equal(f.worker.state.tasks[0].nextAt,f.clock()+600000);
});

test('corrupt state does not dispatch or overwrite the original file',t=>{
  const f=fixture(t);fs.writeFileSync(f.worker.file,'{broken');const broken=new PersistentAutonomy({dir:f.dir,run:async()=>{throw Error('Must not run');}});
  assert.equal(broken.status().status,'error');assert.throws(()=>broken.control({action:'start'}),/needs repair/);assert.equal(fs.readFileSync(f.worker.file,'utf8'),'{broken');broken.close();
});

test('a cycle creates reusable named follow-ups without replacing another owner task',async t=>{
  const f=fixture(t);f.start();const standing=f.worker.state.tasks[0];
  const child={action:'create',key:'download-follow-up',title:'Check download status',prompt:'Inspect the known download result.',delay_seconds:97};
  const first=f.worker.schedule(child,{taskId:standing.id});const second=f.worker.schedule(child,{taskId:standing.id});assert.equal(first.id,second.id);assert.equal(f.worker.state.tasks.length,2);
  const one=f.worker.schedule({action:'create',key:'later-check',title:'Check a useful result',prompt:'Inspect the task result.',delay_seconds:61});
  assert.throws(()=>f.worker.schedule({action:'reschedule',id:one.id,delay_seconds:31,reason:'A result is expected shortly.'},{taskId:standing.id}),/only its own/);
  assert.throws(()=>f.worker.schedule({...child,key:'later-check'},{taskId:standing.id}),/only its own/);
  f.worker.control({action:'pause'});assert.throws(()=>f.worker.schedule({action:'create',key:'nope',title:'An unwanted task',prompt:'Should not run.',delay_seconds:31}),/paused or stopped/);
});

test('an actively written file coalesces before creating a durable event receipt',async t=>{
  const f=fixture(t),file=path.join(f.dir,'..',path.basename(f.dir)+'.status');t.after(()=>fs.rmSync(file,{force:true}));fs.writeFileSync(file,'start');
  f.worker.trigger({action:'add',title:'Inspect settled result',source:'writing-file',type:'file.changed',file,debounce_seconds:30});
  for(let i=0;i<90;i++){fs.writeFileSync(file,'change-'+i);f.advance(1000);await f.worker.tick();}
  assert.equal(f.worker.state.recentEvents.length,0);assert.equal(fs.existsSync(path.join(f.dir,'seen')),false);
  f.advance(30000);await f.worker.tick();assert.equal(f.worker.state.recentEvents.length,1);assert.equal(f.worker.state.tasks.length,1);
});

test('cron recurrence persists its expression and chooses the next matching UTC minute',async t=>{
  const f=fixture(t);f.start();f.worker.state.tasks[0].nextAt=f.clock()+86400000;
  const receipt=f.worker.schedule({action:'create',key:'cron-maintenance',title:'Check Dory each quarter hour',prompt:'Read the current Dory status.',cron:'*/15 * * * *',tz:'UTC'});
  const cron=f.worker.state.tasks.find(t=>t.id===receipt.id),first=cron.nextAt;
  assert.equal(new Date(first).getUTCMinutes()%15,0);assert.equal(cron.cron,'*/15 * * * *');
  f.advance(first-f.clock());await f.worker.tick();assert.equal(cron.nextAt,first+15*60000);assert.equal(cron.enabled,true);
  await f.worker.close();const restored=new PersistentAutonomy({dir:f.dir,run:async()=>{}});restored.activate();assert.equal(restored.state.tasks.find(t=>t.id===receipt.id).nextAt,first+15*60000);await restored.close();
});

test('a self-emitted follow-up event is durable and retries dispatch only once',async t=>{
  const f=fixture(t);f.start();f.worker.trigger({action:'add',title:'Inspect authorised follow-up',source:'own-result',type:'external.event'});
  const args={id:'current-result-001',source:'own-result',message:'A result is ready for the next authorised step.'};
  assert.equal((await f.worker.capability().execute('dory_emit_event',args)).matched,1);assert.equal((await f.worker.capability().execute('dory_emit_event',args)).duplicate,true);
  assert.equal(f.worker.state.tasks.filter(t=>t.key.startsWith('event-')).length,1);
  f.worker.control({action:'pause'});await assert.rejects(f.worker.capability().execute('dory_emit_event',{...args,id:'later'}),/paused or stopped/);
});

test('a file trigger cannot watch the worker own queue and cause feedback wakes',t=>{
  const f=fixture(t);
  for(const file of [f.worker.file,path.join(f.dir,'inbox','one.json'),path.join(f.dir,'seen','receipt.json')])assert.throws(()=>f.worker.trigger({action:'add',title:'Forbidden feedback watch',source:'self-watch',type:'file.changed',file}),/own queue/);
});

test('completed native-format tool events retain the actual schedule receipt',async t=>{
  const f=fixture(t,async(q,o)=>{
    const result=await o.capability.execute('dory_schedule',{action:'reschedule',delay_seconds:180,reason:'Observed healthy readiness; checking again after three minutes.'});
    o.write({tool:{name:'dory_schedule',status:'complete',result}});o.write({tokens:37});
  });f.start();f.worker.control({action:'wake'});await f.worker.tick();
  const outcome=f.worker.state.tasks[0].lastOutcome;assert.equal(outcome.tools[0].status,'complete');assert.equal(outcome.tools[0].schedule.nextAt,new Date(f.clock()+180000).toISOString());assert.equal(outcome.tokens,37);
});

test('a second unbound app instance cannot recover or write the listener owner\'s in-flight state',async t=>{
  let release;const f=fixture(t,async()=>new Promise(r=>{release=r;}));f.start();f.worker.control({action:'wake'});const active=f.worker.tick();
  const before=fs.readFileSync(f.worker.file,'utf8');assert.ok(JSON.parse(before).inFlight);
  const redundant=new PersistentAutonomy({dir:f.dir,run:async()=>{throw Error('Redundant launcher must not run');}});
  assert.equal(redundant.activated,false);await redundant.tick();await redundant.close();
  assert.equal(fs.readFileSync(f.worker.file,'utf8'),before);release();await active;
});

test('event dedupe memory stays bounded while an old event remains permanently deduplicated on disk',async t=>{
  const f=fixture(t);f.worker.trigger({action:'add',title:'Inspect event completion',source:'bounded-events',type:'external.event'});
  for(let i=0;i<520;i++)f.worker.ingest({id:'bounded-event-'+i,source:'bounded-events',type:'external.event'});
  assert.ok(Object.keys(f.worker.state.seenEvents).length<=512);assert.equal(Object.hasOwn(f.worker.state.seenEvents,'bounded-event-0'),false);
  const old=f.worker.ingest({id:'bounded-event-0',source:'bounded-events',type:'external.event'});assert.equal(old.duplicate,true);
  assert.equal(f.worker.state.tasks.length,1);
});
