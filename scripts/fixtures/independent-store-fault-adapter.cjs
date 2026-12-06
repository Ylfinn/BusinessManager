'use strict';
// Fault timing only: every business action, transaction and receipt is executed
// by the production adapter. No synthetic business mutation replaces it.
const fs=require('node:fs'),path=require('node:path');
const real=require('../../src/store/worker-adapter');
async function createStoreWorkerAdapter(configuration){
  const adapter=await real.createStoreWorkerAdapter(configuration);
  const directory=configuration.environment.reviewControlDirectory;
  if(!directory || !path.isAbsolute(directory))throw Error('Missing independent fault control directory');
  const controlPath=path.join(directory,'fault.json'),markerPath=path.join(directory,'fault-marker.json');
  function control(method){
    if(!fs.existsSync(controlPath))return null;
    const value=JSON.parse(fs.readFileSync(controlPath,'utf8'));
    return value.method===method?value:null;
  }
  function consume(value,request,stage){
    if(fs.existsSync(controlPath))fs.unlinkSync(controlPath);
    fs.writeFileSync(markerPath,JSON.stringify({mode:value.mode,method:request.method,operationId:request.operation?.id,stage,at:new Date().toISOString()}));
  }
  return {...adapter,async execute(request){
    const fault=control(request.method);
    if(fault?.mode==='crash-reader-refresh'){
      consume(fault,request,'read-start');process.exit(87);
    }
    let checks=0;
    const forwarded={...request,assertCurrent(){
      checks++;
      if(fault?.mode==='pause-before-commit' && checks===3){
        consume(fault,request,'after-business-before-commit');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,400);
      }
      request.assertCurrent();
    }};
    const response=await adapter.execute(forwarded);
    if(fault?.mode==='delay-after-commit' && response.committed){
      consume(fault,request,'committed-before-reply');await new Promise(resolve=>setTimeout(resolve,750));
    }
    if(fault?.mode==='crash-after-commit' && response.committed){consume(fault,request,'committed-before-exit');process.exit(86);}
    return response;
  }};
}
module.exports={createStoreWorkerAdapter};
