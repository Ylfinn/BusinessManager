'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const backup = require('../src/store/business-backup'), native = require('../src/store/backup-native');
const streaming = require('../src/store/backup-stream'), codec = require('../src/store/backup-file-crypto');
const { prepareBackupFileImport } = require('../src/store/backup-file-import');
if(process.argv.includes('--native')&&!process.versions.electron) {
  const run=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,'--native'],{
    env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'
  });process.exit(run.status??1);
}
const schemaSql = fs.readFileSync(path.resolve(__dirname,'../database/schema.sql'),'utf8');
function callbacks() {
  return {
    createEmptyDatabase(file, contract) {
      const db = native.openNativeDatabase(file);
      try {
        db.run(schemaSql); require('../src/store/money-v2-schema').prepareMoneyV2Schema(db,native.sqlRows,{schemaVersion:contract.databaseSchemaVersion});
        db.run('INSERT INTO schema_migrations(version) VALUES($v)',{$v:contract.databaseSchemaVersion});
        for (const [key,value] of Object.entries({amount_format_version:'2',relational_schema_version:String(contract.databaseSchemaVersion)})) db.run('INSERT INTO app_meta(key,value) VALUES($key,$value)',{$key:key,$value:value});
      } finally { db.close(); }
    },
    replaceAiSnapshotRows(db, rows) {
      assert(!Array.isArray(rows.models));
      for (const provider of rows.providers) db.run('INSERT INTO ai_provider_profile(id,name,protocol,base_url,enabled,api_key_configured,config_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
        [provider.id,provider.name,provider.protocol,provider.baseUrl,provider.enabled?1:0,0,JSON.stringify(provider),provider.createdAt,provider.updatedAt]);
      for (const model of rows.models) db.run('INSERT INTO ai_model(provider_id,model_id,unique_id,name,capabilities_json,source,health_status,latency_ms,last_checked_at,config_json) VALUES(?,?,?,?,?,?,?,?,?,?)',
        [model.providerId,model.modelId,model.uniqueId,model.name,JSON.stringify(model.capabilities),model.source,model.healthStatus,model.latencyMs,model.lastCheckedAt,JSON.stringify(model)]);
      for (const route of rows.routes) db.run('INSERT INTO ai_task_route(task,primary_model_id,fallback_json,updated_at) VALUES(?,?,?,?)',
        [route.task,route.primaryModelId,JSON.stringify(route.fallbackModelIds),route.updatedAt]);
      for (const tool of rows.toolExecutions) db.run('INSERT INTO ai_tool_execution(id,conversation_id,message_id,tool_name,status,input_json,output_json,actor,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
        [tool.id,tool.conversationId||null,tool.messageId,tool.toolName,tool.status,JSON.stringify(tool.input),JSON.stringify(tool.output),tool.actor,tool.createdAt]);
      for (const key of ['conversations','messages','reminders','documents','generatedFiles','health']) assert.equal(rows[key].length,0,'Unexpected test fixture '+key);
    }
  };
}
function sign(value) {
  for (const module of Object.values(value.snapshot.modules)) { module.counts=Object.fromEntries(Object.entries(module.tables).map(([name,rows])=>[name,rows.length])); module.checksum=backup.checksum(module.tables); }
  const {checksum:previous,...content}=value.snapshot; value.snapshot.checksum=backup.checksum(content); return value;
}
(async () => {
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native:process.argv.includes('--native')}), store=f.store;
  const actor = {actor:'admin',actorId:1}, action=(name,value)=>store.mutateActionInDatabase(name,{...value,...actor});
  await action('desktop-sales-rep-save',{name:'Import Rep',baseSalary:'0',commissionRate:0});
  await action('desktop-customer-save',{name:'Import Buyer',salesRep:'Import Rep',returnBalance:'0',commissionBalance:'0'});
  const category=await action('desktop-goods-category-save',{name:'Import goods'});
  const goods=await action('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:'1000',stock:20});
  const order=(await store.mutateDesktopOrderCreateInDatabase({...actor,customer:'Import Buyer',items:[{goodsId:goods.id,quantity:2}]})).order;
  const pricing={order:{kind:'amount',value:'100'}}, preview=(await store.queryDatabaseDetail({...actor,module:'orderPricingPreview',businessNo:order.orderNo,pricing})).row;
  await store.mutateOrderPricingInDatabase({...actor,orderNo:order.orderNo,pricing,reason:'file validation',operationId:'backup-file-import-pricing',previewFingerprint:preview.previewFingerprint,expectedDatabaseRevision:preview.databaseRevision});
  const finance=(name,value)=>store.mutateFinanceInDatabase('desktop-finance-'+name,{...value,actorId:1,actorUsername:'admin'});
  await finance('account-save',{name:'Import cash',accountType:'cash',currency:'NGN',openingBalance:'5',openingDate:'2026-09-01'});
  const account=f.readTable('finance_account')[0], categories=await store.queryDatabaseList({module:'financeCategories',filters:{direction:'income',manualOnly:true},pageSize:100});
  await finance('transaction-post',{accountId:account.id,currency:'NGN',amount:'150',transactionType:'income',categoryId:categories.rows[0].id,occurredAt:'2026-09-15',note:'Import precision evidence'});
  const now=new Date().toISOString(), ai={providers:[{id:'import-provider',name:'Import provider',protocol:'openai-chat',baseUrl:'https://fixture.invalid/v1',enabled:true,createdAt:now,updatedAt:now}],
    models:Array.from({length:1005},(_,id)=>({providerId:'import-provider',modelId:'model-'+id,name:'模型 '+id,capabilities:['text'],source:'fixture',healthStatus:'untested',latencyMs:null,lastCheckedAt:''})),
    routes:[{task:'chat',primaryModelId:'import-provider::model-0',fallbackModelIds:[],updatedAt:now}],
    conversations:[],messages:[],toolExecutions:[{id:'standalone-tool',conversationId:'',messageId:'',toolName:'fixture-read',status:'completed',input:{test:true},output:{count:1},actor:'admin',createdAt:now}],
    reminders:[],documents:[],generatedFiles:[],health:[]};
  await store.mutateAiStore('snapshot-replace',{snapshot:ai});
  let original=await store.queryBusinessBackupSnapshot(); assert.equal(original.snapshot.ai.toolExecutions.length,1,'Unowned tools remain visible after snapshot-replace.');
  await store.importStateAndAiSnapshot(null,null,null,original.snapshot);
  original=await store.queryBusinessBackupSnapshot(); assert.equal(original.snapshot.ai.toolExecutions.length,1,'Unowned tools survive the existing restore callback.');
  const sourceDb=native.openNativeDatabase(f.file);
  try {
    const roleId=native.scalar(sourceDb,'SELECT MIN(id) FROM role');
    sourceDb.run('BEGIN');
    for(let id=0;id<1205;id++)sourceDb.run('INSERT INTO role_permission(role_id,permission_code) VALUES(?,?)',[roleId,['Case_','case-','权限_'][id%3]+id]);
    sourceDb.run('COMMIT');
  } finally { sourceDb.close(); }
  original=await store.queryBusinessBackupSnapshot();
  const sourceFile=path.join(f.root,'input.json'); await streaming.writeCanonicalFile(original,sourceFile);
  const sourceHash=native.hashFile(f.file), jsonHash=native.hashFile(sourceFile);
  let sequence=0;
  const prepare=(input,extra={})=>prepareBackupFileImport(input,{workDirectory:path.join(f.root,'preview-'+(++sequence)),callbacks:callbacks(),...extra});
  const readFile=fs.readFileSync;
  fs.readFileSync=function(file,...args){if(path.resolve(String(file)).startsWith(f.root+path.sep))throw new Error('File import must not read a complete JSON or SQLite image.');return readFile.call(this,file,...args);};
  let prepared;
  try {
    prepared=await prepare(sourceFile);
    assert.equal(prepared.information.validation,'relational-and-financial'); assert.equal(prepared.reconstructedSource,true);
    assert.equal(prepared.backup.schemaVersion,10); assert.equal(prepared.reportData.counts.orders,1); assert.equal(prepared.reportData.aiCounts.toolExecutions,1);
    assert(prepared.reportData.hasProtectedAdminRole); assert(prepared.reportData.hasEnabledSystemAdmin); assert.deepEqual(prepared.reportData.blockingErrors,[]);
    assert.equal(prepared.reportData.fragments.aiModels.complete,false); assert.deepEqual(prepared.reportData.fragments.aiModels.rows,[]);
    assert(Buffer.byteLength(JSON.stringify(prepared))<4*1024*1024); assert.equal(prepared.snapshot,undefined);
    const tables=Object.assign({},...Object.values(original.snapshot.modules).map(module=>module.tables));
    assert.equal(prepared.reportData.authorizationRelationsHash,backup.relationFingerprint(tables),'Disk merge sorting preserves localeCompare authorization fingerprints.');
    const transient=new Set(['createdAt','updatedAt','healthStatus','latencyMs','lastCheckedAt','lastError']);
    const aiConfig=Object.fromEntries(['providers','models','routes'].map(key=>[key,original.snapshot.ai[key].map(row=>Object.fromEntries(Object.entries(row).filter(([name])=>!transient.has(name)))).sort((a,b)=>backup.checksum(a).localeCompare(backup.checksum(b)))]));
    assert.equal(prepared.reportData.aiConfigurationHash,backup.checksum(aiConfig));
    assert.equal(prepared.reportData.authStateDigests.users,backup.checksum(original.snapshot.data.users));
    assert.equal(native.hashFile(f.file),sourceHash); assert.equal(native.hashFile(sourceFile),jsonHash);
    const sealed=await prepare(prepared.backup,{callbacks:{createEmptyDatabase(){throw new Error('Rebuild must be skipped.');},replaceAiSnapshotRows(){throw new Error('AI restore must be skipped.');}}});
    assert.equal(sealed.reconstructedSource,false); assert.equal(sealed.sourceDatabasePath,prepared.sourceDatabasePath);
    await assert.rejects(prepare({...prepared.backup,sourceDatabaseHash:'0'.repeat(64)}),/已改变/);
    const injectedPath=path.join(f.root,'untrusted-path-hint.json');
    await streaming.writeCanonicalFile({...original,sourceDatabasePath:f.file,sourceDatabaseHash:sourceHash},injectedPath);
    const ignoredHint=await prepare(injectedPath);assert.equal(ignoredHint.reconstructedSource,true);assert.notEqual(ignoredHint.sourceDatabasePath,f.file);
    const encrypted=path.join(f.root,'encrypted.bmbackup'); await codec.encryptBackupFile(sourceFile,encrypted,'fixture-password');
    const decoded=await prepare(encrypted,{password:'fixture-password'}); assert(decoded.encrypted); assert.equal(decoded.backup.snapshotChecksum,original.snapshot.checksum);
    await assert.rejects(prepare(encrypted,{password:'wrong-password'}),{code:'BACKUP_PASSWORD_INVALID'});
    assert(!fs.existsSync(path.join(f.root,'preview-'+sequence)),'Failed decryption removes only the isolated work directory.');
    for (const [name,change,expected] of [
      ['forged-preview',value=>{value.snapshot.data.users[0].role='forged';},/预览/],
      ['cash-step',value=>{const row=value.snapshot.modules.finance.tables.finance_transaction[0];row.amount++;const payload=JSON.parse(row.payload_json);payload.amount=row.amount;row.payload_json=JSON.stringify(payload);},/实际资金精度/],
      ['pricing-downgrade',value=>{const row=value.snapshot.modules.business.tables.sales_order[0];row.pricing_version=1;const payload=JSON.parse(row.payload_json);payload.pricingVersion=1;row.payload_json=JSON.stringify(payload);value.snapshot.data.orders[0]=payload;},/不能降级/],
      ['missing-parent',value=>{value.snapshot.modules.business.tables.sales_order_item[0].order_id=999999;},/关联|FOREIGN KEY/],
      ['invalid-ai',value=>{value.snapshot.ai.models[0].providerId='missing-provider';},/AI|关联|FOREIGN KEY/]
    ]) {
      const invalid=structuredClone(original);change(invalid);sign(invalid);const file=path.join(f.root,name+'.json');await streaming.writeCanonicalFile(invalid,file);
      await assert.rejects(prepare(file),expected,name);assert.equal(native.hashFile(f.file),sourceHash,name+' leaves the official fixture unchanged');
    }
    for (const mode of ['missing-admin','disabled-admin','missing-protected-role']) {
      const value=structuredClone(original), business=value.snapshot.modules.business.tables, adminId=Number(value.snapshot.meta.system_admin_role_id);
      if(mode==='missing-protected-role') { value.snapshot.meta.system_admin_role_id='999999';value.snapshot.data.settings.systemAdminRoleId=999999; }
      else {
        let other=business.role.find(row=>row.id!==adminId);
        if(mode==='missing-admin'&&!other) {
          const template=business.role[0],payload={...JSON.parse(template.payload_json),id:Math.max(...business.role.map(row=>row.id))+1,name:'Preview operator',code:'preview_operator',scope:'none',permissions:[]};
          other={...template,id:payload.id,name:payload.name,code:payload.code,scope:payload.scope,payload_json:JSON.stringify(payload)};
          business.role.push(other);value.snapshot.data.roles.push(payload);
        }
        for(const row of business.app_user.filter(row=>row.role_id===adminId)) {
          const payload=JSON.parse(row.payload_json);
          if(mode==='disabled-admin'){row.status='disabled';payload.status='disabled';}
          else {row.role_id=other.id;row.role=other.name;payload.roleId=other.id;payload.role=other.name;}
          row.payload_json=JSON.stringify(payload);
          value.snapshot.data.users[value.snapshot.data.users.findIndex(user=>user.id===row.id)]=payload;
        }
      }
      sign(value);const file=path.join(f.root,mode+'.json');await streaming.writeCanonicalFile(value,file);
      const blocked=await prepare(file);assert.equal(blocked.reportData.canCommit,false);assert(blocked.reportData.blockingErrors.length>0);
      assert.equal(blocked.reportData.hasEnabledSystemAdmin,false);if(mode==='missing-protected-role')assert.equal(blocked.reportData.hasProtectedAdminRole,false);
    }
    const canceled=new AbortController();
    await assert.rejects(prepare(sourceFile,{signal:canceled.signal,onProgress:value=>{if(value.phase==='restoring-backup-table')canceled.abort();}}),error=>error.name==='AbortError'||error.code==='ABORT_ERR');
    assert.equal(native.hashFile(f.file),sourceHash);
  } finally { fs.readFileSync=readFile; }
  let legacy;
  const old=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',schemaVersion:18,native:process.argv.includes('--native'),
    beforeMigration:async store=>{legacy=await store.queryBusinessBackupSnapshot();return {};}});
  const oldBackup=await old.store.queryBusinessBackupSnapshot(), oldFile=path.join(old.root,'version-9.json');await streaming.writeCanonicalFile(oldBackup,oldFile);
  const oldPreview=await prepareBackupFileImport(oldFile,{workDirectory:path.join(old.root,'v2-preview'),callbacks:callbacks()});
  assert.equal(oldPreview.backup.schemaVersion,9);assert.equal(oldPreview.backup.snapshotVersion,3);assert.equal(oldPreview.sourceSchemaVersion,18);
  const legacyFile=path.join(old.root,'version-8.json');await streaming.writeCanonicalFile(legacy,legacyFile);
  let legacyCallback=false;
  await assert.rejects(prepareBackupFileImport(legacyFile,{workDirectory:path.join(old.root,'v1-preview'),callbacks:{createEmptyDatabase(){legacyCallback=true;}}}),{code:'BACKUP_MONEY_REVIEW_REQUIRED'});
  assert.equal(legacyCallback,false,'Format 1 stays on its controlled migration path.');
  console.log('BACKUP_FILE_IMPORT_TEST_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
