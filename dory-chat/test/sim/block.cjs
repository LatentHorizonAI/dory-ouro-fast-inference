'use strict';
// Preload: the worker freezes once for the number of ms written in <home>/block (stands for a PC that is short of memory).
const H=require('./harness.cjs'),fs=require('node:fs'),path=require('node:path');
if(process.env.DORY_WORKER)setInterval(()=>{const f=path.join(H.home,'block');if(!fs.existsSync(f))return;const ms=Number(fs.readFileSync(f,'utf8'));fs.unlinkSync(f);console.log(new Date().toISOString(),'[test] worker frozen for '+ms+' ms');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms)},200).unref();
