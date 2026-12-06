const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),Module=require('node:module');
const {spawnSync}=require('node:child_process');
const electron=require('../vendor/test-runner/node_modules/electron');
if(!process.versions.electron){const r=spawnSync(electron,[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
const mode=process.argv[2],directory=process.argv[3],point=process.argv[4],engineFlags=process.argv.includes('--sqljs')?['--sqljs']:[];
async function openStore(root){
 process.env.BUSINESS_MANAGER_USER_DATA=root;process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE=engineFlags.length?'1':'0';
 delete process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES;delete process.env.BUSINESS_MANAGER_V2_RUNTIME_TEST;
 const original=Module._load;Module._load=function(name,...args){return name==='electron'?{app:{getPath:()=>root}}:original.call(this,name,...args);};
 return require('../src/store');
}
(async()=>{
 if(mode==='fault'){
  const store=await openStore(directory);await store.loadState();
  const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,actor:'admin',actorId:1});
  await action('desktop-onboarding-start',{mode:'new'});
  await action('desktop-sales-rep-save',{name:'Restore rep',baseSalary:'0',commissionRate:0});
  await action('desktop-customer-save',{name:'Original customer',salesRep:'Restore rep',returnBalance:'0',commissionBalance:'0'});
  const source=await store.createAutomaticDatabaseBackup('audit26-source',{force:true});
  await action('desktop-customer-save',{name:'Newer customer',salesRep:'Restore rep',returnBalance:'0',commissionBalance:'0'});
  const beforeGeneration=await store.queryLedgerGeneration();
  fs.writeFileSync(path.join(directory,'expected.json'),JSON.stringify({beforeGeneration,source:source.path}));
  const primary=store.getSqliteStorePath(),rename=fs.renameSync;
  fs.renameSync=function(from,to){assert.notEqual(path.resolve(from),path.resolve(primary),'never move the primary database away before replacement');return rename.apply(this,arguments);};
  await store.restoreDatabaseFileFromBackup(source.path,{fault(stage){if(stage===point)process.exit(77);}});
  throw Error('fault point not reached: '+point);
 }
 if(mode==='reject-missing-journal'){
  const store=await openStore(directory),primary=store.getSqliteStorePath(),before=fs.readFileSync(primary);
  await assert.rejects(store.loadState(),{code:'DATABASE_MAINTENANCE_RECOVERY_REQUIRED'});
  assert.deepEqual(fs.readFileSync(primary),before,'missing recovery evidence cannot cause normalization or blank initialization');
  console.log('MISSING_RESTORE_JOURNAL_REJECTED');return;
 }
 if(mode==='reopen'){
  const store=await openStore(directory),state=await store.loadState(),expected=JSON.parse(fs.readFileSync(path.join(directory,'expected.json')));
  const committed=point==='after-database-commit';
  assert.equal(state.customers.length,committed?1:2,'interrupted restore preserves the correct side of the commit boundary');
  assert.equal(state.settings.amountFormatVersion,2);
  const records=require('../src/shared/maintenance-journal').readOperations(store.getSqliteStorePath());
  assert.equal(records.at(-1).stage,committed?'committed':'restored');
  if(committed)assert.notEqual(await store.queryLedgerGeneration(),expected.beforeGeneration);
  else assert.equal(await store.queryLedgerGeneration(),expected.beforeGeneration);
  const health=await store.databaseHealthCheck();
  assert.equal(health.integrityOk,true,JSON.stringify(health));
  assert.deepEqual(health.quickCheck,['ok']);assert.equal(health.foreignKeyViolationCount,0);
  if(!engineFlags.length)assert.equal(health.ok,true);
  console.log(JSON.stringify({point,customers:state.customers.length,stage:records.at(-1).stage,sourceBackupPreserved:fs.existsSync(records.at(-1).backupPath)}));return;
 }
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-audit26-maintenance-'));
 for(const scenario of ['after-prepared','after-candidate-install','before-database-commit','after-database-commit','missing-journal',...(process.platform==='win32'?['path-case']:[])]){
  const point=['path-case','missing-journal'].includes(scenario)?'before-database-commit':scenario;
  const dir=path.join(root,scenario);fs.mkdirSync(dir);
  const start=spawnSync(electron,[__filename,'fault',dir,point,...engineFlags],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},encoding:'utf8',windowsHide:true});
  assert.equal(start.status,77,start.stdout+start.stderr);
  if(scenario==='missing-journal'){const file=require('../src/shared/maintenance-journal').journalPath(path.join(dir,'business-manager.sqlite'));fs.renameSync(file,file+'.preserved');}
  const reopened=spawnSync(electron,[__filename,scenario==='missing-journal'?'reject-missing-journal':'reopen',scenario==='path-case'?dir.toUpperCase():dir,point,...engineFlags],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},encoding:'utf8',windowsHide:true});
  assert.equal(reopened.status,0,reopened.stdout+reopened.stderr);process.stdout.write(reopened.stdout);
 }
 const store=await openStore(path.join(root,'write-fence'));await store.loadState();
 process.env.BUSINESS_MANAGER_UPDATE_ROOT=path.join(root,'installation');fs.mkdirSync(process.env.BUSINESS_MANAGER_UPDATE_ROOT);
 const pending=path.join(process.env.BUSINESS_MANAGER_UPDATE_ROOT,'pending-update.json');fs.writeFileSync(pending,JSON.stringify({state:'healthy'}));
 for(const action of ['desktop-customer-save','desktop-goods-category-save'])await assert.rejects(store.mutateActionInDatabase(action,{name:'must not exist',actor:'admin'}),{code:'UPDATE_COMMIT_REQUIRED'});
 await assert.rejects(store.mutateAiStore('conversation-create',{id:'blocked'}),{code:'UPDATE_COMMIT_REQUIRED'});
 assert.equal((await store.queryBusinessBackupSnapshot()).snapshot.modules.business.tables.customer.length,0);
 fs.writeFileSync(pending,JSON.stringify({state:'committed'}));
 await store.mutateActionInDatabase('desktop-goods-category-save',{name:'Allowed after commit',actor:'admin'});
 delete process.env.BUSINESS_MANAGER_UPDATE_ROOT;
 const missingRoot=path.join(root,'missing');fs.mkdirSync(missingRoot);const absent=path.join(missingRoot,'business-manager.sqlite');
 fs.writeFileSync(absent,'presence fixture');require('../src/shared/maintenance-journal').recordPresence(absent);fs.unlinkSync(absent);
 assert.throws(()=>require('../src/shared/maintenance-journal').assertCanOpen(absent),{code:'DATABASE_MAINTENANCE_RECOVERY_REQUIRED'});
 console.log('AUDIT26_MAINTENANCE_PASS '+root);
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
