'use strict';
const {test,done,freePort}=require('./h.cjs'),assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs');
const APP=path.resolve(__dirname,process.env.DORY_APP||'..'),e=require(APP+'/engine.js');
const enc=new TextEncoder();
const body=(chunks,{hang=false}={})=>new ReadableStream({async start(c){for(const x of chunks){c.enqueue(typeof x==='string'?enc.encode(x):x);await new Promise(r=>setTimeout(r,1))}if(!hang)c.close()}});
const ev=x=>'data: '+JSON.stringify(x)+'\n\n';
const collect=async(chunks,o)=>{const out=[];await e.readEvents(body(chunks,o),x=>out.push(x),{o:{ctx:8192},stallMs:400});return out};
const say=s=>ev({choices:[{delta:{content:s}}]}),fin=(r='stop',t)=>ev({choices:[{delta:{},finish_reason:r}],...(t?{timings:t}:{})});
test('text split in the middle of a character and of a line',async()=>{const whole=enc.encode(say('héllo – 日本')+fin()+'data: [DONE]\n\n'),parts=[];for(let i=0;i<whole.length;i+=7)parts.push(whole.slice(i,i+7));const out=await collect(parts);assert.equal(out[0].delta.content,'héllo – 日本');assert.equal(out.at(-1).finish_reason,'stop')});
test('usage, speed and progress',async()=>{const out=await collect([ev({choices:[],prompt_progress:{total:10,processed:5,cache:0}}),say('a'),fin('stop',{predicted_n:7}),ev({choices:[],usage:{prompt_tokens:3,completion_tokens:7},timings:{predicted_per_second:41.5}}),'data: [DONE]\n\n']);assert.deepEqual(out[0].progress,{total:10,processed:5,cache:0});assert.equal(out[2].tokenCount,7);assert.equal(out[3].speed,41.5);assert.equal(out[4].tokenCount,7)});
const code=async(chunks,o)=>{try{await collect(chunks,o);return 'no error'}catch(x){return x.code||x.name+': '+x.message}};
test('errors get the right code',async()=>{
 assert.equal(await code([ev({error:{type:'exceed_context_size_error',message:'the request exceeds the available context size'}})]),'context');
 assert.equal(await code([ev({error:{message:'The model produced output that does not match the expected peg-native format'}})]),'format');
 assert.equal(await code([ev({error:{message:'CUDA error'}})]),'engine');
 assert.equal(await code([say('half')]),'stopped');assert.equal(await code([say('half'),'data: [DONE]\n\n']),'stopped');
 assert.equal(await code([say('half')],{hang:true}),'stopped')});
test('the full-context message tells what to do',()=>{assert.match(e.engineError({type:'exceed_context_size_error',message:'x'},{ctx:32768}).message,/32K context is full.*larger context/)});
test('settings: names, defaults and wrong values',()=>{
 assert.deepEqual(e.options({}),{model:'q6',full:false,loops:2,ctx:32768,keepWarm:true});assert.equal(e.options({quant:'Q6_K'}).model,'q6');assert.equal(e.options({quant:'Q7_K_M'}).model,'q7');assert.equal(e.options({model:'7-bit'}).model,'q7');assert.equal(e.options({quant:'Q9_K_M'}).model,'q9');assert.equal(e.options({model:'9-bit'}).model,'q9');assert.equal(e.options({full:true}).model,'bf');assert.equal(e.options({model:'q5',full:false}).model,'q5');assert.equal(e.options({quant:'Q5_K_M'}).model,'q5');
 for(const q of [{loops:5},{loops:'2'},{ctx:9000},{ctx:'x'},{model:'q99'},{model:'--help'}])assert.throws(()=>e.options(q),/Select|Choose/,JSON.stringify(q))});
test('launch arguments',()=>{const o=e.options({ctx:65536,loops:4}),a=e.launchArgs(o,'C:\\m.gguf',1234,'x',{gpu_layers:52,batch:512,ubatch:512,kv:'q8_0'});const at=n=>a[a.indexOf(n)+1];assert.equal(at('--ctx-size'),'65536');assert.equal(at('--gpu-layers'),'99');assert.equal(at('--cache-type-k'),'q8_0');assert.equal(at('--override-kv'),'dory2.num_loops=int:4,dory2.recurrent_kv_cache_mode=str:per_loop');assert.equal(at('--host'),'127.0.0.1');assert.ok(a.includes('--no-context-shift'))
 const part=e.launchArgs(o,'m',1,'x',{gpu_layers:37,batch:128,ubatch:128,kv:'q8_0'});assert.equal(part[part.indexOf('--gpu-layers')+1],'37');const auto=e.launchArgs(o,'m',1,'x',null);assert.ok(auto.includes('--fit')&&auto[auto.indexOf('--fit')+1]==='on')});
