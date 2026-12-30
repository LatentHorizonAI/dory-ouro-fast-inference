'use strict';
// Preload: in the supervisor only, the pause of 1000 ms between two "is Dory idle?" questions takes 2 ms. Nothing else is changed.
require('./harness.cjs');
if(!process.env.DORY_WORKER){const real=global.setTimeout;global.setTimeout=(f,ms,...a)=>real(f,ms===1000?2:ms,...a);
 const http=require('node:http'),req=http.request;let n=0;http.request=(o,cb)=>{if(o.path==='/alive')n++;return req(o,cb)};
 const log=console.log;console.log=(...a)=>log(...a,/worker exited|restart wanted/.test(a.join(' '))?'(asked "idle?" '+n+' times)':'')}
