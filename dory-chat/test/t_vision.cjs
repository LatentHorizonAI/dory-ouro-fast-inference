'use strict';
const {test,done}=require('./h.cjs'),assert=require('node:assert/strict'),http=require('node:http'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const F=require('./fake.cjs'),{createVision}=require(F.APP+'/vision.cjs');
const root=path.join(require('./h.cjs').TMP,'tmp-vision');fs.rmSync(root,{recursive:true,force:true});
const PNG=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10,0,0,0,13]),Buffer.from('IHDR'),Buffer.from([0,0,0,9,0,0,0,7,8,2,0,0,0,1,2,3,4])]);
// The engine side of borrow(), with a small HTTP server in place of the picture model.
function lender({answer=()=>'A blue cat.',failStarts=0,status=200}={}){
 const e={borrows:0,starts:[],stops:0,asked:[]};
 e.borrow=async(signal,progress,work)=>{e.borrows++;return work({auth:()=>({Authorization:'Bearer k','Content-Type':'application/json'}),startServer:async(makeArgs)=>{const args=makeArgs(1,'a');e.starts.push(args);if(e.starts.length<=failStarts)throw Error('out of memory');
  const s=http.createServer(async(q,r)=>{let b='';for await(const x of q)b+=x;const j=JSON.parse(b);e.asked.push(j);r.statusCode=status;r.setHeader('Content-Type','application/json');r.end(JSON.stringify(status===200?{choices:[{message:{content:answer(j,e.asked.length)}}]}:{error:{message:'Failed to load image'}}))});await new Promise(r=>s.listen(0,'127.0.0.1',r));
  return {url:'http://127.0.0.1:'+s.address().port,alias:'a',child:{exitCode:null,signalCode:null,killed:false,kill(){e.stops++;s.closeAllConnections();s.close();this.exitCode=0;for(const f of this.l)f(0,null);return true},l:[],once(n,f){if(n==='exit'||n==='close')this.l.push(f);return this},on(n,f){return this.once(n,f)},off(){return this},removeListener(){return this}}}}})};
 return e}
const opt={signal:new AbortController().signal};
const V=e=>createVision({engine:e,root});
test('a picture gets a description once; the message goes along',async()=>{const e=lender(),v=V(e),{id}=v.save(PNG),ev=[];const chat=[{role:'user',content:'What colour is the cat?',images:[{id,name:'cat.png'}]}];
 const out=await v.fill(chat,{...opt,write:x=>ev.push(x)});assert.equal(out[0].images[0].description,'A blue cat.');assert.equal(chat[0].images[0].description,undefined,'the given chat is not changed');
 const ask=e.asked[0].messages[0].content;assert.match(ask[0].image_url.url,/^data:image\/png;base64,iVBOR/);assert.match(ask[1].text,/What colour is the cat\?/);assert.match(ask[1].text,/do not answer it yourself/);assert.equal(e.stops,1);assert.ok(ev.some(x=>x.images?.[0].description==='A blue cat.'));
 await v.fill(chat,{...opt,write:()=>{}});assert.equal(e.asked.length,1,'remembered');await v.fill(out,{...opt,write:()=>{}});assert.equal(e.borrows,1)});
test('several pictures use one load; one bad picture does not stop the others',async()=>{const e=lender({answer:(j,n)=>n===1?'':'Picture text'}),v=V(e),a=v.save(PNG).id,b=v.save(Buffer.concat([PNG,Buffer.from([9])])).id,ev=[];
 const out=await v.fill([{role:'user',content:'compare',images:[{id:a},{id:b},{id:'0'.repeat(32)}]}],{...opt,write:x=>ev.push(x)});const im=out[0].images;assert.match(im[0].error,/no description/);assert.equal(im[1].description,'Picture text');assert.match(im[2].error,/no longer stored/);assert.equal(e.borrows,1);assert.equal(e.stops,1);assert.equal(ev.filter(x=>x.notice).length,2)});
test('too little memory: a second, lighter start; then an honest failure',async()=>{let e=lender({failStarts:1}),v=V(e);const {id}=v.save(PNG);let out=await v.fill([{role:'user',content:'x1',images:[{id}]}],{...opt,write:()=>{}});assert.equal(out[0].images[0].description,'A blue cat.');assert.ok(e.starts[0].includes('all')&&e.starts[1].includes('--fit-target'));
 e=lender({failStarts:9});v=V(e);const ev=[];out=await v.fill([{role:'user',content:'x2',images:[{id}]}],{...opt,write:x=>ev.push(x)});assert.match(out[0].images[0].error,/out of memory/);assert.equal(ev.filter(x=>x.notice).length,1);
 // The same picture is not tried again in every later message.
 e=lender();v=V(e);await v.fill([out[0],{role:'assistant',content:'I cannot see it'},{role:'user',content:'ok'}],{...opt,write:()=>{}});assert.equal(e.borrows,0)});
test('in the reply loop: Dory reads the description and can look again, also without Tools',async()=>{const e=lender({answer:(j)=>/Question: How many/.test(j.messages[0].content[1].text)?'Three.':'A cat with some kittens.'}),v=V(e),{id}=v.save(PNG);
 for(const tools of [true,false]){const r=await F.go({tools,messages:[{role:'user',content:'How many kittens are there?',images:[{id,name:'k.png'}]}]},[{tool:'look_at_picture',args:{picture:1,question:'How many kittens?'}},'There are three kittens.'],{vision:v});
 assert.equal(r.error,null);assert.match(r.requests[0].messages.at(-1).content,/\[Picture 1 "k\.png", described by a separate vision model[\s\S]*A cat with some kittens\.\]\n\nHow many/);assert.equal(r.tools.at(-1).result.answer,'Three.');assert.equal(r.text,'There are three kittens.');assert.equal(r.requests[0].tools.some(t=>t.function.name==='write_pc_file'),tools)}});
test('a picture that could not be read: Dory is told',async()=>{const e=lender({failStarts:9}),v=V(e),{id}=v.save(PNG);const r=await F.go({tools:false,messages:[{role:'user',content:'',images:[{id,name:'a.png'}]}]},['I cannot see it.'],{vision:v});assert.equal(r.error,null);assert.match(r.requests[0].messages.at(-1).content,/could not be read \(out of memory\)\. Say that you cannot see it/);assert.equal(r.text,'I cannot see it.')});
test('Stop while the picture is read',async()=>{const ac=new AbortController(),e=lender(),v=V(e),{id}=v.save(Buffer.concat([PNG,Buffer.from([7])]));e.borrow=(b=>async(s,p,w)=>{ac.abort();s.throwIfAborted();return b(s,p,w)})(e.borrow);await assert.rejects(v.fill([{role:'user',content:'x',images:[{id}]}],{signal:ac.signal,write:()=>{}}),x=>x.name==='AbortError')});
test('without pictures there is no picture tool',async()=>{const r=await F.go({tools:true},['hi'],{vision:V(lender())});assert.ok(!r.requests[0].tools.some(t=>t.function.name==='look_at_picture'));assert.ok(!/picture/i.test(r.requests[0].messages[0].content.replace(/not as pictures/,'')))});
done().then(()=>process.exit(process.exitCode));
