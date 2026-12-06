'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),Module=require('node:module');
const backup=require('../src/store/business-backup'),native=require('../src/store/backup-native'),stream=require('../src/store/backup-stream');
const codec=require('../src/store/backup-file-crypto'),{createMoneyMigrationTasks}=require('../src/store/money-migration-tasks');
if(process.argv.includes('--native')&&!process.versions.electron) {
  const run=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,'--native'],{
    env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'
  });process.exit(run.status??1);
}

function sign(value) {
  for(const module of Object.values(value.snapshot.modules)) {
    module.counts=Object.fromEntries(Object.entries(module.tables).map(([table,rows])=>[table,rows.length]));
    module.checksum=backup.checksum(module.tables);
  }
  const {checksum:previous,...content}=value.snapshot;value.snapshot.checksum=backup.checksum(content);return value;
}
function archivedAi(asOf) {
  const expiresAt=new Date(Date.parse(asOf)+30*86400000).toISOString();
  return {
    providers:[{id:'legacy-provider',name:'旧备份供应商',protocol:'openai-chat',baseUrl:'https://fixture.invalid/v1',enabled:true,createdAt:asOf,updatedAt:asOf}],
    models:[{providerId:'legacy-provider',modelId:'legacy-model',uniqueId:'legacy-provider::legacy-model',name:'旧备份模型',capabilities:['text'],source:'fixture',healthStatus:'untested',latencyMs:null,lastCheckedAt:''}],
    routes:[{task:'chat',primaryModelId:'legacy-provider::legacy-model',fallbackModelIds:[],updatedAt:asOf}],
    conversations:[{id:'legacy-conversation',title:'当时有效的会话',pinned:false,createdBy:'admin',createdAt:asOf,updatedAt:asOf,expiresAt}],
    messages:[{id:'legacy-message',conversationId:'legacy-conversation',role:'user',content:{text:'保留历史原文'},providerId:'legacy-provider',modelId:'legacy-model',createdAt:asOf}],
    toolExecutions:[{id:'legacy-tool',conversationId:'legacy-conversation',messageId:'legacy-message',toolName:'fixture',status:'completed',input:{id:1},output:{value:2},actor:'admin',createdAt:asOf},
      {id:'legacy-standalone-tool',conversationId:'',messageId:'',toolName:'fixture-standalone',status:'completed',input:{},output:{},actor:'admin',createdAt:asOf}],
    reminders:[{id:'legacy-reminder',fingerprint:'legacy-fingerprint',type:'fixture',severity:'info',status:'resolved',entityType:'order',entityId:'1',title:'历史提醒',message:'旧提醒原文',target:{id:1},period:'',detectedAt:asOf,lastSeenAt:asOf,resolvedAt:asOf}],
    documents:[{id:'legacy-document',fileName:'历史清单.txt',fileHash:'a'.repeat(64),fileType:'text',status:'completed',result:{rows:1},createdBy:'admin',createdAt:asOf,updatedAt:asOf,expiresAt}],
    generatedFiles:[{id:'legacy-generated',type:'fixture',filePath:'',period:'',metadata:{label:'历史生成记录'},createdBy:'admin',createdAt:asOf}],
    health:[{id:'legacy-health',providerId:'legacy-provider',modelId:'legacy-model',checkType:'fixture',status:'ok',latencyMs:1,result:{ok:true},checkedAt:asOf}]
  };
}

