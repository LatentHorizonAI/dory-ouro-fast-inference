'use strict';
// Reads the start/exit log and says how many engine processes ever ran at the same time.
module.exports=lines=>{let now=new Set(),max=0,starts=0;for(const l of lines){const [,pid,what]=l.split(' ');if(what==='SPAWN'){now.add(pid);starts++;max=Math.max(max,now.size)}if(what==='EXIT')now.delete(pid)}return {starts,mostAtOnce:max,stillRunning:now.size}};
