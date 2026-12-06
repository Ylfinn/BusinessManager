const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const leases=require('../src/store/database-maintenance-lease');
if(process.argv[2]==='--probe'){
  try{const lease=leases.acquireDatabaseLease(process.argv[3],{exclusive:process.argv[4]==='exclusive'});lease.close();process.exit(0);}catch(error){process.exit(error.code==='DATABASE_MAINTENANCE_BUSY'?23:1);}
}else (async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN'}),file=f.file;
  const probe=kind=>require('node:child_process').spawnSync(process.execPath,[__filename,'--probe',file,kind],{windowsHide:true,stdio:'ignore'}).status;
  const first=leases.acquireDatabaseLease(file),second=leases.acquireDatabaseLease(file);
  assert.equal(probe('shared'),0);assert.equal(probe('exclusive'),23);
  assert.throws(()=>leases.acquireDatabaseLease(file,{exclusive:true}),{code:'DATABASE_MAINTENANCE_BUSY'});
  first.close();second.close();const exclusive=leases.acquireDatabaseLease(file,{exclusive:true});
  try{
    assert(leases.ownsExclusiveLease(exclusive,file));assert.equal(probe('shared'),23);assert.equal(probe('exclusive'),23);
    await assert.rejects(f.store.queryDatabaseList({module:'goodsMaintain'}),{code:'DATABASE_MAINTENANCE_BUSY'});
    await assert.rejects(f.store.captureMoneyMigrationSource({maintenanceLease:{exclusive:true,databasePath:file}}),{code:'DATABASE_MAINTENANCE_BUSY'});
    const checkpoint=await f.store.checkpointDatabaseForShutdown({maintenanceLease:exclusive});assert.equal(checkpoint.ok,true);
    assert(exclusive.valid(),'borrowed maintenance connections must not release the exclusive lease');
  }finally{exclusive.close();}
  assert.equal(probe('exclusive'),0);await f.store.queryDatabaseList({module:'goodsMaintain'});
  assert(!leases.ownsExclusiveLease(exclusive,file));console.log('DATABASE_MAINTENANCE_LEASE_PASS',f.root);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
