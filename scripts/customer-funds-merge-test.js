const assert=require('node:assert/strict'),native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
(async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native}),s=f.store;
  const action=(name,payload)=>s.mutateActionInDatabase(name,{...payload,actor:'admin',actorId:1});
  const finance=(name,payload)=>s.mutateFinanceInDatabase('desktop-finance-'+name,{...payload,actorId:1});
  await action('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0});
  await action('desktop-sales-rep-save',{name:'Target rep',baseSalary:'0',commissionRate:0});
  const source=await action('desktop-customer-save',{name:'Source',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
  const target=await action('desktop-customer-save',{name:'Target',salesRep:'Target rep',returnBalance:'0',commissionBalance:'0'});
  const category=await action('desktop-goods-category-save',{name:'Merge products'});
  const goods=await action('desktop-goods-save',{categoryId:category.id,name:'Item',size:'8',color:'NATURE',originalPrice:'1000',stock:100});
  await finance('account-save',{name:'Cash',currency:'NGN',accountType:'cash',openingBalance:'0',openingDate:'2026-01-01'});
  await finance('link-toggle',{enabled:1});const accountId=f.readTable('finance_account')[0].id;
  let sequence=0;
  const funds=(kind,customerId,payload)=>s.mutateCustomerFundsInDatabase('desktop-customer-funds-'+kind,{...payload,customerId,actorId:1,requestId:'merge-'+(++sequence),
    ledgerGeneration:f.readTable('app_meta').find(row=>row.key==='ledger_generation').value,expectedLedgerRevision:f.readTable('dashboard_revision')[0].revision});
  const order=async(customer,quantity)=>(await s.mutateDesktopOrderCreateInDatabase({customer,items:[{goodsId:goods.id,quantity}],actor:'admin'})).order;
  const old=await order('Source',2),unpaid=await order('Source',1);
  await funds('receive',source.id,{accountId,amount:'3000',orderAllocations:[{orderNo:old.orderNo,amount:'1000'}]});
  await action('desktop-return-save',{customer:'Source',sourceOrderNo:old.orderNo,items:[{goodsId:goods.id,sourceOrderLineId:old.items[0].lineId,quantity:2,unitPrice:'1000',size:'8',color:'NATURE'}]});
  await funds('receive',target.id,{accountId,amount:'1000'});
  await action('desktop-return-save',{customer:'Target',priceOverrideReason:'核对的历史退货价格',items:[{goodsId:goods.id,quantity:1,unitPrice:'500',size:'8',color:'NATURE'}]});
  const priorRefund=await funds('refund-draft',source.id,{amount:'200',sourceKind:'return_credit',reason:'Before merge',unsettledReason:'Old invoice pending'});
  await funds('refund-reserve',source.id,{refundId:priorRefund.refundId});await funds('refund-pay',source.id,{refundId:priorRefund.refundId,accountId});
  const merge=()=>s.mutateCustomerCommissionInDatabase('desktop-commission-customer-merge',{sourceCustomerId:source.id,targetCustomerId:target.id,reason:'Verified duplicate customer',actor:'admin',actorId:1});
  const pending=await funds('refund-draft',source.id,{amount:'50',sourceKind:'prepayment',reason:'Pending',unsettledReason:'Keep other invoice open'});
  await assert.rejects(merge(),{code:'CUSTOMER_FUNDS_MERGE_PENDING'});
  assert.equal(f.readTable('customer_commission_merge').length,0);
  await funds('refund-cancel',source.id,{refundId:pending.refundId});
  const role=await action('desktop-role-save',{name:'Limited funds',code:'limited-funds',scope:'selected',dataScopeSalesReps:['Target rep'],permissions:['accountDetails','customerFundsAllocate','orderMoney','customerManage','commissionAdjustmentManage']});
  const clerk=await action('desktop-user-save',{username:'fund-clerk',nickname:'Clerk',password:'test-password',roleId:role.id,role:'Limited funds',status:'启用'});
  await assert.rejects(s.mutateCustomerCommissionInDatabase('desktop-commission-customer-merge',{sourceCustomerId:source.id,targetCustomerId:target.id,reason:'Insufficient funds permission',actorId:clerk.id}),{code:'CUSTOMER_FUNDS_MERGE_FORBIDDEN'});
  const calendar=require('../src/shared/customer-commission');
  const future=calendar.nextNaturalMonth(calendar.businessDate(new Date(),'Africa/Lagos').slice(0,7))+'-01';
  const commission=(kind,payload)=>s.mutateCustomerCommissionInDatabase('desktop-commission-'+kind,{...payload,actor:'admin',actorId:1});
  const assigned={};
  for(const [customerId,currencyCode] of [[source.id,'USD'],[target.id,'NGN']]) {
    const draft=await commission('rule-save',{name:'Future '+currencyCode,type:'order_tier',currencyCode,basis:'actual_payment',fulfillmentType:'wallet',tiers:[{minAmount:'0',maxAmount:null,ratePercent:10}]});
    await commission('rule-activate',{versionId:draft.versionId,effectiveFrom:future,reason:'Future configuration'});
    await commission('assignment-save',{versionId:draft.versionId,scopeType:'customer',customerId,effectiveFrom:future,reason:'Verified currency rule'});
    assigned[currencyCode]=draft.versionId;
  }
  const frozen=Object.fromEntries(['sales_order','order_payment','return_order','finance_transaction','commission_rule_version','business_no_counter'].map(table=>[table,f.readTable(table)]));
  const merged=await merge();assert.equal(merged.idempotent,false);
  for(const [table,rows] of Object.entries(frozen))assert.deepEqual(f.readTable(table),rows,table+' history unchanged');
  assert.equal((await merge()).idempotent,true);
  assert.equal(f.readTable('customer_fund_merge_transfer').length,1);
  const assignments=f.readTable('commission_rule_assignment').filter(row=>row.customer_id===target.id && row.effective_from===future);
  assert(assignments.some(row=>row.rule_version_id===assigned.USD && row.money_currency_code==='USD'),'NGN target schedule must not block inherited USD rule');
  assert(assignments.some(row=>row.rule_version_id===assigned.NGN && row.money_currency_code==='NGN'));
  assert(f.readTable('customer_fund_source').every(row=>row.customer_id===target.id));
  assert(f.readTable('customer_fund_source').some(row=>row.original_customer_id===source.id));
  const balance=id=>f.readTable('customer_return_account').find(row=>row.customer_id===id && row.currency_code==='NGN')?.available_balance || 0;
  assert.equal(balance(source.id),0);assert.equal(balance(target.id),130000);
  assert.equal(f.readTable('customer_refund').find(row=>row.id===priorRefund.refundId).original_customer_id,source.id);
  await funds('refund-reverse',target.id,{refundId:priorRefund.refundId,reason:'Correct an original refund after ownership transfer'});
  assert.equal(balance(target.id),150000);
  const inheritedOrders=await s.queryDatabaseList({module:'customerFunds',actorUserId:1,filters:{customerId:target.id,view:'orders'}});
  assert(inheritedOrders.rows.some(row=>row.orderNo===unpaid.orderNo),'merged account can find inherited orders in its allowed scope');
  const limitedOrders=await s.queryDatabaseList({module:'customerFunds',actorUserId:clerk.id,filters:{customerId:target.id,view:'orders'}});
  assert(!limitedOrders.rows.some(row=>row.orderNo===unpaid.orderNo),'merge must not widen the historical order sales scope');
  await assert.rejects(s.mutateCustomerFundsInDatabase('desktop-customer-funds-allocate',{customerId:target.id,actorId:clerk.id,requestId:'scope-check',
    ledgerGeneration:f.readTable('app_meta').find(row=>row.key==='ledger_generation').value,expectedLedgerRevision:f.readTable('dashboard_revision')[0].revision,
    orderAllocations:[{orderNo:unpaid.orderNo,amount:'1000'}]}),{code:'CUSTOMER_FUNDS_ORDER_SCOPE'});
  await assert.rejects(funds('receive',source.id,{accountId,amount:'100'}),{code:'CUSTOMER_FUNDS_CUSTOMER_MERGED'});
  const next=await order('Target',2);
  await funds('allocate',target.id,{orderAllocations:[{orderNo:next.orderNo,amount:'1000',returnDeduction:'500'}]});
  await funds('allocate',target.id,{orderAllocations:[{orderNo:next.orderNo,amount:'500'}]});
  assert.equal(balance(target.id),100000);
  await assert.rejects(funds('refund-draft',target.id,{sourceKind:'return_credit',amount:'1000',reason:'Debt must be disclosed'}),{code:'CUSTOMER_REFUND_DEBT_CONFIRMATION'});
  const refund=await funds('refund-draft',target.id,{sourceKind:'return_credit',amount:'1000',reason:'Return original cash',unsettledReason:'Old invoice remains pending'});
  await funds('refund-reserve',target.id,{refundId:refund.refundId});await funds('refund-pay',target.id,{refundId:refund.refundId,accountId});
  assert.equal(balance(target.id),0);
  await s.mutateOrderPaymentInDatabase({orderNo:unpaid.orderNo,cashAmount:'1000',collection:true,paymentTenders:[{method:'现金',amount:'1000',financeAccountId:accountId}],actor:'admin',actorId:1});
  assert.equal(f.readTable('customer_receipt').at(-1).customer_id,target.id,'new receipt for an old invoice belongs to the merged account');
  const returned=await action('desktop-return-save',{customer:'Source',sourceOrderNo:unpaid.orderNo,items:[{goodsId:goods.id,sourceOrderLineId:unpaid.items[0].lineId,quantity:1,unitPrice:'1000',size:'8',color:'NATURE'}]});
  assert.equal(balance(target.id),100000);assert.equal(balance(source.id),0);
  await action('desktop-return-delete',{id:returned.row.id,returnNo:returned.returnNo,reason:'Correct linked return after merge'});
  assert.equal(balance(target.id),0);
  for(const customer of [{id:source.id,name:'Source'},{id:target.id,name:'Target'}]) {
    const ledger=await s.queryDatabaseList({module:'returnAccountLedger',filters:{customerId:customer.id,exactCustomer:customer.name,currencyCode:'NGN'},pageSize:100});
    assert(!ledger.rows.some(row=>row.type==='历史期初退货余额'),'merge transfer is not fabricated opening credit');
  }
  const third=await action('desktop-customer-save',{name:'Final owner',salesRep:'Target rep',returnBalance:'0',commissionBalance:'0'});
  await commission('customer-merge',{sourceCustomerId:target.id,targetCustomerId:third.id,reason:'Second verified merge'});
  assert(f.readTable('customer_fund_source').every(row=>row.customer_id===third.id));
  assert.equal((await merge()).idempotent,true,'retry of the first merge follows the same verified target chain');
  assert.equal(f.readTable('customer_fund_merge_transfer').length,2);
  const saved=await s.queryBusinessBackupSnapshot();await s.queryBusinessBackupInfo(saved.snapshot);
  const rejectsBackup=require('./fixtures/backup-integrity.cjs').rejectsResignedBackup;
  await rejectsBackup(s,saved.snapshot,(_,tables)=>{tables.customer_fund_merge_transfer=[];},/合并.*证据/);
  await rejectsBackup(s,saved.snapshot,(snapshot,tables)=>{
    tables.customer_fund_merge_transfer=[];
    const merges=Object.values(snapshot.modules).find(module=>module.tables.customer_commission_merge).tables.customer_commission_merge;
    for(const row of merges){const payload=JSON.parse(row.payload_json);delete payload.fundTransfers;row.payload_json=JSON.stringify(payload);}
  },/合并.*证据/);
  await rejectsBackup(s,saved.snapshot,(_,tables)=>{
    const row=tables.customer_receipt.find(entry=>entry.original_customer_id===source.id);
    row.original_customer_id=third.id;
    tables.customer_fund_source.find(entry=>entry.origin_type==='receipt' && entry.origin_id===row.id).original_customer_id=third.id;
  },/原始身份.*原操作/);
  await rejectsBackup(s,saved.snapshot,(snapshot)=>{
    const table=Object.values(snapshot.modules).find(module=>module.tables.customer_commission_merge).tables.customer_commission_merge;
    const row=table.find(entry=>JSON.parse(entry.payload_json).fundTransfers?.length);
    const evidence=JSON.parse(row.payload_json);evidence.fundTransfers.push(evidence.fundTransfers[0]);row.payload_json=JSON.stringify(evidence);
  },/合并.*重复/);
  await require('./fixtures/backup-integrity.cjs').rejectsResignedBackup(s,saved.snapshot,(_,tables)=>{tables.customer_fund_source[0].original_customer_id=third.id;},/原始|期初|来源|身份/);
  await s.importStateAndAiSnapshot(null,null,null,saved.snapshot);
  assert.equal(balance(target.id),0);assert.equal(balance(source.id),0);
  console.log('CUSTOMER_FUNDS_MERGE_PASS',native?'native':'sqljs',f.root);
})().catch(e=>{console.error(e.code,e.stack,e.details || '');process.exitCode=1;});
