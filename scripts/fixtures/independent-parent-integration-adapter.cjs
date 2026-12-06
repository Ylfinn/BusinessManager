'use strict';
const fs=require('node:fs'),path=require('node:path');
const {createStoreWorkerAdapter:createBackupAdapter}=require('./independent-backup-fault-adapter.cjs');
async function createStoreWorkerAdapter(configuration) {
  const real=await createBackupAdapter(configuration),root=configuration.environment.reviewControlDirectory;
  return {...real,async execute(request){
    const file=path.join(root,'read-fault.json');
    if(fs.existsSync(file)) {
      const fault=JSON.parse(fs.readFileSync(file,'utf8'));
      if(fault.method===request.method) {
        if(!fault.persistent)fs.unlinkSync(file);
        fs.writeFileSync(path.join(root,'read-fault-marker.json'),JSON.stringify({method:request.method,stage:'real-reader-crash',persistent:Boolean(fault.persistent)}));process.exit(89);
      }
    }
    return real.execute(request);
  }};
}
module.exports={createStoreWorkerAdapter};
