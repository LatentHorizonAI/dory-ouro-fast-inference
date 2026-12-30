'use strict';
// Runs every test of Dory Chat, one file after another: npm test
// No model is loaded, no window is opened, and nothing outside the temp folder is changed.
const {spawnSync}=require('node:child_process'),fs=require('node:fs'),path=require('node:path');
let bad=0;
for(const n of fs.readdirSync(__dirname).filter(n=>/^t_.*\.cjs$/.test(n)).sort()){
 console.log('\n== '+n);
 const r=spawnSync(process.execPath,[path.join(__dirname,n)],{stdio:'inherit',windowsHide:true,timeout:900000});
 if(r.status!==0){bad++;console.log('!! '+n+' failed')}
}
console.log(bad?'\n'+bad+' test file(s) failed.':'\nAll test files passed.');
process.exitCode=bad?1:0;