test('plans for the empty card',async()=>{for(const [q,want] of [[{model:'q4',ctx:32768},[52,'f16']],[{model:'q4',ctx:131072},[52,'q8_0']],[{model:'q4',ctx:131072,loops:4},[52,'q4_0']],[{model:'q6',ctx:32768},[52,'f16']],[{model:'q6',ctx:65536,loops:4},[52,'q4_0']],[{model:'q7',ctx:32768},[52,'f16']],[{model:'q7',ctx:65536,loops:4},[52,'q4_0']],[{model:'q9',ctx:16384},[52,'f16']],[{model:'q9',ctx:32768},[52,'q8_0']],[{model:'q5',ctx:65536},[52,'f16']],[{model:'q5',ctx:131072},[52,'q4_0']],[{full:true,ctx:8192},[41,'q8_0']]]){const [p]=await e.plan(e.options(q),5924);assert.deepEqual([p.gpu_layers,p.kv],want,JSON.stringify(q))}
 const [bf]=await e.plan(e.options({full:true,ctx:16384,loops:4}),5185);assert.equal(bf.rec_gpu_layers,24);assert.equal(bf.ubatch,256);assert.equal(bf.load_mode,'none');assert.match(bf.override_tensor,/output\\\.weight=CPU/);const bfArgs=e.launchArgs(e.options({full:true,ctx:16384,loops:4}),'C:\\bf.gguf',1234,'x',bf);assert.ok(bfArgs.includes('--override-tensor')&&bfArgs.includes('--load-mode')&&bfArgs.includes('--threads-batch'))
 const [q9Tight]=await e.plan(e.options({model:'q9',ctx:16384,loops:4}),5200);assert.equal(q9Tight.gpu_layers,52);assert.equal(q9Tight.output_on_cpu,true);assert.equal(q9Tight.override_tensor,'output\\.weight=CPU')});
test('sizes for the page',async()=>{const l=await e.sizes({model:'q6',loops:4});assert.deepEqual(l.map(s=>s.ctx),[8192,16384,32768,65536,131072]);assert.ok(l[4].layers<52&&l[3].layers===52);const l7=await e.sizes({model:'q7',loops:4});assert.equal(l7[3].layers,52);await assert.rejects(e.sizes({model:'zz'}),/Choose the/)});
test('the GPU lock is handed over only when idle',async()=>{const root=path.join(require('./h.cjs').TMP,'tmp-gate');fs.rmSync(root,{recursive:true,force:true});let mayYield=false,dropped=0;const port=await freePort(),a=e.createGate(root,port,()=>mayYield,async()=>{dropped++}),b=e.createGate(root,port,()=>true,async()=>{});const sig=new AbortController().signal,said=[];
 await a.acquire(sig,()=>{});let got=false;const p=b.acquire(sig,x=>said.push(x)).then(()=>{got=true});await new Promise(r=>setTimeout(r,1300));assert.equal(got,false);assert.equal(said[0].state,'waiting');mayYield=true;await p;assert.equal(dropped,1);assert.equal(fs.readdirSync(path.join(root,'gpu-wait')).length,0);await b.giveBack()});
test('Jetson 64GB API models: options, sizes, plan, warm and SSE stream',async()=>{
 assert.equal(e.options({model:'jbf'}).model,'jbf');assert.equal(e.options({model:'jetson-bf16'}).model,'jbf');assert.equal(e.options({model:'jq8'}).model,'jq8');assert.equal(e.options({model:'jq6'}).model,'jq6');
 const sz=await e.sizes({model:'jbf',loops:4});assert.equal(sz.length,5);assert.ok(sz.every(s=>s.layers===52&&s.kv==='f16'));
 const [pl]=await e.plan(e.options({model:'jbf',ctx:65536,loops:4}),5924);assert.equal(pl.gpu_layers,52);assert.equal(pl.remote,'jetson');
 const http=require('node:http');let gotBody=null,gotCfg=null;
 const srv=http.createServer(async(req,res)=>{let raw='';for await(const c of req)raw+=c;
  if(req.url==='/v1/models'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({data:[{id:'dory2-jetson-bf16'}]}))}
  if(req.url==='/api/config'){gotCfg=JSON.parse(raw);res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({ok:true}))}
  if(req.url==='/v1/chat/completions'){gotBody=JSON.parse(raw);res.setHeader('Content-Type','text/event-stream');res.end('data: '+JSON.stringify({choices:[{delta:{content:'ok-jetson'}}]})+'\n\ndata: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}],usage:{prompt_tokens:5,completion_tokens:2},timings:{predicted_per_second:18.5}})+'\n\ndata: [DONE]\n\n');return}
  res.statusCode=404;res.end()});
 await new Promise(r=>srv.listen(0,'127.0.0.1',r));const prev=process.env.DORY_JETSON_URL;process.env.DORY_JETSON_URL='http://127.0.0.1:'+srv.address().port+'/v1/chat/completions';
 try{
  const sig=new AbortController().signal;
  const wm=await e.warm({model:'jbf',loops:4,ctx:65536},sig);assert.match(wm,/Jetson BF16.*Jetson 64GB API/);assert.deepEqual(gotCfg,{quant:'bf16',ctx:65536,loops:4});
  const out=[];await e.stream({messages:[{role:'user',content:'hi'}]},sig,x=>out.push(x),{model:'jbf',loops:4,ctx:65536});
  assert.equal(gotBody.model,'dory2-jetson-bf16');assert.deepEqual(gotBody.jetson_config,{quant:'bf16',ctx:65536,loops:4});assert.equal(out.find(x=>x.delta?.content)?.delta.content,'ok-jetson');
 }finally{if(prev===undefined)delete process.env.DORY_JETSON_URL;else process.env.DORY_JETSON_URL=prev;srv.closeAllConnections();await new Promise(r=>srv.close(r))}
});
done().then(()=>process.exit(process.exitCode));
