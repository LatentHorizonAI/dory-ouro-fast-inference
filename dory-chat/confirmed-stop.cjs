'use strict';
// Internal helper: caller retains its worker record and shared lease until this
// resolves. It accepts the already-owned ChildProcess handle, never an arbitrary PID.
const {setTimeout:sleep}=require('node:timers/promises');
function hasExited(child){
 return Boolean(child&&(Number.isInteger(child.exitCode)||(typeof child.signalCode==='string'&&child.signalCode.length)));
}
// A busy or full PC can take long to close a program that uses several GB. Waiting is better than failing the message.
async function confirmedStop(worker,{timeoutMs=60000,now=Date.now,delay=sleep}={}){
 if(!worker?.child||typeof worker.child.kill!=='function')throw Error('Missing owned model process handle; ownership has been retained.');
 if(!Number.isFinite(timeoutMs)||timeoutMs<0||timeoutMs>120000)throw Error('Invalid model stop deadline.');
 if(worker.stopPromise)return worker.stopPromise;
 const child=worker.child;
 worker.stopPromise=(async()=>{
  worker.stopState='stopping';
  let requestFailed=false;
  if(!hasExited(child)){
   try{requestFailed=child.kill()===false}catch{requestFailed=true}
  }
  const deadline=now()+timeoutMs;
  while(!hasExited(child)&&now()<deadline)await delay(Math.min(100,Math.max(1,deadline-now())));
  if(!hasExited(child)){
   worker.stopState='stop_failed';
   worker.stopFailure='The owned model process has not exited. Its ownership and shared model lock are retained; another default model cannot start.'+(requestFailed?' The stop request failed.':'');
   throw Error(worker.stopFailure);
  }
  worker.stopState='stopped';worker.stopFailure=null;
  return {confirmed:true,pid:child.pid??null,exitCode:child.exitCode,signalCode:child.signalCode};
 })();
 try{return await worker.stopPromise}finally{worker.stopPromise=undefined}
}
module.exports={confirmedStop,hasExited};
