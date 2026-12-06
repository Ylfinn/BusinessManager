'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),Module=require('node:module'),assert=require('node:assert/strict');
function repositoryRoot(){let root=__dirname;while(!fs.existsSync(path.join(root,'src/store.js'))){const parent=path.dirname(root);if(parent===root)throw Error('Repository not found');root=parent;}return root;}
module.exports.createStoreWorkerAdapter=async options=>{
  const root=repositoryRoot(),adapterFile=path.join(root,'src/store/worker-adapter.js'),storeFile=path.join(root,'src/store.js');
  const selected=options.environment.reviewStoreSourcePath || storeFile;
  const bytes=fs.readFileSync(selected),storeSha256=crypto.createHash('sha256').update(bytes).digest('hex');
  let store;
  const compiler=new Module(adapterFile,module);compiler.filename=adapterFile;compiler.paths=Module._nodeModulePaths(path.dirname(adapterFile));
  const actualRequire=Module.createRequire(adapterFile);
  compiler.require=request=>{
    if(request!=='../store')return actualRequire(request);
    if(store)return store.exports;
    store=new Module(storeFile,module);store.filename=storeFile;store.paths=Module._nodeModulePaths(path.dirname(storeFile));
    const probe='\nmodule.exports.__returnCreditNativeObservation=()=>{const status=require("./store/sqlite-driver").nativeDriverStatus();const primary=require(getNativeSqliteModulePath());const handle=persistentWorkerSqlite?.db?.native;return {...status,connectionIsPrimary:Boolean(handle && handle instanceof primary),connectionType:handle?.constructor?.name || ""};};\n';
    store._compile(bytes.toString('utf8')+probe,storeFile);return store.exports;
  };
  compiler._compile(fs.readFileSync(adapterFile,'utf8'),adapterFile);
  const adapter=await compiler.exports.createStoreWorkerAdapter(options);
  const observation=()=>{const status=store.exports.__returnCreditNativeObservation();assert.equal(status.driver,'better-sqlite3','The business connection must use better-sqlite3');assert.equal(status.primaryAvailable,true);assert.equal(status.connectionIsPrimary,true,'A reported native label cannot substitute for the actual primary connection');return {...status,role:options.role,storeSha256};};
  const initialize=adapter.initialize.bind(adapter);
  adapter.initialize=async()=>{const identity=await initialize();observation();return identity;};
  const execute=adapter.execute.bind(adapter);
  adapter.execute=async request=>{const result=await execute(request);const driver=observation();if(request.method==='queryRuntimeIdentity')result.result={...result.result,__returnCreditNativeObservation:driver};return result;};
  return adapter;
};
