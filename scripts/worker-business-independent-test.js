'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(result.status??1);}
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES='1';process.env.BUSINESS_MANAGER_NEW_LEDGER_V2='1';process.env.BUSINESS_MANAGER_DISABLE_AI_AUTOMATION='1';
if(process.argv.includes('--builtin'))process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE='1';
const {DatabaseSync}=require('node:sqlite'),{createStoreWorkerPool}=require('../src/store/worker-pool'),{contractForMode}=require('../src/shared/update-data-contract');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-worker-independent-')),dataRoot=path.join(root,'data'),file=path.join(dataRoot,'business-manager.sqlite');
const outputDirectory=require('./test-evidence-path').validationPath('business');fs.mkdirSync(outputDirectory,{recursive:true});
const runId=Date.now().toString(36)+'-'+crypto.randomBytes(3).toString('hex');
const evidencePath=path.join(outputDirectory,`worker-business-${native?'native':process.argv.includes('--builtin')?'builtin':'auto'}-${runId}.json`);
const sourceFiles=['src/store/worker-adapter.js','src/store/worker-pool.js','src/store/worker-runtime.js','src/store/worker-control.js','src/store/desktop-store.js','src/store/runtime-environment.js','src/store/sqlite-driver.js','src/store/maintenance-sqlite.js','src/store/operation-journal.js','src/store.js','src/main.js'];
const hashes=()=>Object.fromEntries(sourceFiles.filter(name=>fs.existsSync(path.join(__dirname,'..',name))).map(name=>[name,crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname,'..',name))).digest('hex')]));
const evidence={startedAt:new Date().toISOString(),kind:'independent-real-worker-business-regression',root,beforeHashes:hashes(),observations:[]};
let pool;
const configuration={adapterModule:path.resolve(__dirname,'../src/store/worker-adapter.js'),environment:{dataRoot,dataContract:contractForMode('v2'),appPath:path.resolve(__dirname,'..'),isPackaged:false,version:'independent-review'},startupTimeoutMs:60000,requestTimeoutMs:15000};
const base={context:{system:true},actorKey:'independent-system',expectedRevision:null};
const actor={actor:'admin',actorUsername:'admin',actorId:1};
const call=(method,args=[],options={})=>{evidence.lastRequest={method,args,workerId:options.workerId};return pool.call(method,args,{...base,...options});};
const mutate=(action,payload={},options={})=>call('mutateActionInDatabase',[action,{...payload,...actor}],options);
function readSql(sql,params){const db=new DatabaseSync(file,{readOnly:true});try{return db.prepare(sql).all(...(params||[])).map(row=>({...row}));}finally{db.close();}}
function accounting(){return {
  orders:readSql('SELECT id,order_no,financial_effective,collection_processed,quantity,order_amount,payable_amount,paid_amount,arrears_amount,return_receivable_reduction FROM sales_order ORDER BY id'),
  payments:readSql("SELECT id,order_id,recorded_action,amount,cash_amount,prepayment_deduction,return_deduction,commission_deduction,commission_earned,sales_commission_rate,deleted_at FROM order_payment ORDER BY id"),
  returns:readSql('SELECT id,return_no,source_order_no,quantity,deduction_amount,commission_reversal,receivable_reduction,deleted_at FROM return_order ORDER BY id'),
  receiptCount:readSql('SELECT COUNT(*) AS count FROM local_mutation_receipt')[0].count,
  revision:readSql("SELECT value FROM app_meta WHERE key='mutation_revision'")[0].value,
  accounts:readSql('SELECT customer_id,currency_code,available_balance FROM customer_return_account ORDER BY customer_id,currency_code'),
  commission:readSql('SELECT COALESCE(SUM(earned_amount),0) AS earned FROM customer_commission_ledger')[0].earned
};}
const ranks={module:'salesRanking',filters:{currencyCode:'USD',period:'all'}};
const repStats={module:'salesRepStats',filters:{currencyCode:'USD',period:'all'}};
async function both(selection,paged=false){const results=[];for(const workerId of ['reader:0','reader:1'])results.push({workerId,result:await call('queryDatabaseStats',[paged?{...selection,page:1,pageSize:10}:selection],{workerId})});return results;}
function save(){evidence.afterHashes=hashes();fs.writeFileSync(evidencePath,JSON.stringify(evidence,null,2)+'\n');}
(async()=>{
  try{
    pool=createStoreWorkerPool(configuration);await pool.start();
    evidence.driver=require('../src/store/sqlite-driver').nativeDriverStatus();
    if(native&&!process.argv.includes('--builtin'))assert.equal(evidence.driver.driver,'better-sqlite3');
    const initial=await call('queryRuntimeState');assert.equal(initial.settings.amountFormatVersion,2);assert.equal(initial.__counts.orders,0);
    const currency=initial.configs.find(row=>row.code==='currency_code');await mutate('desktop-system-record-save',{...currency,entity:'configs',value:'USD'});
    const setup=await call('mutateCustomerCommissionInDatabase',['desktop-commission-preset-apply',{mode:'disabled',...actor}]);
    await call('mutateCustomerCommissionInDatabase',['desktop-commission-setup-confirm',{versionId:setup.versionId,confirmed:true,...actor}]);
    const category=await mutate('desktop-goods-category-save',{name:'Worker independent'});
    await mutate('desktop-sales-rep-save',{name:'Worker Rep',commissionRate:0.1,baseSalary:'0.00'});
    const customer=await mutate('desktop-customer-save',{name:'Worker Buyer',salesRep:'Worker Rep',returnBalance:'0.00',commissionBalance:'0.00'});
    const goods=[];for(let index=1;index<=31;index++)goods.push({...await mutate('desktop-goods-save',{categoryId:category.id,name:'Worker Item '+String(index).padStart(2,'0'),size:String(index*2),color:'NATURE',originalPrice:'10.00',stock:100}),size:String(index*2)});
    const order=(await call('mutateDesktopOrderCreateInDatabase',[{customer:'Worker Buyer',items:goods.map(row=>({goodsId:row.id,quantity:1})),...actor}])).order;
    let sql=accounting();assert.equal(sql.orders.length,1);assert.equal(sql.orders[0].financial_effective,0);assert.equal(sql.payments.length,0);assert.equal(sql.orders[0].order_amount,31000);
    const unpaidHistory=await call('queryDatabaseList',[{module:'orderMoney',page:1,pageSize:30}]);assert(unpaidHistory.rows.some(row=>row.orderNo===order.orderNo));
    for(const entry of await both(ranks))assert.equal(entry.result.total,0);
    evidence.observations.push({stage:'submitted-unpaid',sql});save();
    const zeroId=crypto.randomUUID(),zeroArgs=[{orderNo:order.orderNo,cashAmount:'0.00',collection:true,...actor}];
    const zero=await pool.request('mutateOrderPaymentInDatabase',zeroArgs,{...base,operationId:zeroId});assert.equal(zero.committed,true);
    const zeroReplay=await pool.request('mutateOrderPaymentInDatabase',zeroArgs,{...base,operationId:zeroId,expectedRevision:0});assert.equal(zeroReplay.replayed,true);
    sql=accounting();assert.equal(sql.payments.length,1);assert.equal(sql.payments[0].amount,0);assert.equal(sql.orders[0].financial_effective,1);assert.equal(sql.commission,0);
    evidence.observations.push({stage:'zero-collection-and-replay',operationId:zeroId,sql});save();
    const prime=await both(ranks),pages=[];
    for(const workerId of ['reader:0','reader:1'])pages.push({workerId,result:await call('queryDatabaseStats',[{...ranks,page:2,pageSize:30}],{workerId})});
    const independentGroups=readSql('SELECT COUNT(DISTINCT i.goods_id) AS count FROM sales_order_item i JOIN sales_order s ON s.id=i.order_id WHERE s.financial_effective=1')[0].count;
    evidence.observations.push({stage:'unpaged-stats-cache-completeness',independentGroups,prime:prime.map(row=>({workerId:row.workerId,total:row.result.total,rows:row.result.rows.length})),pages:pages.map(row=>({workerId:row.workerId,total:row.result.total,page:row.result.page,rows:row.result.rows.length}))});save();
    for(const row of pages)assert.equal(row.result.rows.length,1,`${row.workerId}: an unpaged 30-row response must not poison the 31st group's page`);
    await both(repStats);
    const partId=crypto.randomUUID(),partArgs=[{orderNo:order.orderNo,cashAmount:'40.00',collection:true,...actor}];
    const part=await pool.request('mutateOrderPaymentInDatabase',partArgs,{...base,operationId:partId});assert.equal(part.committed,true);
    for(const row of await both(repStats,true)){assert.equal(row.result.rows[0].paidAmount,4000);assert.equal(row.result.rows[0].commissionAmount,400);}
    const replay=await pool.request('mutateOrderPaymentInDatabase',partArgs,{...base,operationId:partId,expectedRevision:0});assert.equal(replay.replayed,true);assert.deepEqual(replay.result,part.result);
    assert.equal(accounting().payments.length,2);
    await assert.rejects(pool.request('mutateOrderPaymentInDatabase',[{...partArgs[0],cashAmount:'41.00'}],{...base,operationId:partId}),error=>error.code==='DB_RPC_IDEMPOTENCY_CONFLICT');
    const beforeFailure=accounting();
    const fault=new DatabaseSync(file);fault.exec("CREATE TRIGGER independent_receipt_failure BEFORE INSERT ON local_mutation_receipt WHEN NEW.method='mutateOrderPaymentInDatabase' BEGIN SELECT RAISE(ABORT,'independent-receipt-write-failure'); END;");fault.close();
    await assert.rejects(call('mutateOrderPaymentInDatabase',[{orderNo:order.orderNo,cashAmount:'10.00',collection:true,...actor}]),error=>/independent-receipt-write-failure/.test(error.message)&&error.outcome==='not-committed');
    assert.deepEqual(accounting(),beforeFailure,'A receipt failure must roll back the actual payment, order, commission and operation revision');
    const clearFault=new DatabaseSync(file);clearFault.exec('DROP TRIGGER independent_receipt_failure');clearFault.close();
    evidence.observations.push({stage:'partial-payment-replay-and-receipt-fault',sql:accounting()});save();
    await both(repStats);await call('mutateOrderPaymentInDatabase',[{orderNo:order.orderNo,cashAmount:'60.00',collection:true,...actor}]);
    for(const row of await both(repStats,true)){assert.equal(row.result.rows[0].paidAmount,10000);assert.equal(row.result.rows[0].commissionAmount,1000);}
    sql=accounting();assert.equal(sql.payments.length,3);assert.equal(sql.orders[0].paid_amount,10000);assert.equal(sql.orders[0].arrears_amount,21000);assert(sql.payments.every(row=>row.sales_commission_rate===0.1));
    evidence.observations.push({stage:'two-reader-cache-after-second-payment',sql});save();
    await both(repStats);
    const line=order.items.find(row=>row.goodsId===goods[0].id);
    const returned=await mutate('desktop-return-save',{sourceOrderNo:order.orderNo,customer:'Worker Buyer',items:[{goodsId:goods[0].id,sourceOrderLineId:line.lineId,quantity:1,unitPrice:'10.00',size:line.size,color:'NATURE'}]});
    for(const row of await both(repStats,true)){assert.equal(row.result.rows[0].returnsAmount,1000);assert.equal(row.result.rows[0].commissionAmount,1000);}
    sql=accounting();assert.equal(sql.returns.length,1);assert.equal(sql.returns[0].deduction_amount,0);assert.equal(sql.accounts.find(row=>row.customer_id===customer.id&&row.currency_code==='USD').available_balance,0);assert.equal(sql.commission,0);
    const returnedOrder=readSql('SELECT paid_amount,return_receivable_reduction,arrears_amount FROM sales_order WHERE id=?',[order.id])[0];
    assert.equal(returnedOrder.paid_amount,10000);assert.equal(returnedOrder.return_receivable_reduction,1000);assert.equal(returnedOrder.arrears_amount,20000);
    assert.equal(readSql('SELECT stock FROM goods WHERE id=?',[goods[0].id])[0].stock,100);
    evidence.observations.push({stage:'return',returnNo:returned.returnNo,sql});save();
    // Old engines can change the same WAL without updating mutation_revision.
    // Alter the derived event only here, so its automatic invalidation trigger
    // forces the established authoritative fallback and data_version must miss.
    await both(repStats);const revisionBefore=sql.revision;
    const external=new DatabaseSync(file);external.exec("UPDATE money_financial_event SET cash_amount=cash_amount+100 WHERE event_key=(SELECT event_key FROM money_financial_event WHERE event_type='payment' AND cash_amount>0 ORDER BY event_key LIMIT 1)");external.close();
    assert.equal(accounting().revision,revisionBefore);
    for(const row of await both(repStats,true))assert.equal(row.result.rows[0].paidAmount,10100,`${row.workerId}: data_version must invalidate an external WAL edit without a mutation revision`);
    evidence.observations.push({stage:'external-wal-cache-invalidation',mutationRevisionUnchanged:revisionBefore});save();
    await call('rebuildDatabaseSummaries');
    for(const row of await both(repStats,true))assert.equal(row.result.rows[0].paidAmount,10000);
    const beforeReads=accounting();
    for(const workerId of ['reader:0','reader:1']){
      await call('queryDatabaseList',[{module:'customerFunds',actorUserId:1,filters:{customerId:customer.id}}],{workerId});
      await call('queryDatabaseList',[{module:'commissionCollectionPreview',businessNo:order.orderNo}],{workerId});
      await call('queryDatabaseList',[{module:'commissionReturnPreview',businessNo:order.orderNo,items:[{goodsId:goods[1].id,sourceOrderLineId:order.items.find(row=>row.goodsId===goods[1].id).lineId,quantity:1}]}],{workerId});
      await call('queryDatabaseList',[{module:'commissionRuleSimulation',versionId:setup.versionId}],{workerId});
    }
    assert.deepEqual(accounting(),beforeReads,'Fund reads and previews must not mutate financial authority or local receipts');
    evidence.observations.push({stage:'fund-reads-and-previews-remain-read-only'});save();
    const receiptRowsBefore=readSql('SELECT COUNT(*) AS count FROM local_mutation_receipt')[0].count;
    const closed=await pool.close();assert.equal(closed.closed,true);assert.equal(closed.acknowledged.length,3);
    const lease=require('../src/store/database-maintenance-lease').acquireDatabaseLease(file,{exclusive:true});lease.close();
    pool=createStoreWorkerPool(configuration);await pool.start();
    const restarted=await pool.request('mutateOrderPaymentInDatabase',partArgs,{...base,operationId:partId,expectedRevision:0});assert.equal(restarted.replayed,true);assert.deepEqual(restarted.result,part.result);
    assert.equal(accounting().payments.length,3);assert.equal(readSql('SELECT COUNT(*) AS count FROM local_mutation_receipt')[0].count,receiptRowsBefore);
    evidence.observations.push({stage:'restart-receipt-replay',paymentCount:3});evidence.passed=true;
  }catch(error){evidence.passed=false;evidence.error={code:error.code,message:error.message,stack:error.stack};throw error;}
  finally{await pool?.close({timeoutMs:10000}).catch(error=>{evidence.closeError={code:error.code,message:error.message};});evidence.completedAt=new Date().toISOString();save();console.log('Evidence:',evidencePath,root);}
  console.log('WORKER_BUSINESS_INDEPENDENT_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