(async()=>{
  let original;
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native:process.argv.includes('--native'),beforeMigration:async store=>{
    const act=(name,value)=>store.mutateActionInDatabase(name,{...value,actor:'admin'});
    await act('desktop-sales-rep-save',{name:'Legacy import rep',baseSalary:120,commissionRate:0});
    await act('desktop-customer-save',{name:'Legacy import buyer',salesRep:'Legacy import rep',returnBalance:0,commissionBalance:0});
    const category=await act('desktop-goods-category-save',{name:'Legacy import goods'});
    const goods=await act('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:12,stock:10});
    const order=(await store.mutateDesktopOrderCreateInDatabase({customer:'Legacy import buyer',items:[{goodsId:goods.id,quantity:2}],actor:'admin'})).order;
    await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:12,collection:true,actor:'admin'});
    original=await store.queryBusinessBackupSnapshot();return {currencyResolutions:{'sales_rep_salary_history:1':'USD'}};
  }});
  const asOf=new Date(Date.now()-180*86400000).toISOString();
  delete original.snapshot.aiAsOf;original.exportedAt=asOf;original.snapshot.ai=archivedAi(asOf);sign(original);
  const inputs=new Map();
  for(const version of [7,8]) {
    const value=structuredClone(original);value.schemaVersion=version;value.snapshot.version=version-6;
    if(version===7) {
      delete value.snapshot.amountFormatVersion;
      for(const table of ['customer_return_account_state','customer_return_account']) delete value.snapshot.modules.business.tables[table];
      for(const key of ['mobileLedgerIdentity','ledgerGeneration','businessNoCounters','databaseSchemaVersion','orderPricingVersion']) delete value.snapshot.data.settings[key];
    }
    sign(value);const file=path.join(f.root,'legacy-full-'+version+'.json');await stream.writeCanonicalFile(value,file);inputs.set(version,{value,file,hash:native.hashFile(file)});
  }
  const encrypted=path.join(f.root,'legacy-full-encrypted.bmbackup');await codec.encryptBackupFile(inputs.get(8).file,encrypted,'legacy-fixture-password');
  const rawFile=path.join(f.root,'legacy-data.json');await stream.writeCanonicalFile({schemaVersion:6,data:original.snapshot.data},rawFile);
  const targetHash=native.hashFile(f.file),targetIdentity=await f.store.queryRuntimeIdentity();
  const prepare=(file,extra={})=>f.store.prepareBusinessBackupFile({path:file,allowLegacyFull:true,...extra});
  const read=fs.readFileSync,load=Module._load;let preparedSource;
  fs.readFileSync=function(file,...args){const value=String(file);if(/\.sqlite(?:$|[.-])/.test(path.basename(value))||inputs.has(value)||/legacy-full|legacy-data/.test(path.basename(value)))throw new Error('Legacy file import must not read complete business files.');return read.call(this,file,...args);};
  Module._load=function(request,...args){if(String(request).includes('sqljs/node_modules/sql.js'))throw new Error('Legacy file import must not instantiate SQL.js.');return load.call(this,request,...args);};
  try {
    for(const [version,input] of inputs) {
      await assert.rejects(f.store.prepareBusinessBackupFile({path:input.file}),{code:'BACKUP_MONEY_REVIEW_REQUIRED'});
      await assert.rejects(f.store.prepareBusinessBackupFile({path:input.file,allowLegacyFull:'true'}),{code:'BACKUP_MONEY_REVIEW_REQUIRED'});
      const result=await prepare(input.file);
      assert.equal(result.kind,'prepared-business-backup-file');assert.equal(result.sourceSchemaVersion,17);assert.equal(result.sourceAmountFormatVersion,1);
      assert.equal(result.backup.schemaVersion,version);assert.equal(result.backup.snapshotVersion,version-6);assert.equal(result.backup.aiAsOf,asOf);
      assert.equal(result.information.validation,'relational-and-financial');assert.equal(result.sourceRevision,0);assert(result.ledgerGeneration);
      assert.notEqual(result.ledgerGeneration,original.snapshot.data.settings.ledgerGeneration);assert.notEqual(result.ledgerGeneration,targetIdentity.generation);
      assert.equal(result.reportData.aiCounts.conversations,1);assert.equal(result.reportData.aiCounts.messages,1);assert.equal(result.reportData.aiCounts.toolExecutions,2);
      assert(result.reportData.canCommit);assert.equal(result.snapshot,undefined);assert.equal(result.sourceDatabaseBytes,undefined);assert(Buffer.byteLength(JSON.stringify(result))<4*1024*1024);
      const db=native.openImmutableDatabase(result.sourceDatabasePath);
      try {
        assert.equal(native.scalar(db,'SELECT MAX(version) FROM schema_migrations'),17);
        assert.equal(native.scalar(db,'SELECT order_amount FROM sales_order'),24);assert.equal(native.scalar(db,'SELECT amount FROM order_payment'),12);
        assert.equal(native.scalar(db,"SELECT value FROM app_meta WHERE key='ledger_generation'"),result.ledgerGeneration);
        assert.equal(native.scalar(db,'SELECT expires_at FROM ai_conversation'),original.snapshot.ai.conversations[0].expiresAt);
        assert.equal(native.scalar(db,'SELECT COUNT(*) FROM ai_message'),1);assert.equal(native.scalar(db,'SELECT COUNT(*) FROM ai_document_job'),1);
        if(version===7)for(const table of ['customer_return_account_state','customer_return_account'])assert.equal(native.scalar(db,'SELECT COUNT(*) FROM '+table),0);
      } finally { db.close(); }
      const reused=await f.store.prepareBusinessBackupFile({backup:result.backup,allowLegacyFull:true});
      assert.equal(reused.reconstructedSource,false);assert.equal(reused.ledgerGeneration,result.ledgerGeneration);f.store.disposeBusinessBackupWork(reused);
      assert.equal(native.hashFile(input.file),input.hash);
      if(version===7)preparedSource=result;else f.store.disposeBusinessBackupWork(result);
    }
    const decrypted=await prepare(encrypted,{password:'legacy-fixture-password'});assert(decrypted.encrypted);assert.equal(decrypted.backup.aiAsOf,asOf);f.store.disposeBusinessBackupWork(decrypted);
    await assert.rejects(prepare(rawFile),{code:'BACKUP_LEGACY_JSON_COMPATIBILITY_REQUIRED'});
    for(const [name,mutate,pattern] of [
      ['numeric-string',value=>{value.snapshot.modules.business.tables.goods[0].price='12';},/数值类型/],
      ['forged-settings',value=>{value.snapshot.data.settings.importedBusinessFlag='forged';},/规范化预览/],
      ['forged-counters',value=>{value.snapshot.data.settings.businessNoCounters={'SO:20200101':999};},/规范化预览/],
      ['forged-timezone',value=>{value.snapshot.data.settings.commissionBusinessTimeZone='Asia/Shanghai';},/业务时区/],
      ['invalid-export-time',value=>{value.exportedAt='not-a-date';},/快照时间/],
      ['future-export-time',value=>{value.exportedAt=new Date(Date.now()+86400000).toISOString();},/快照时间/]
    ]) {
      const invalid=structuredClone(original);mutate(invalid);sign(invalid);const file=path.join(f.root,'legacy-full-'+name+'.json');await stream.writeCanonicalFile(invalid,file);
      await assert.rejects(prepare(file),pattern,name);
    }
    assert.equal(native.hashFile(f.file),targetHash,'Every preview leaves the destination ledger untouched.');
    const tasks=createMoneyMigrationTasks(path.join(f.root,'legacy-import-tasks')),assertContext=()=>{};
    let task=await tasks.create(preparedSource,{actorId:1,assertContext,restoreTarget:{revision:targetIdentity.revision,generation:targetIdentity.generation,fileName:'legacy-full-7.json'}});
    assert.equal(task.sourceSchemaVersion,17);assert.equal(task.targetSchemaVersion,19);
    const resolutions=Object.fromEntries(task.issues.filter(issue=>issue.code==='MONEY_CURRENCY_REVIEW_REQUIRED').map(issue=>[issue.resolutionKey,'USD']));
    if(Object.keys(resolutions).length)task=await tasks.saveResolutions(task.taskId,{taskRevision:task.taskRevision,resolutions,assertContext});
    assert(task.canConvert,JSON.stringify(task.issues));task=await tasks.build(task.taskId,{taskRevision:task.taskRevision,assertContext});assert(task.candidateReady);
    const restored=await tasks.restoreSnapshot(task.taskId,{taskRevision:task.taskRevision,assertContext});
    assert.equal(restored.backup.schemaVersion,10);assert.equal(restored.backup.aiAsOf,asOf);assert.equal(restored.record.purpose,'backup-restore');
    const candidate=await f.store.prepareBusinessBackupFile({backup:restored.backup});
    assert.equal(candidate.sourceAmountFormatVersion,2);assert.equal(candidate.sourceSchemaVersion,19);assert.equal(candidate.reportData.aiCounts.conversations,1);
    const db=native.openImmutableDatabase(candidate.sourceDatabasePath);
    try {assert.equal(native.scalar(db,'SELECT order_amount FROM sales_order'),2400);assert.equal(native.scalar(db,'SELECT amount FROM order_payment'),1200);assert.equal(native.scalar(db,'SELECT expires_at FROM ai_conversation'),original.snapshot.ai.conversations[0].expiresAt);}
    finally {db.close();}
    f.store.disposeBusinessBackupWork(candidate);assert.equal(native.hashFile(f.file),targetHash);
  } finally {fs.readFileSync=read;Module._load=load;if(preparedSource)f.store.disposeBusinessBackupWork(preparedSource);}
  console.log('BACKUP_LEGACY_FILE_IMPORT_TEST_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
