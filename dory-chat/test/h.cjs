'use strict';
const TMP=require('node:path').join(require('node:os').tmpdir(),'dory-chat-tests');require('node:fs').mkdirSync(TMP,{recursive:true});exports.TMP=TMP;process.env.DORY_SIM_DIR??=require('node:path').join(TMP,'sim');process.env.DORY_HISTORY_DIR??=require('node:path').join(TMP,'history');
// Tiny test runner. Usage: const {test,done}=require('./h.cjs')
// A port that is free right now, so tests never meet another program.
exports.freePort=()=>new Promise((ok,no)=>{const s=require('node:net').createServer();s.once('error',no);s.listen(0,'127.0.0.1',()=>{const {port}=s.address();s.close(()=>ok(port))})});
const only=process.argv[2];const list=[];
exports.test=(name,fn)=>list.push([name,fn]);
exports.done=async()=>{let bad=0,ok=0;for(const [name,fn]of list){if(only&&!name.includes(only))continue;const t=Date.now();
  try{await fn();ok++;console.log('ok   '+name+'  ('+(Date.now()-t)+' ms)')}catch(e){bad++;console.log('FAIL '+name+'\n     '+String(e&&e.stack||e).split('\n').slice(0,12).join('\n     '))}}
  console.log(`\n${ok} passed, ${bad} failed`);process.exitCode=bad?1:0};
