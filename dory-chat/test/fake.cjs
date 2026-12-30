'use strict';
// A scripted engine and scripted tools, so the reply loop can be tested without a model or a desktop.
const fs=require('node:fs'),path=require('node:path');
const APP=path.resolve(__dirname,process.env.DORY_APP||'..');
const agent=require(APP+'/agent.cjs'),pc=require(APP+'/pc-tools.cjs'),desk=require(APP+'/computer-tools.cjs'),ctxm=require(APP+'/context.cjs');
const err=(code,msg='x')=>Object.assign(Error(msg),{code});
function engine(script,{perToken=0,exact=true,ctx=8192}={}){
 const e={requests:[],held:0,released:0,maxHeld:0};let i=0;
 e.hold=()=>{e.held++;e.maxHeld=Math.max(e.maxHeld,e.held-e.released);let done=false;return()=>{if(!done){done=true;e.released++}}};
 e.count=async q=>exact?Math.ceil(JSON.stringify(q.messages).length/3.2)+(q.tools?Math.ceil(JSON.stringify(q.tools).length/3.4):0):null;
 e.stream=async(request,signal,on,o,write)=>{
  e.requests.push(JSON.parse(JSON.stringify(request)));
  const n=i++;let t=typeof script==='function'?script(request,n,e):script[n];
  if(t===undefined)throw Error('script ended at turn '+n+' '+JSON.stringify(request.messages.slice(-2)).slice(0,900));
  if(e.requests.length>400)throw Error('too many turns');
  if(typeof t==='string')t={text:t};
  signal.throwIfAborted();
  if(t.error&&!t.text&&!t.raw&&!t.reason)throw t.error;
  on({progress:{total:100,processed:100,cache:0}});
  const bits=(s,f)=>{const size=t.size||17;for(let k=0;k<s.length;k+=size)f(s.slice(k,k+size))};
  if(t.reason)bits(t.reason,s=>on({delta:{reasoning_content:s}}));
  if(t.text)bits(t.text,s=>on({delta:{content:s}}));
  const calls=t.calls||(t.tool?[t]:[]);
  calls.forEach((c,index)=>{on({delta:{tool_calls:[{index,id:'x',function:{name:c.tool,arguments:''}}]}});bits(c.raw??JSON.stringify(c.args??{}),s=>on({delta:{tool_calls:[{index,function:{arguments:s}}]}}))});
  if(t.error)throw t.error;
  if(t.finish!==null)on({delta:{},finish_reason:t.finish||(calls.length?'tool_calls':'stop'),tokenCount:t.tokens||5});
  on({usage:{prompt_tokens:100,completion_tokens:t.tokens||5}});
 };
 return e;
}
function tools(answers={}){
 const real=pc.withHost(desk.createComputer({runNative:async()=>({ok:true})})),ran=[];
 return Object.assign({},real,{ran,execute:async(n,a,o)=>{ran.push([n,a,o]);const f=answers[n];if(typeof f==='function')return f(a,o,ran.filter(r=>r[0]===n).length);if(f!==undefined)return f;return {ok:true,fake:true}}});
}
async function go(q,script,{answers,settings,signal,engineOptions,vision,clock}={}){
 const events=[],e=Array.isArray(script)||typeof script==='function'?engine(script,engineOptions):script,c=tools(answers);
 let error=null;const ac=new AbortController();
 const messages=q.messages||[{role:'user',content:q.say||'do it'}];
 try{await agent.run({tools:true,think:false,ctx:8192,...q,messages},{signal:signal||ac.signal,write:x=>events.push(JSON.parse(JSON.stringify(x))),workspace:path.join(require('./h.cjs').TMP,'tmp-ws'),settings:settings||{},engine:e,computer:c,vision,...(clock?{clock}:{})})}catch(x){error=x}
 let text='';for(const x of events){if(x.text)text+=x.text;if(x.trim)text=text.slice(0,text.length-x.trim)}
 return {events,error,text,requests:e.requests,engine:e,ran:c.ran,done:events.find(x=>x.done),notices:events.filter(x=>x.notice).map(x=>x.notice),
  tools:events.filter(x=>x.tool&&x.tool.status!=='writing').map(x=>x.tool),memory:events.filter(x=>x.memory).map(x=>x.memory),
  results:e.requests.length?e.requests.at(-1).messages.filter(m=>m.role==='tool').map(m=>m.content):[],last:e.requests.at(-1)};
}
module.exports={APP,agent,ctxm,pc,desk,engine,tools,go,err};
