'use strict';
// Fault injection after the real maintenance transaction has returned. The
// production worker still authorizes, imports, records its receipt and commits.
const fs=require('node:fs'),path=require('node:path'),{parentPort,workerData}=require('node:worker_threads');
const root=process.env.BUSINESS_MANAGER_PARENT_REVIEW_ROOT,control=path.join(root,'maintenance-fault.json');
let fault=null;
if(fs.existsSync(control)) {const value=JSON.parse(fs.readFileSync(control,'utf8'));if(value.method===workerData.method){fault=value;fs.unlinkSync(control);}}
const original=parentPort.postMessage.bind(parentPort);
parentPort.postMessage=function(message,...args) {
  if(fault?.mode==='lose-after-commit'&&message?.type==='result') {
    fs.writeFileSync(path.join(root,'maintenance-fault-marker.json'),JSON.stringify({mode:fault.mode,stage:'real-commit-before-reply',operation:workerData.operation,result:message.value}));
    process.exit(87);
  }
  if(fault?.mode==='pause-before-replace'&&message?.type==='before-replace') {
    fs.writeFileSync(path.join(root,'maintenance-fault-marker.json'),JSON.stringify({mode:fault.mode,stage:'before-real-replacement',operation:workerData.operation}));
    setTimeout(()=>original(message,...args),1200);return;
  }
  return original(message,...args);
};
require('../../src/store/maintenance-worker');
