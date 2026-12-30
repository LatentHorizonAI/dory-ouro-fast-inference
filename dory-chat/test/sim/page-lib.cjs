'use strict';
// Runs the real chat.js and pictures.js in a small stand-in for a browser window. Several windows can share one localStorage.
const vm=require('node:vm'),fs=require('node:fs'),path=require('node:path'),APP=path.resolve(process.env.DORY_APP||path.join(__dirname,'../..'));
const wait=ms=>new Promise(r=>setTimeout(r,ms));
// room: how many characters fit, as in a real browser, which keeps about 5 MB.
function storage(room=Infinity){const m=new Map(),used=k=>[...m].reduce((n,[a,b])=>a===k?n:n+a.length+b.length,0);return {getItem:k=>m.has(k)?m.get(k):null,setItem:(k,v)=>{if(room<Infinity&&used(k)+k.length+String(v).length>room)throw Error('QuotaExceededError');m.set(k,String(v))},removeItem:k=>{m.delete(k)},map:m}}
// A request that the page gives up ends at once, before the answer and in the middle of it.
const aborted=()=>new DOMException('The operation was aborted.','AbortError');
function abortable(body,signal){const r=new Response(body).body.getReader();return new ReadableStream({start(c){signal?.addEventListener('abort',()=>{try{c.error(aborted())}catch{}r.cancel().catch(()=>{})},{once:true})},async pull(c){try{const {value,done}=await r.read();if(done)c.close();else c.enqueue(value)}catch{}}})}
const textIn=e=>typeof e==='string'?e:[e?.textContent||'',...(e?.children||[]).map(textIn)].filter(Boolean).join('\n');
function el(tag='div'){const cls=new Set(),listeners={};const e={tagName:tag,children:[],style:{},dataset:{},hidden:false,disabled:false,checked:false,value:'',textContent:'',scrollHeight:0,scrollTop:0,clientHeight:0,selectedOptions:[{text:'2 loops'}],options:[],
 get className(){return [...cls].join(' ')},set className(v){cls.clear();for(const c of String(v).split(/\s+/).filter(Boolean))cls.add(c)},
 classList:{toggle:(c,on)=>{const want=on===undefined?!cls.has(c):!!on;want?cls.add(c):cls.delete(c);return want},contains:c=>cls.has(c),add:c=>cls.add(c),remove:c=>cls.delete(c)},
 append(...x){e.children.push(...x)},prepend(...x){e.children.unshift(...x)},replaceChildren(...x){e.children=[...x]},remove(){},setAttribute(){},removeAttribute(){},getAttribute(){return null},
 before(){},after(){},firstChild:{},previousElementSibling:null,insertBefore(){},addEventListener:(n,f)=>{(listeners[n]??=[]).push(f)},dispatchEvent(){},focus(){},click(){e.onclick?.({})},querySelector:()=>el(),querySelectorAll:()=>[],closest:()=>null,setRangeText(){},showModal(){e.open=true},close(){e.open=false},open:false};return e}
// Each window writes through its own door, so that the others get a storage event, as in a real browser.
function door(shared,self){shared.windows??=[];shared.windows.push(self);return {getItem:shared.getItem,removeItem:shared.removeItem,setItem:(k,v)=>{const old=shared.getItem(k);shared.setItem(k,v);if(old===String(v)||shared.quiet)return;for(const w of shared.windows)if(w!==self&&w.open)setTimeout(()=>{if(w.open)for(const f of w.listeners.storage||[])f({key:k,oldValue:old,newValue:String(v)})},2)}}}
function openWindow(name,shared,answer,{files=['pictures.js','chat.js'],history=null,session=storage()}={}){
 const self={open:true,listeners:null},requests=[],pending=new Set(),localStorage=door(shared,self);
 const ids=new Map(),winListeners={};self.listeners=winListeners;
 const byId=id=>{if(!ids.has(id)){const e=el();e.id=id;if(id==='model')e.value='q4';if(id==='loops')e.value='2';if(id==='ctx')e.value='32768';if(id==='overflow')e.value='summary';if(id==='keepWarm')e.checked=true;ids.set(id,e)}return ids.get(id)};
 const document={getElementById:byId,createElement:t=>el(t),createTextNode:t=>({textContent:t}),createDocumentFragment:()=>el(),createTreeWalker:()=>({nextNode:()=>null}),activeElement:null,querySelector:()=>({content:'k'}),querySelectorAll:()=>[],body:el('body'),addEventListener(){},visibilityState:'visible'};
 const fetch=async(url,o={})=>{const u=String(url);requests.push({url:u,body:o.body,signal:o.signal});
  if(u.includes('mcp/'))return Response.json({configured:false,connected:false,url:'',name:'',tools:[],authentication:'None',hasToken:false});
  if(u.includes('precontext/default'))return Response.json({defaultText:'You are Dory. Tools are switched off.',chars:37,estTokens:10});
  if(u.includes('sizes'))return Response.json([]);
  if(u.includes('history/')){if(!history)return new Response('',{status:404});try{return Response.json(await history.handle(u.startsWith('/')?u:'/'+u,JSON.parse(o.body)))}catch(e){return Response.json({error:e.message},{status:e.status||400})}}
  if(u.includes('workers'))return Response.json({count:1});
  if(u.includes('alive'))return new Response('ok');
  if(u.endsWith('/chat')){const x=answer(JSON.parse(o.body));return new Promise((ok,no)=>{if(o.signal?.aborted)return no(aborted());o.signal?.addEventListener('abort',()=>no(aborted()),{once:true});pending.add(()=>no(new TypeError('Failed to fetch')));Promise.resolve(x).then(x=>ok(new Response(abortable(Array.isArray(x)?x.map(x=>JSON.stringify(x)+'\n').join(''):x,o.signal))),no)})}
  return Response.json({})};
 const c={console,document,localStorage,sessionStorage:session,DOMException,fetch,crypto,performance,AbortController,AbortSignal,TextDecoderStream,TextDecoder,TextEncoder,Response,ReadableStream,URL,Blob,File,structuredClone,innerWidth:1200,location:{reload(){}},navigator:{clipboard:{}},confirm:()=>true,
  setTimeout,clearTimeout,setInterval:(f,ms)=>{const t=setInterval(f,ms);t.unref();return t},clearInterval,requestAnimationFrame:f=>setTimeout(f,0),matchMedia:()=>({addEventListener(){},matches:false}),addEventListener:(n,f)=>{(winListeners[n]??=[]).push(f)}};
 c.NodeFilter={SHOW_TEXT:4};c.Event=class{};c.location.port='18473';c.location.hash='';c.window=c;c.globalThis=c;vm.createContext(c);
 for(const f of files)vm.runInContext(fs.readFileSync(path.join(APP,f),'utf8'),c,{filename:f});
 return {name,ctx:c,ids:byId,requests,shownText:()=>textIn(byId('messages')),titles:()=>byId('history').children.map(r=>r.children?.[0]?.textContent).filter(Boolean),activity:()=>byId('activity').textContent,
  send:async t=>{byId('prompt').value=t;await byId('send').onclick()},newChat:()=>byId('new').onclick(),
  storageEvent:()=>{for(const f of winListeners.storage||[])f({key:'dory.v1'});return (winListeners.storage||[]).length},closeWindow:()=>{for(const f of winListeners.pagehide||[])f({});for(const f of pending)f();self.open=false},
  open:n=>byId('history').children[n].children[0].onclick(),remove:n=>byId('history').children[n].children[1].onclick(),shown:()=>byId('messages').children.length,eval:x=>vm.runInContext(x,c)};
}
module.exports={openWindow,storage,wait,APP};
