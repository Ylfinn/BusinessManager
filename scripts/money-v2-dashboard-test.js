const assert=require('node:assert/strict');
(async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD'}),s=f.store;
  const action=(name,payload)=>s.mutateActionInDatabase(name,{...payload,actor:'admin',actorId:1});
  const draft=await s.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise',{actor:'admin'});
  await s.mutateCustomerCommissionInDatabase('desktop-commission-rule-save',{versionId:draft.versionId,name:'Cloud decimal commission',type:'product_rate',currencyCode:'USD',basis:'actual_payment',fulfillmentType:'monthly',actor:'admin'});
  await s.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{versionId:draft.versionId,confirmed:true,actor:'admin'});
  const category=await action('desktop-goods-category-save',{name:'Dashboard money'});
  await action('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0});
  await action('desktop-customer-save',{name:'Buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
  const goods=await action('desktop-goods-save',{categoryId:category.id,name:'Item',size:'8',color:'NATURE',originalPrice:'12.34',stock:10,customerCommissionRate:0.1});
  const order=(await s.mutateDesktopOrderCreateInDatabase({customer:'Buyer',items:[{goodsId:goods.id,quantity:2}],actor:'admin'})).order;
  await s.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:'12.34',collection:true,actor:'admin',actorId:1});
  const sales=await s.createDashboardSalesProjection({referenceDate:new Date().toISOString().slice(0,10)});
  try{assert.equal(sales.manifest.version,4);assert.equal(sales.manifest.amountFormatVersion,2);
    const month=sales.manifest.scopes.find(scope=>scope.kind==='month');assert.equal(month.currencyCode,'USD');assert.equal(month.summary.orderAmount,'24.68');
    assert.equal(sales.readChunk(month.key,0)[0].salesAmount,'24.68');assert.equal(sales.readChunk(month.key,0)[0].currencyCode,'USD');
  }finally{sales.close();}
  const generation=async()=>f.readTable('app_meta').find(row=>row.key==='ledger_generation').value;
  const dashboard=require('../src/cloud-dashboard'),allowed=dashboard.dashboardAllowedModules();
  for(const module of [...allowed.stats,...allowed.lists]){
    console.log('MONEY_DASHBOARD_MODULE',module);
    const result=await dashboard.queryDashboardModule({module,amountFormatVersion:2,queryDatabaseList:s.queryDatabaseList,queryDatabaseStats:s.queryDatabaseStats});
    assert.equal(result.amountFormatVersion,2,module);
  }
  const query={queryDatabaseBootstrap:s.queryDatabaseBootstrap,queryDatabaseStats:s.queryDatabaseStats,queryDatabaseList:s.queryDatabaseList,queryDashboardRevision:async()=>1,queryLedgerGeneration:generation};
  const {validateMoneySnapshot}=await import('../cloud/worker/src/dashboard-money.js');
  const snapshots=await new (require('../src/cloud-dashboard-sync').CloudDashboardSync)(query).collectSnapshotModules();
  for(const [module,snapshot] of Object.entries(snapshots)){
    assert.notEqual(snapshot.source,'unavailable',module+' must be generated from the real ledger');
    validateMoneySnapshot(snapshot,module);
  }
  assert.ok(f.readTable('customer_commission_ledger').some(row=>row.earned_amount>0),'enabled commission must create real posting evidence');
  const outputIndex=process.argv.indexOf('--snapshot-output');
  if(outputIndex>=0)require('node:fs').writeFileSync(process.argv[outputIndex+1],JSON.stringify(snapshots));
  const live=require('../src/cloud-dashboard-live-server').createCloudDashboardLiveServer({...query,port:0,token:'local-money-test'});
  const started=await live.start();
  try {
    const url=`http://127.0.0.1:${started.port}/remote/dashboard/query/customerAccounts`;
    const old=await fetch(url,{headers:{'x-dashboard-live-token':'local-money-test'}});
    assert.equal(old.status,409);assert.equal((await old.json()).error.code,'DASHBOARD_MONEY_UPGRADE_REQUIRED');
    const next=await fetch(url,{headers:{'x-dashboard-live-token':'local-money-test','x-dashboard-money-format':'2'}});
    assert.equal(next.status,200);const json=await next.json();
    assert.equal(json.data.amountFormatVersion,2);assert.equal(json.data.amountEncoding,'decimal');
    assert.equal(json.data.rows[0].currencyCode,'USD');assert.equal(json.data.rows[0].orderAmount,'24.68');
    assert.equal(json.data.rows[0].paidAmount,'12.34');
  } finally {await live.stop();}
  const requests=[],sent=[];let remoteGeneration='old-ledger';
  const sync=new (require('../src/cloud-dashboard-sync').CloudDashboardSync)({...query,
    createSalesProjection:()=>{throw Error('unsupported money must not build sales projection');},
    cloudService:{enabled:()=>true,secure:{accessToken:'test',account:{id:'test'}},
      request:async()=>({ledgerGeneration:remoteGeneration,syncedRevision:999,ledgerGenerationReady:true,moneyCapabilities:{amountFormatVersions:[1]}}),
      dashboardRequest:async(path,options)=>{requests.push(path);assert.equal(path,'/v1/dashboard/generation');remoteGeneration=options.json.ledgerGeneration;return {ledgerGeneration:remoteGeneration,ledgerGenerationReady:false,syncedRevision:0};}},
    outboxPending:async()=>[{id:1,revision:1}],outboxMarkSent:async ids=>sent.push(...ids),outboxRecordFailure:async()=>{}});
  await sync.flush();assert.equal(remoteGeneration,await generation());
  assert.deepEqual(requests,['/v1/dashboard/generation']);assert.deepEqual(sent,[]);
  assert.match(sync.status().lastError,/金额格式.*同步已停止/);
  await assert.rejects(require('../src/cloud-dashboard').queryDashboardModule({module:'customerAccounts',amountFormatVersion:2,queryDatabaseStats:async()=>({rows:[],total:0})}),{code:'DASHBOARD_MONEY_CONTRACT_PENDING'});
  console.log('MONEY_V2_DASHBOARD_BOUNDARY_PASS',f.root);
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
