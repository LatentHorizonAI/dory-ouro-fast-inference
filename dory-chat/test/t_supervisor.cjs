'use strict';
const {test,done,freePort}=require('./h.cjs'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process');
const APP=path.resolve(__dirname,process.env.DORY_APP||'..'),root=path.join(require('./h.cjs').TMP,'tmp-sup');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const server=v=>`'use strict';const http=require('node:http');const extra=require('./part.cjs');
if(!process.env.DORY_WORKER&&require.main===module){require('./hot-supervisor.cjs').supervise({script:__filename,port:Number(process.env.SUP_PORT)})}
else if(require.main===module){let busy=false;const s=http.createServer((q,r)=>{if(q.url==='/'){r.end('<meta name="session" content="'+'ab'.repeat(24)+'">')}else if(q.url==='/alive')r.end(busy?'busy':'ok');else if(q.url==='/busy'){busy=true;setTimeout(()=>{busy=false},2500);r.end()}else if(q.url==='/v')r.end(JSON.stringify({v:'${v}',extra,pid:process.pid}));else if(q.url==='/exit75'){r.end();process.exit(75)}else if(q.url==='/crash'){r.end();process.exit(1)}});
const go=()=>s.listen(Number(process.env.DORY_PORT),'127.0.0.1');s.on('error',()=>setTimeout(go,200));go();
process.on('message',m=>{if(m.cmd==='shutdown'){s.close();s.closeAllConnections();process.exit(0)}});process.on('disconnect',()=>process.exit(0))}`;
async function start(){const port=await freePort(),dir=path.join(root,'app'+port);fs.rmSync(dir,{recursive:true,force:true});fs.mkdirSync(dir,{recursive:true});fs.copyFileSync(APP+'/hot-supervisor.cjs',dir+'/hot-supervisor.cjs');fs.writeFileSync(dir+'/part.cjs','module.exports=1');fs.writeFileSync(dir+'/server.cjs',server('one'));
 const {DORY_WORKER,...env}=process.env;const p=spawn(process.execPath,[dir+'/server.cjs'],{env:{...env,SUP_PORT:String(port)},windowsHide:true,stdio:['ignore','pipe','pipe']});let log='';p.stdout.on('data',b=>log+=b);p.stderr.on('data',b=>log+=b);
 const get=u=>fetch('http://127.0.0.1:'+port+u,{signal:AbortSignal.timeout(2000)}).then(r=>r.text()),v=async()=>JSON.parse(await get('/v'));
 const until=async(f,ms=15000)=>{const end=Date.now()+ms;let last;while(Date.now()<end){try{last=await f();if(last)return last}catch{}await wait(100)}throw Error('timeout. log:\n'+log)};
 await until(v);await wait(300);return {dir,p,get,v,until,log:()=>log,exited:()=>p.exitCode,stop:async()=>{if(p.exitCode===null){const o=await v().catch(()=>null);p.kill();if(o)try{process.kill(o.pid)}catch{}}await wait(200)}}}
test('a broken file never takes the app down; the next good one is used',async()=>{const a=await start();try{const before=await a.v();
 fs.writeFileSync(a.dir+'/part.cjs','module.exports={');await a.until(()=>/do not load yet/.test(a.log()));await wait(1200);assert.deepEqual(await a.v(),before);console.log('     '+/new files.*/.exec(a.log())[0].slice(0,170));
 fs.writeFileSync(a.dir+'/part.cjs','module.exports=2');const after=await a.until(async()=>{const x=await a.v();return x.extra===2&&x});assert.notEqual(after.pid,before.pid)}finally{await a.stop()}});
test('a restart waits for the running reply',async()=>{const a=await start();try{const before=await a.v();await a.get('/busy');fs.writeFileSync(a.dir+'/part.cjs','module.exports=3');await wait(1900);assert.equal((await a.v()).pid,before.pid);await a.until(async()=>(await a.v()).extra===3)}finally{await a.stop()}});
test('a crashed worker comes back; an unused app ends completely',async()=>{const a=await start();try{const before=await a.v();await a.get('/crash').catch(()=>{});const after=await a.until(async()=>{const x=await a.v();return x.pid!==before.pid&&x});assert.ok(after.pid);await wait(200);await a.get('/exit75').catch(()=>{});await a.until(()=>a.exited()===0)}finally{await a.stop()}});
done().then(()=>process.exit(process.exitCode));
