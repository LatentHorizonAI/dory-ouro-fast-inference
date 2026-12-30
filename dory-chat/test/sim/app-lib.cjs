'use strict';
// Starts a private copy of the real app (supervisor + worker + engine.js) on a random port with fake-llama in place of llama-server.
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),net=require('node:net'),http=require('node:http');
const S=__dirname,W=process.env.DORY_SIM_DIR||S,SRC=path.resolve(process.env.DORY_APP||path.join(S,'../..'));
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const freePort=()=>new Promise(r=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p))})});
async function app(tag,{env={},preload='harness.cjs',patch={}}={}){
 const dir=path.join(W,'apps',tag),home=path.join(W,'home',tag);
 fs.rmSync(dir,{recursive:true,force:true});fs.rmSync(home,{recursive:true,force:true});
 fs.cpSync(SRC,dir,{recursive:true,filter:p=>!/[\\/](?:test|qa|backup[^\\/]*|node_modules|__pycache__|framework-0217)$/.test(p)});fs.mkdirSync(home,{recursive:true});
 for(const [n,list] of Object.entries(patch)){const f=path.join(dir,n);let t=fs.readFileSync(f,'utf8');for(const [a,b] of list){if(!t.includes(a))throw Error('patch does not fit: '+a);t=t.replace(a,()=>b)}fs.writeFileSync(f,t)}
 for(const n of fs.readdirSync(dir)){const f=path.join(dir,n),x=fs.statSync(f);if(x.isFile())fs.utimesSync(f,new Date(),new Date(Math.floor(x.mtimeMs)))}   // whole milliseconds, so that giving a file an old read time later leaves its write time exactly as it is
 const port=await freePort(),gate=await freePort(),logFile=path.join(home,'app.log'),out=fs.openSync(logFile,'w');
 const e={...process.env,TAG:tag,DORY_TEST_PORT:String(port),DORY_GATE_PORT:String(gate),...env};delete e.DORY_WORKER;
 const child=cp.spawn(process.execPath,['-r',path.join(S,preload),path.join(dir,'server.cjs')],{cwd:dir,env:e,windowsHide:true,stdio:['ignore',out,out]});
 const base='http://127.0.0.1:'+port;
 const get=p=>fetch(base+p).then(async r=>({status:r.status,text:await r.text()}));
 const A={dir,home,port,child,base,get,
  log:()=>fs.readFileSync(logFile,'utf8'),llama:()=>{try{return fs.readFileSync(path.join(home,'llama.log'),'utf8').trim().split('\n').filter(Boolean)}catch{return []}},
  ctl:o=>fs.writeFileSync(path.join(home,'ctl.json'),JSON.stringify(o)),
  ready:async(ms=60000)=>{const end=Date.now()+ms;for(;;){try{if((await get('/ready')).text==='dory-chat-2')return}catch{}if(Date.now()>end)throw Error('not ready\n'+A.log());await wait(150)}},
  key:async()=>/content="([0-9a-f]{48})"/.exec((await get('/')).text)[1],
  post:async(p,body,{signal,key}={})=>fetch(base+p,{method:'POST',signal,headers:{origin:base,'x-dory':key||await A.key(),'content-type':'application/json'},body:typeof body==='string'?body:JSON.stringify(body)}),
  stop:async()=>{child.kill();await wait(1500);let r;for(let i=0;i<40;i++){try{await get('/ready');await wait(250)}catch{r=true;break}}return !!r}};
 return A;
}
const llamas=dirTag=>new Promise(r=>cp.execFile('powershell.exe',['-NoProfile','-NonInteractive','-Command',"Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*fake-llama.cjs*' } | ForEach-Object { \"$($_.ProcessId) parent $($_.ParentProcessId)\" }"],{windowsHide:true},(e,o)=>r(String(o||'').trim().split(/\r?\n/).filter(Boolean))));
module.exports={app,wait,freePort,llamas,W,SRC};
