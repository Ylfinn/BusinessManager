const fs=require('fs'),path=require('path'),os=require('os'),assert=require('assert/strict'),Module=require('module'),{spawnSync}=require('child_process');
const root=path.resolve(__dirname,'..'),native=process.argv.includes('--engine=native');
if(native&&!process.versions.electron){const child=spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:'inherit',windowsHide:true});process.exit(child.status??1);}
const dataRoot=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-release-readback-'));
process.env.BUSINESS_MANAGER_USER_DATA=dataRoot;process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES='1';process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE=native?'0':'1';
const original=Module._load;Module._load=function(name,...args){if(name==='electron')return {app:{getPath:()=>dataRoot}};return original.call(this,name,...args);};
const store=require('../src/store');let SQL,Native;
function edit(sql){const file=store.getSqliteStorePath(),db=native?new Native(file):new SQL.Database(fs.readFileSync(file));try{if(native)db.exec(sql);else{db.run(sql);fs.writeFileSync(file,db.export());}}finally{db.close();}}
function scalar(sql){const db=native?new Native(store.getSqliteStorePath(),{readonly:true}):new SQL.Database(fs.readFileSync(store.getSqliteStorePath()));try{return native?Object.values(db.prepare(sql).get()||{})[0]:db.exec(sql)[0]?.values?.[0]?.[0];}finally{db.close();}}
(async()=>{
  if(native)Native=require('../vendor/native-sqlite/node_modules/better-sqlite3');else {const folder=path.join(root,'vendor/sqljs/node_modules/sql.js/dist');SQL=await require(path.join(folder,'sql-wasm.js'))({locateFile:name=>path.join(folder,name)});}
  const state=await store.loadState();await store.saveState(state);const customer=state.customers[0],goods=state.goods.find(g=>g.stock>1);
  const identity={receiverId:'receiver-release-readback',ledgerIdentity:state.settings.mobileLedgerIdentity},actor={type:'customer',id:customer.id,name:customer.name,displayName:customer.name};
  const payload={...identity,submissionProtocol:4,customerId:customer.id,clientOrderId:'release-readback',confirmedCurrency:'NGN',confirmedTotal:goods.price,items:[{goodsId:goods.id,quantity:1,confirmedUnitPrice:goods.price}]};
  const created=await store.mutateMobileOrderCreateInDatabase(actor,payload,identity);
  assert.equal(scalar("SELECT value FROM app_meta WHERE key='app_state_snapshot_dirty'"),'1');
  let loaded=await store.loadState();assert(loaded.orders.some(o=>o.orderNo===created.order.orderNo),'Clean compatibility snapshot must not hide a newly submitted mobile order');
  assert.equal(loaded.goods.find(g=>g.id===goods.id).stock,goods.stock-1);
  // Reproduce a legacy database whose writer missed the dirty marker.
  edit("UPDATE app_meta SET value='0' WHERE key='app_state_snapshot_dirty'");
  loaded=await store.loadState();assert(loaded.orders.some(o=>o.orderNo===created.order.orderNo),'Relational authority also applies to pre-upgrade dirty-marker omissions');
  await store.saveState(loaded);
  await store.mutateMobileOrderDeleteInDatabase(actor,created.order.orderNo,identity);
  assert.equal(scalar("SELECT value FROM app_meta WHERE key='app_state_snapshot_dirty'"),'1');
  loaded=await store.loadState();assert(loaded.orders.find(o=>o.orderNo===created.order.orderNo)?.deletedAt);assert.equal(loaded.goods.find(g=>g.id===goods.id).stock,goods.stock);
  edit("DELETE FROM app_meta WHERE key='period_summary_algorithm_version'; UPDATE sales_rep_period_summary SET return_commission_base=999");
  const rawBefore=scalar('SELECT SUM(order_amount) FROM sales_order');
  const summaryCount=scalar('SELECT COUNT(*) FROM sales_rep_period_summary');assert(summaryCount>0);
  edit("CREATE TRIGGER release_rebuild_failure BEFORE INSERT ON sales_rep_period_summary BEGIN SELECT RAISE(ABORT,'release rebuild failure'); END");
  await assert.rejects(store.loadState(),error=>error.message.includes('release rebuild failure'));
  assert.equal(scalar("SELECT value FROM app_meta WHERE key='period_summary_algorithm_version'"),undefined);
  assert.equal(scalar('SELECT COUNT(*) FROM sales_rep_period_summary WHERE return_commission_base=999'),summaryCount,'A failed rebuild must roll back all derived changes');
  edit('DROP TRIGGER release_rebuild_failure');
  await store.loadState();
  assert.equal(scalar("SELECT value FROM app_meta WHERE key='period_summary_algorithm_version'"),'6','An old installed database must rebuild the earned-return derived algorithm once');
  assert.equal(scalar('SELECT COUNT(*) FROM sales_rep_period_summary WHERE return_commission_base=999'),0);
  assert.equal(scalar('SELECT SUM(order_amount) FROM sales_order'),rawBefore,'Derived migration never rewrites source amounts');
  edit('UPDATE sales_rep_period_summary SET return_commission_base=777');
  await store.loadState();
  assert.equal(scalar('SELECT COUNT(*) FROM sales_rep_period_summary WHERE return_commission_base=777'),summaryCount,'Current algorithm versions must not trigger full rebuilds on every load');
  console.log('RELEASE_READBACK_TEST_PASS '+(native?'native':'sqljs'));
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{try{fs.rmSync(dataRoot,{recursive:true,force:true});}catch{}});
