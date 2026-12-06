const { workerData, parentPort } = require("worker_threads");
const Module = require("module");
const originalLoad = Module._load;
Module._load = function(request,parent,isMain) {
  if (request === "electron") return { app: { getPath: () => workerData.directory } };
  return originalLoad.call(this,request,parent,isMain);
};
(async()=>{
  const store=require("../store");
  // The parent created an exclusive empty workspace for a legacy JSON import.
  // Force only that workspace to the legacy seed format; normal first launch
  // must still create V2. No renderer-controlled runtime bypass is added.
  if(require('node:fs').existsSync(store.getSqliteStorePath()))throw new Error('隔离恢复工作库必须为空。');
  await store.loadState(true);
  await store.importStateAndAiSnapshot(workerData.state,workerData.ai,workerData.finance,workerData.fullSnapshot);
  const health=await store.databaseHealthCheck();
  const counts=await store.relationalTableCounts();
  const source=workerData.captureMoneySource?await store.captureMoneyMigrationSource():null;
  parentPort.postMessage({ok:true,databasePath:store.getSqliteStorePath(),counts,health,...(source?{source}:{})});
})().catch((error)=>parentPort.postMessage({ok:false,message:error.message || String(error),code:error.code || "ISOLATED_RESTORE_FAILED"}));
