'use strict';
// Plays llama-server for engine.js. No model, no graphics card. Behaviour comes from ctl.json (read at each request).
const http=require('node:http'),fs=require('node:fs');
const a=process.argv.slice(2),at=n=>a[a.indexOf(n)+1];
const port=Number(at('--port')),alias=at('--alias'),ctlFile=process.env.FAKE_CTL,logFile=process.env.FAKE_LOG;
const ctl=()=>{try{return JSON.parse(fs.readFileSync(ctlFile,'utf8'))}catch{return {}}};
const log=(...x)=>{try{fs.appendFileSync(logFile,Date.now()+' '+process.pid+' '+x.join(' ')+'\n')}catch{}};
const born=Date.now(),kind=a.includes('--mmproj')?'EYES':'DORY';
log('start',kind,'ctx='+at('--ctx-size'),'kv='+at('--cache-type-k'),'ngl='+at('--gpu-layers'));
const c0=ctl();
if(c0.dieAtStart){process.stderr.write('ggml: failed to allocate buffer, out of memory\n');log('dies at start');setTimeout(()=>process.exit(1),c0.dieAfter||100)}
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const s=http.createServer(async(q,r)=>{
 const c=ctl();
 if(q.url==='/health'){const ok=Date.now()-born>(c.loadMs??200);r.statusCode=ok?200:503;return r.end(JSON.stringify({status:ok?'ok':'loading'}))}
 if(q.url==='/v1/models'){r.setHeader('content-type','application/json');return r.end(JSON.stringify({data:[{id:alias}]}))}
 let b='';for await(const x of q)b+=x;const j=JSON.parse(b||'{}');
 if(q.url.endsWith('/input_tokens')){r.setHeader('content-type','application/json');return r.end(JSON.stringify({input_tokens:Math.ceil(b.length/4)}))}
 const last=j.messages?.at(-1),say=typeof last?.content==='string'?last.content:JSON.stringify(last?.content||'').slice(0,100);
 if(/#hang/.test(say))c.hangHeaders=true;if(/#stuck/.test(say))c.stallAt=2;const slow=/#slow(\d+)/.exec(say);if(slow)c.prefillMs=Number(slow[1])*1000;
 log('chat',kind,JSON.stringify(say.slice(0,60)));
 q.socket.on('close',()=>log('client gone'));
 if(!j.stream){r.setHeader('content-type','application/json');await wait(c.replyMs||50);return r.end(JSON.stringify({choices:[{message:{content:'a picture of a cat'}}]}))}
 if(c.hangHeaders)return;           // the main loop is stuck: no headers ever
 r.setHeader('content-type','text/event-stream');
 const ev=x=>r.write('data: '+JSON.stringify(x)+'\n\n');
 // This build's HTTP thread sends ':' + two line breaks after every 30 s of silence, also while the model loop is stuck (server-context.cpp 5509-5524).
 let lastOut=Date.now();const rawWrite=r.write.bind(r);r.write=x=>{lastOut=Date.now();return rawWrite(x)};
 const pinger=setInterval(()=>{if(r.destroyed||r.writableEnded)return clearInterval(pinger);if(Date.now()-lastOut>(c.pingMs||30000)){log('ping');r.write(':\n\n')}},500);r.on('close',()=>clearInterval(pinger));
 // As llama-server does it: headers at once; progress after every batch only if the request asked for it (return_progress).
 r.flushHeaders();
 if(j.return_progress)ev({choices:[],prompt_progress:{total:100,processed:0,cache:0}});
 if(c.prefillMs){const t0=Date.now();while(Date.now()-t0<c.prefillMs){await wait(2000);if(r.destroyed||q.socket.destroyed)return log('client left during the prompt after '+Math.round((Date.now()-t0)/1000)+' s');if(j.return_progress)ev({choices:[],prompt_progress:{total:100,processed:Math.min(99,Math.round((Date.now()-t0)/c.prefillMs*100)),cache:0}})}log('prompt read')}
 const n=c.tokens||5;
 for(let i=0;i<n;i++){if(r.destroyed)return;ev({choices:[{delta:{content:'w'+i+' '}}]});
  if(c.crashAt===i){log('crash');process.exit(3)}
  if(c.stallAt===i){log('stall');return}
  await wait(c.tokenMs||10)}
 ev({choices:[{delta:{},finish_reason:'stop'}],timings:{predicted_n:n}});ev({choices:[],usage:{prompt_tokens:10,completion_tokens:n},timings:{predicted_per_second:40}});r.write('data: [DONE]\n\n');r.end();
});
s.listen(port,'127.0.0.1');
