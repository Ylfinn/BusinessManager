const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const child=process.argv.find(arg=>arg.startsWith('--child='))?.slice(8);
if(!child) {
  for(const mode of ['fresh','legacy']) {
    const result=require('node:child_process').spawnSync(process.execPath,[__filename,'--child='+mode],{env:process.env,windowsHide:true,stdio:'inherit'});
    assert.equal(result.status,0,mode+' compatibility transition contract');
  }
  console.log('ORDER_PRICING_TRANSITION_PASS');
} else (async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-pricing-transition-'));
  const contract=require('../src/shared/update-data-contract').contractForMode('v2-compat'),resources=path.join(root,'resources');fs.mkdirSync(resources);
  fs.writeFileSync(path.join(resources,'update-data-contract.json'),JSON.stringify(contract));fs.writeFileSync(path.join(resources,'business-manager-release.json'),JSON.stringify({dataContract:contract}));
  process.resourcesPath=resources;process.env.BUSINESS_MANAGER_USER_DATA=root;process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE='1';
  delete process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES;delete process.env.BUSINESS_MANAGER_V2_RUNTIME_TEST;
  const Module=require('node:module'),original=Module._load;Module._load=function(name,...args){return name==='electron'?{app:{isPackaged:true,getPath:()=>root}}:original.call(this,name,...args);};
  const store=require('../src/store');await store.loadState(child==='legacy');
  const file=store.getSqliteStorePath(),hash=()=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),before=hash();
  await assert.rejects(store.captureMoneyMigrationSource(),{code:'MONEY_TARGET_PROGRAM_REQUIRED'});assert.equal(hash(),before);
  const backup=await store.queryBusinessBackupSnapshot();assert.equal(backup.schemaVersion,child==='legacy'?8:9);
  assert.equal(backup.snapshot.version,child==='legacy'?2:3);
  const state=await store.loadState();assert.equal(state.settings.amountFormatVersion || 1,child==='legacy'?1:2);
  assert.equal(store.runtimeDataContract.schemaVersion,18);
  // Defense at the final replacement coordinator, even for a previously saved
  // 19 candidate whose old UI could still try to resume.
  const replacement=require('../src/store/money-replacement').createMoneyReplacement({databasePath:file,taskDirectory:path.join(root,'task'),taskId:crypto.randomUUID(),
    maxSchemaVersion:18,assertQuiescent:()=>true,captureCurrent:()=>{throw Error('Must not capture or replace a too-new target');}});
  const beforeReplacement=hash();
  await assert.rejects(replacement.prepare({targetSchemaVersion:19}),{code:'MONEY_TARGET_PROGRAM_REQUIRED'});
  assert.equal(hash(),beforeReplacement);
  console.log('PRICING_TRANSITION_RETAINED',child,root);
})().catch(error=>{console.error(error.stack || error);process.exitCode=1;});
