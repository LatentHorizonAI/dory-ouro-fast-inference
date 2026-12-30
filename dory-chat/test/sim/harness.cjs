'use strict';
// Loads the real engine.js / server.cjs with: a private home folder, a private lock port, fake model files,
// a fake nvidia-smi answer and fake-llama.cjs in place of llama-server.exe.
const path=require('node:path'),fs=require('node:fs'),cp=require('node:child_process');
const S=__dirname,W=process.env.DORY_SIM_DIR||S,APP=path.resolve(process.env.DORY_APP||path.join(S,'../..'));
const tag=process.env.TAG||String(process.pid);
for(const d of ['bin','models','home','apps'])fs.mkdirSync(path.join(W,d),{recursive:true});
const home=path.join(W,'home',tag);fs.mkdirSync(home,{recursive:true});
process.env.USERPROFILE=home;process.env.HOME=home;
process.env.DORY_GATE_PORT=process.env.DORY_GATE_PORT||String(30000+process.pid%9000);
process.env.DORY_BIN_DIR=path.join(W,'bin');
for(const [n,mb] of [['DORY_Q4',3],['DORY_Q5',3],['DORY_BF16',3]]){const f=path.join(W,'models',n+'.gguf');if(!fs.existsSync(f))fs.writeFileSync(f,Buffer.alloc(1024));process.env[n]=f}
const vis=path.join(W,'models','vis');fs.mkdirSync(vis,{recursive:true});process.env.DORY_VISION_DIR=vis;
for(const f of ['gemma-4-E4B-it-Q4_K_M.gguf','mmproj-gemma-4-E4B-it-BF16.gguf'])if(!fs.existsSync(path.join(vis,f)))fs.writeFileSync(path.join(vis,f),'x');
if(!fs.existsSync(path.join(W,'bin','llama-server.exe')))fs.writeFileSync(path.join(W,'bin','llama-server.exe'),'not a program: only fs.existsSync looks at it');
const ctlFile=path.join(home,'ctl.json'),logFile=path.join(home,'llama.log');if(!fs.existsSync(logFile))fs.writeFileSync(logFile,'');
const ctl=o=>fs.writeFileSync(ctlFile,JSON.stringify(o));if(!fs.existsSync(ctlFile))ctl({});
const MB=1048576,SIZE={DORY_Q4:2566*MB,DORY_Q5:2960*MB,DORY_BF16:7900*MB};const realStat=fs.statSync;fs.statSync=(f,...r)=>{const s=realStat(f,...r);for(const n in SIZE)if(String(f).endsWith(n+'.gguf'))s.size=SIZE[n];return s};
const kids=[];const realSpawn=cp.spawn,realExecFile=cp.execFile;
const H={W,APP,home,ctl,kids,free:5900,spawnHook:null,killHook:null};
cp.spawn=(exe,args,opts)=>{
 if(!/llama-server\.exe$/i.test(String(exe)))return realSpawn(exe,args,opts);
 if(H.spawnHook){const r=H.spawnHook(exe,args,opts);if(r)return r}
 const c=realSpawn(process.execPath,[path.join(S,'fake-llama.cjs'),...args],{...opts,cwd:W,env:{...opts.env,FAKE_CTL:ctlFile,FAKE_LOG:logFile},windowsHide:true});
 const note=t=>{try{fs.appendFileSync(logFile,Date.now()+' '+c.pid+' '+t+' by '+process.pid+'\n')}catch{}};note('SPAWN '+(args.includes('--mmproj')?'EYES':'DORY'));c.once('exit',()=>note('EXIT'));
 kids.push(c);if(H.killHook)H.killHook(c);return c;
};
const custom=require('node:util').promisify.custom;
cp.execFile=function(file,args,opts,cb){
 if(/nvidia-smi/i.test(String(file))){if(typeof opts==='function')cb=opts;const out=String(H.free)+'\n';setTimeout(()=>cb(null,out,''),H.smiMs||5);return {}}
 return realExecFile.apply(this,arguments)};
cp.execFile[custom]=(file,args,opts)=>/nvidia-smi/i.test(String(file))?new Promise(r=>setTimeout(()=>r({stdout:String(H.free)+'\n',stderr:''}),H.smiMs||5)):realExecFile[custom](file,args,opts);
H.log=()=>fs.readFileSync(logFile,'utf8').trim().split('\n').filter(Boolean);
H.alive=()=>kids.filter(c=>c.exitCode===null&&c.signalCode===null);
H.wait=ms=>new Promise(r=>setTimeout(r,ms));
H.until=async(f,ms=20000)=>{const end=Date.now()+ms;for(;;){const x=await f();if(x)return x;if(Date.now()>end)throw Error('timeout waiting for '+f);await H.wait(30)}};
H.engine=()=>require(APP+'/engine.js');
module.exports=H;
process.on('exit',()=>{for(const c of kids)try{c.kill()}catch{}});
