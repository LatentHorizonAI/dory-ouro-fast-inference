'use strict';
const {test,done}=require('./h.cjs'),assert=require('node:assert/strict'),http=require('node:http'),fs=require('node:fs'),path=require('node:path'),zlib=require('node:zlib');
const APP=path.resolve(__dirname,process.env.DORY_APP||'..');
const {createApp}=require(APP+'/server.cjs'),{createVision,inspect}=require(APP+'/vision.cjs'),real=require(APP+'/engine.js');
const wait=ms=>new Promise(r=>setTimeout(r,ms)),tmp=path.join(require('./h.cjs').TMP,'tmp-server');fs.rmSync(tmp,{recursive:true,force:true});fs.mkdirSync(tmp,{recursive:true});
// A real, tiny PNG.
function png(w=3,h=2){const crc=b=>{let c,r=~0;for(const x of b){c=(r^x)&255;for(let k=0;k<8;k++)c=c&1?c>>>1^0xedb88320:c>>>1;r=r>>>8^c}return(~r)>>>0},chunk=(t,d)=>{const l=Buffer.alloc(4);l.writeUInt32BE(d.length);const b=Buffer.concat([Buffer.from(t),d]),c=Buffer.alloc(4);c.writeUInt32BE(crc(b));return Buffer.concat([l,b,c])};const i=Buffer.alloc(13);i.writeUInt32BE(w,0);i.writeUInt32BE(h,4);i[8]=8;i[9]=2;return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',i),chunk('IDAT',zlib.deflateSync(Buffer.alloc((w*3+1)*h))),chunk('IEND',Buffer.alloc(0))])}
async function app(over={}){
 const log=[];
 const engine={...real,hold:()=>()=>{},count:async()=>50,sizes:async q=>[{ctx:8192,layers:52,of:52}],warm:async()=>'ready',release:async()=>{log.push('release')},shutdown:()=>{log.push('shutdown')},
  stream:async(req,signal,on)=>{const say=req.messages.at(-1).content;log.push('start '+say);
   if(say==='slow'){try{await new Promise((ok,no)=>{const t=setTimeout(ok,8000);signal.addEventListener('abort',()=>{clearTimeout(t);setTimeout(()=>no(signal.reason),over.unwind??700)},{once:true})})}finally{log.push('end '+say)}}
   on({delta:{content:'hi '+say}});on({delta:{},finish_reason:'stop',tokenCount:2});log.push('end '+say)},...over.engine};
 const server=createApp({engine,settings:{read:()=>({}),action:async a=>({configured:false,action:a})},profiles:{list:async()=>[],select:async()=>({})},workspace:path.join(tmp,'ws'),vision:createVision({engine,root:path.join(tmp,'pics')}),...over.options});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port,home='http://127.0.0.1:'+port;
 const page=await (await fetch(home+'/')).text(),key=/content="([0-9a-f]{48})"/.exec(page)[1];
 const post=(p,b,o={})=>fetch(home+p,{method:'POST',headers:{Origin:home,'X-Dory':key,'Content-Type':'application/json',...o.headers},body:Buffer.isBuffer(b)||typeof b==='string'?b:JSON.stringify(b??{}),signal:o.signal});
 return {server,port,home,key,post,log,engine,page,close:()=>new Promise(r=>{server.closeAllConnections();server.close(r)})};
}
const raw=(port,o)=>new Promise((ok,no)=>{const r=http.request({host:'127.0.0.1',port,...o},s=>{let b='';s.on('data',d=>b+=d);s.on('end',()=>ok({status:s.statusCode,body:b,headers:s.headers}))});r.on('error',no);r.end(o.body)});
test('only this page can use the server',async()=>{const a=await app();
 assert.equal((await raw(a.port,{path:'/',headers:{Host:'evil.example'}})).status,403);
 assert.equal((await raw(a.port,{path:'/',headers:{Host:'127.0.0.1:'+a.port,Origin:'https://evil.example'}})).status,403);
 for(const p of ['/chat','/picture','/sizes','/picture/forget','/mcp/save','/warm','/alive','/precontext/default']){assert.equal((await fetch(a.home+p,{method:'POST',headers:{Origin:a.home},body:'{}'})).status,403,p);assert.equal((await fetch(a.home+p,{method:'POST',headers:{'X-Dory':a.key},body:'{}'})).status,403,p)}
 const r=await fetch(a.home+'/');assert.match(r.headers.get('content-security-policy'),/default-src 'none'; script-src 'self'/);assert.equal((await fetch(a.home+'/server.cjs')).status,404);assert.equal((await fetch(a.home+'/constructor')).status,404);
 assert.equal((await fetch(a.home+'/pictures.js')).status,200);assert.equal((await fetch(a.home+'/ready').then(r=>r.text())),'dory-chat-2');await a.close()});
test('pictures: stored, shown, forgotten; anything else refused',async()=>{const a=await app(),b=png();
 assert.deepEqual(inspect(b),{ext:'png',type:'image/png',width:3,height:2});
 const r=await a.post('/picture',b,{headers:{'Content-Type':'image/png'}}),x=await r.json();assert.equal(r.status,200);assert.match(x.id,/^[a-f0-9]{32}$/);assert.equal(x.width,3);
 const again=await (await a.post('/picture',b)).json();assert.equal(again.id,x.id);
 const g=await fetch(a.home+'/picture/'+x.id);assert.equal(g.headers.get('content-type'),'image/png');assert.deepEqual(Buffer.from(await g.arrayBuffer()),b);
 for(const bad of ['/picture/'+'0'.repeat(32),'/picture/../server.cjs','/picture/..%2f..%2fserver.cjs','/picture/'+x.id+'.png'])assert.equal((await raw(a.port,{path:bad,headers:{Host:'127.0.0.1:'+a.port}})).status,404,bad);
 for(const bad of [Buffer.from('<svg onload=alert(1)>'),Buffer.from('MZ....'),Buffer.alloc(0),b.subarray(0,20)]){const r=await a.post('/picture',bad);assert.equal(r.status,400);assert.match((await r.json()).error,/could not be read/)}
 assert.deepEqual(await (await a.post('/picture/forget',{ids:[x.id,'../../x',5]})).json(),{removed:1});assert.equal((await fetch(a.home+'/picture/'+x.id)).status,404);await a.close()});
test('a picture that is too large is refused without breaking the server',async()=>{const a=await app();const r=await a.post('/picture',Buffer.alloc(17*1024*1024)).catch(e=>e);if(r instanceof Error)console.log('     connection closed: '+(r.cause?.code||r.message));else{assert.equal(r.status,400);assert.match((await r.json()).error,/too large/)}assert.equal(await (await a.post('/alive')).text(),'ok');await a.close()});
test('chat: large chats are accepted, broken requests give a clear error',async()=>{const a=await app();
 const big={messages:[{role:'user',content:'x'.repeat(3e6)},{role:'assistant',content:'ok'},{role:'user',content:'hello'}],ctx:8192,overflow:'truncate'};
 const t=await (await a.post('/chat',big)).text();assert.match(t,/hi hello/);assert.match(t,/"done":true/);
 assert.match(await (await a.post('/chat',{messages:[]})).text(),/Start a new chat/);assert.match(await (await a.post('/chat','{bad')).text(),/Invalid request/);
 assert.match(await (await a.post('/chat',{messages:[{role:'user',content:'x'}],ctx:5})).text(),/Choose a context size/);
 assert.equal((await a.post('/nothing')).status,404);await a.close()});
test('a second request during a reply is refused; quick requests still work',async()=>{const a=await app(),ac=new AbortController();const first=a.post('/chat',{messages:[{role:'user',content:'slow'}]},{signal:ac.signal}).then(r=>r.text()).catch(()=> 'aborted');await wait(400);
 const r=await a.post('/chat',{messages:[{role:'user',content:'two'}]});assert.equal(r.status,409);assert.equal(await (await a.post('/alive')).text(),'busy');assert.equal((await a.post('/sizes',{model:'q4'})).status,200);assert.equal((await a.post('/picture',png())).status,200);assert.equal((await a.post('/mcp/status')).status,200);assert.equal((await a.post('/mcp/test')).status,200);
 ac.abort();await first;await a.close()});
test('after Stop the next message waits for the old reply to unwind',async()=>{const a=await app({unwind:900}),ac=new AbortController();const first=a.post('/chat',{messages:[{role:'user',content:'slow'}]},{signal:ac.signal}).then(r=>r.text()).catch(()=>'aborted');await wait(400);ac.abort();await first;
 const t=Date.now(),r=await a.post('/chat',{messages:[{role:'user',content:'next'}]});assert.equal(r.status,200);assert.match(await r.text(),/hi next/);assert.ok(a.log.indexOf('end slow')<a.log.indexOf('start next'),a.log.join());assert.ok(Date.now()-t>300);await a.close()});
test('a stuck reply after Stop does not block for ever',async()=>{const a=await app({unwind:30000}),ac=new AbortController();const first=a.post('/chat',{messages:[{role:'user',content:'slow'}]},{signal:ac.signal}).catch(()=>{});await wait(300);ac.abort();await first;const t=Date.now(),r=await a.post('/chat',{messages:[{role:'user',content:'next'}]});assert.equal(r.status,409);assert.ok(Date.now()-t>15000&&Date.now()-t<30000,String(Date.now()-t));await a.close()});
test('closes by itself when nobody uses it, but not right after sleep mode',async()=>{let idle=0;const now=Date.now;const a=await app({options:{idleMs:300,onIdle:()=>idle++}});
 try{const jump=3600000;Date.now=()=>now()+jump;await wait(340);assert.equal(idle,0,'the clock jumped, so the page gets time to report');await wait(900);assert.equal(idle,1);assert.ok(a.log.includes('shutdown'))}finally{Date.now=now}await a.close().catch(()=>{})});
test('a running reply keeps it open',async()=>{let idle=0;const a=await app({options:{idleMs:900,onIdle:()=>idle++}}),ac=new AbortController();const first=a.post('/chat',{messages:[{role:'user',content:'slow'}]},{signal:ac.signal}).catch(()=>{});await wait(2600);assert.equal(idle,0);ac.abort();await first;await wait(4000);assert.equal(idle,1);await a.close().catch(()=>{})});
test('precontext default endpoint and custom precontext forwarding',async()=>{let gotSys='';const a=await app({engine:{stream:async(req,signal,on)=>{gotSys=req.messages[0].content;on({delta:{content:'ok'}});on({delta:{},finish_reason:'stop',tokenCount:1})}}});
 const rOff=await a.post('/precontext/default',{tools:false});assert.equal(rOff.status,200);const dOff=await rOff.json();assert.ok(dOff.chars<80&&dOff.estTokens<30&&/Tools are switched off/.test(dOff.defaultText));
 const rOn=await a.post('/precontext/default',{tools:true,computer:true,mcp:true});assert.equal(rOn.status,200);const dOn=await rOn.json();assert.ok(dOn.chars>dOff.chars&&dOn.chars<550);
 const rChat=await a.post('/chat',{tools:false,precontext:'My tiny precontext.',messages:[{role:'user',content:'hi'}]});assert.equal(rChat.status,200);await rChat.text();assert.equal(gotSys,'My tiny precontext.');
 await a.close()});
done().then(()=>process.exit(process.exitCode));
