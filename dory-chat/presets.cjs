'use strict';
const {createSettings}=require('./mcp-settings.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const keys=['local','primary','read'];
function presets(root=path.join(os.homedir(),'.dory-gui-ai-framework'),portable={}){
 function folder(k){
  if(!keys.includes(k))throw Error('Unknown local profile.');
  return createSettings(path.join(root,'preset-'+k),{enabled:false});
 }
 async function list(signal){
  const result=[];
  for(const id of keys){
   const profile=await folder(id).get(signal);
   if(profile)result.push({id,name:profile.name,url:profile.url,label:id==='local'?'Local Â· MSI (SG4)':id==='primary'?'Cloud Â· Private SG':'Cloud Â· Read-only',description:id==='local'?'Local MCP runs on this computer. Routed cloud tools need the internet.':id==='primary'?'Primary remote MCP gateway.':'Limited read-only cloud tools.'});
  }
  return result;
 }
 async function select(id,settings,signal){
  const cfg=await folder(id).get(signal);
  if(!cfg)throw Error('That profile is not installed.');
  return settings.importConnection(cfg,signal);
 }
 async function install(dir){
  const active=createSettings(root,{...portable,appRoot:dir});
  for(const [id,file] of [['read','profile.json'],['primary','private/mcp-connection.json']]){
   const source=path.join(dir,file);
   const stat=await fs.lstat(source).catch(e=>{if(e.code!=='ENOENT')throw e});
   if(!stat)continue;
   if(!stat.isFile()||stat.size>65536||stat.isSymbolicLink())throw Error('Invalid bundled profile.');
   const item=JSON.parse(await fs.readFile(source,'utf8'));
   let {name,url,token,authScheme}=item;
   if(id==='primary'){
    const m=/^(Basic|Bearer) ([!-~]+)$/.exec(item.headers?.Authorization||'');
    if(!m||item.schemaVersion!==1||Object.keys(item.headers).length!==1)throw Error('Unsupported private profile.');
    [,authScheme,token]=m;
   }
   if(!token||typeof url!=='string'||!url.startsWith('https://'))throw Error('Invalid bundled profile.');
   const dest=folder(id);
   if(!await dest.get())await dest.importConnection({name,url,token,authScheme});
   if(!await active.get())await select(id,active);
  }
 }
 return {list,select,install};
}
if(require.main===module)presets().install(__dirname).then(()=>console.log('Local profiles ready.')).catch(()=>{
 console.error('Private profile installation failed. Check the package and account.');process.exitCode=1;
});
module.exports={presets};


