'use strict';
// Preload for the app: the watcher begins a few seconds later, after all files were given an old "last read" time.
// This is the state of an app that has been open for more than an hour. Everything else is unchanged.
require('./harness.cjs');
const fs=require('node:fs'),path=require('node:path'),real=fs.watch;
fs.watch=(dir,cb)=>{setTimeout(()=>{for(const n of fs.readdirSync(dir)){const f=path.join(dir,n),s=fs.statSync(f);if(s.isFile())fs.utimesSync(f,new Date(Date.now()-7200000),s.mtime)}
 console.log(new Date().toISOString(),'[test] files were last read 2 hours ago, watcher on');setTimeout(()=>real(dir,cb),800)},6000);return {}};
