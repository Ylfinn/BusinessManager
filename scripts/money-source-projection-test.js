'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(result.status??1);}
(async()=>{
  const currency=process.argv.includes('--ngn')?'NGN':'USD';
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency,native});
  const {store}=f,projection=require('../src/store/money-projection'),support=require('../src/store/money-projection-support');
  const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,actor:'admin',actorId:1});
  const category=await action('desktop-goods-category-save',{name:'Source projection'});
  await action('desktop-sales-rep-save',{name:'Projection rep',baseSalary:'0',commissionRate:0.1});
  await action('desktop-customer-save',{name:'Projection buyer',salesRep:'Projection rep'});
  const goods=await action('desktop-goods-save',{categoryId:category.id,name:'Projection item',size:'8',color:'NATURE',originalPrice:currency==='NGN'?'1000':'10.00',stock:1000});
  const snapshots=[];
  const snapshot=db=>Object.fromEntries(['money_financial_event','money_goods_event','money_return_event','money_fund_balance',...Object.values(support.MODELS).map(model=>model.table)]
    .map(table=>[table,f.rows(db,`SELECT * FROM ${table} ORDER BY ${table.endsWith('_event')?'event_key':table==='money_fund_balance'?'customer_id,currency_code,source_kind':'group_key'}`)]));
  function check(label,mutate){
    const db=new f.SQL.Database(fs.readFileSync(f.file));
    require('../src/store/money-sql').registerMoneySql(db,'sqljs');projection.ensureMoneyProjectionSchema(db,f.rows);
    try{
      if(mutate)mutate(db);
      const changed=projection.flushMoneyProjection(db),actual=snapshot(db);
      const activeExpected=f.rows(db,`SELECT substr(s.accounting_date,1,7) AS month,i.goods_id AS goodsId,SUM(i.quantity) AS quantity
        FROM sales_order_item i JOIN sales_order s ON s.id=i.order_id WHERE s.financial_effective=1 AND COALESCE(s.deleted_at,'')=''
        GROUP BY month,i.goods_id HAVING SUM(i.quantity)<>0 ORDER BY month,i.goods_id`);
      const activeActual=f.rows(db,`SELECT substr(event_date,1,7) AS month,goods_id AS goodsId,SUM(CAST(active_quantity AS INTEGER)) AS quantity
        FROM money_goods_month_rollup GROUP BY event_date,goods_id HAVING SUM(CAST(active_quantity AS INTEGER))<>0 ORDER BY event_date,goods_id`);
      assert.deepEqual(activeActual,activeExpected,label+': restock active quantities must match undeleted financially effective source orders');
      const scalar=(db,sql,params={},fallback=0)=>Object.values(f.rows(db,sql,params)[0]||{})[0]??fallback;
      const ledger=require('../src/store/return-accounts').createReturnAccountService(f.rows,scalar,()=>currency);
      for(const customer of f.rows(db,'SELECT id FROM customer'))for(const page of new Set([1,2,3,ledger.ledger(db,customer.id,currency,{pageSize:1}).pageCount])){
        const projected=ledger.ledger(db,customer.id,currency,{page,pageSize:1});
        db.run('UPDATE money_projection_control SET built_version=0 WHERE id=1');
        const legacy=ledger.ledger(db,customer.id,currency,{page,pageSize:1});
        db.run('UPDATE money_projection_control SET built_version=$version WHERE id=1',{$version:support.PROJECTION_VERSION});
        assert.deepEqual(projected,legacy,label+': return-account page and opening balance must match the original full ledger');
      }
      projection.rebuildMoneyProjection(db);
      assert.deepEqual(actual,snapshot(db),`${label}: the incremental result must equal a fresh relational rebuild`);
      assert.equal(support.projectionReady(db),true);
      snapshots.push({label,...changed});
      return actual;
    }finally{db.close();}
  }
  const create=async (quantity=2)=>(await store.mutateDesktopOrderCreateInDatabase({customer:'Projection buyer',items:[{goodsId:goods.id,quantity}],actor:'admin',actorId:1})).order;
  const order=await create();
  let state=check('submitted unpaid');
  assert.equal(state.money_financial_event.length,0,'A submitted unpaid order has no financial event');
  await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:'0',collection:true,actor:'admin',actorId:1});
  state=check('explicit zero collection');
  assert.equal(state.money_financial_event.find(row=>row.event_type==='order').order_count,1);
  assert(state.money_financial_event.filter(row=>row.event_type==='payment').every(row=>Number(row.customer_commission)===0&&Number(row.sales_commission)===0));
  const part=currency==='NGN'?'1000':'10.00';
  await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:part,collection:true,actor:'admin',actorId:1});
  check('partial payment');
  await store.mutateDesktopOrderDeleteInDatabase({orderNo:order.orderNo,reason:'projection regression',actor:'admin',actorId:1});
  check('deleted effective order');
  await store.mutateDesktopOrderRestoreInDatabase({orderNo:order.orderNo,reason:'projection regression',actor:'admin',actorId:1});
  check('restored effective order');
  const returned=await action('desktop-return-save',{sourceOrderNo:order.orderNo,customer:'Projection buyer',items:[{goodsId:goods.id,sourceOrderLineId:order.items[0].lineId,quantity:1,unitPrice:part,size:'8',color:'NATURE'}]});
  check('return creates negative commission snapshot');
  await action('desktop-return-delete',{id:returned.row.id,returnNo:returned.returnNo,reason:'projection regression'});
  check('return deletion');
  check('cross-month deletion removes the original-month active quantity',db=>{
    db.run("UPDATE sales_order SET accounting_date='2026-02-10',deleted_at='2026-03-05' WHERE id=$id",{$id:order.id});
  });
  check('cross-month restoration restores the original-month active quantity',db=>{
    db.run("UPDATE sales_order SET accounting_date='2026-02-10',deleted_at='2026-03-05' WHERE id=$id",{$id:order.id});
    projection.flushMoneyProjection(db);
    db.run("UPDATE sales_order SET deleted_at='',restored_at='2026-04-01' WHERE id=$id",{$id:order.id});
  });
  check('projection helper version three migration',db=>{
    for(const table of ['money_goods_event','money_goods_rollup','money_goods_day_rollup','money_goods_month_rollup'])db.run(`ALTER TABLE ${table} DROP COLUMN active_quantity`);
    db.run('UPDATE money_projection_control SET schema_version=3,built_version=3 WHERE id=1');
    projection.ensureMoneyProjectionSchema(db,f.rows);
  });
  check('old and new dates plus old item ids',db=>{
    db.run("UPDATE sales_order SET accounting_date='2025-12-31' WHERE id=$id",{$id:order.id});
    db.run("UPDATE order_payment SET pay_time='2026-01-02 09:00:00' WHERE order_id=$id",{$id:order.id});
    const line=f.rows(db,'SELECT * FROM sales_order_item WHERE order_id=$id',{$id:order.id})[0];
    db.run('DELETE FROM sales_order_item WHERE id=$id',{$id:line.id});
    const columns=Object.keys(line),params=Object.fromEntries(columns.map(column=>['$'+column,column==='id'?line.id+100000:line[column]]));
    db.run(`INSERT INTO sales_order_item(${columns.join(',')}) VALUES(${columns.map(column=>'$'+column).join(',')})`,params);
  });
  check('customer directory identities refresh receipts only',db=>db.run("UPDATE customer SET name='Renamed projection buyer',name_key='renamed projection buyer',sales_rep='Other rep'"));
  check('rollback preserves sources and derived groups',db=>{
    projection.flushMoneyProjection(db);const before=snapshot(db);
    db.run('SAVEPOINT rollback_case');db.run("UPDATE order_payment SET pay_time='2024-01-01' WHERE order_id=$id",{$id:order.id});
    projection.flushMoneyProjection(db);db.run('ROLLBACK TO rollback_case');db.run('RELEASE rollback_case');
    assert.deepEqual(snapshot(db),before);
  });
  check('legacy opening balance remains on its original final page',db=>db.run('UPDATE customer_return_account SET available_balance=available_balance+$opening',{$opening:currency==='NGN'?10000:123}));
  if(currency==='NGN') {
    await store.mutateFinanceInDatabase('desktop-finance-account-save',{name:'Projection cash',accountType:'cash',currency:'NGN',openingBalance:'0',openingDate:'2026-01-01',actorId:1});
    await store.mutateFinanceInDatabase('desktop-finance-link-toggle',{enabled:1,actorId:1});
    const account=f.readTable('finance_account')[0];
    const linked=await create(1);
    await store.mutateOrderPaymentInDatabase({orderNo:linked.orderNo,cashAmount:'1000',paymentTenders:[{method:'现金',amount:'1000',financeAccountId:account.id}],collection:true,actor:'admin',actorId:1});
    state=check('linked receipt and payment application');
    const event=state.money_financial_event.find(row=>row.event_type==='payment'&&Number(row.cash_amount)===100000&&row.event_key===`payment:${f.readTable('order_payment').find(row=>row.order_no===linked.orderNo).id}`);
    assert.equal(event.arrival_amount,0,'The receipt owns linked cash arrival');
    assert.equal(state.money_financial_event.filter(row=>row.event_type==='receipt').reduce((sum,row)=>sum+row.arrival_amount,0),100000);
    await action('desktop-return-save',{sourceOrderNo:linked.orderNo,customer:'Projection buyer',items:[{goodsId:goods.id,sourceOrderLineId:linked.items[0].lineId,quantity:1,unitPrice:'1000',size:'8',color:'NATURE'}]});
    check('linked return source');
    const customer=f.readTable('customer').find(row=>row.name==='Projection buyer');let request=0;
    const funds=(suffix,payload)=>store.mutateCustomerFundsInDatabase('desktop-customer-funds-'+suffix,{...payload,customerId:customer.id,actorId:1,
      ledgerGeneration:f.readTable('app_meta').find(row=>row.key==='ledger_generation').value,expectedLedgerRevision:f.readTable('dashboard_revision')[0].revision,requestId:'projection-funds-'+(++request)});
    const cancelled=await funds('refund-draft',{amount:'500',sourceKind:'return_credit',reason:'Projection reservation',unsettledReason:'Other invoices remain collectible'});
    await funds('refund-reserve',{refundId:cancelled.refundId});check('reserved refund');
    await funds('refund-cancel',{refundId:cancelled.refundId});check('cancelled refund');
    const refund=await funds('refund-draft',{amount:'500',sourceKind:'return_credit',reason:'Projection refund',unsettledReason:'Other invoices remain collectible'});
    await funds('refund-reserve',{refundId:refund.refundId});await funds('refund-pay',{refundId:refund.refundId,accountId:account.id});
    check('paid refund');
    await funds('refund-reverse',{refundId:refund.refundId,reason:'Projection refund correction'});check('refund correction');
    const receipt=await funds('receive',{amount:'200',accountId:account.id});check('unallocated receipt');
    await funds('receipt-reverse',{receiptId:receipt.receiptId,reason:'Projection receipt correction'});check('receipt correction');
    const target=await action('desktop-customer-save',{name:'Projection merged buyer',salesRep:'Projection rep'});
    await store.mutateCustomerCommissionInDatabase('desktop-commission-customer-merge',{sourceCustomerId:customer.id,targetCustomerId:target.id,reason:'Projection merge',actor:'admin',actorId:1});
    check('customer merge retains original ledger identities');
  }
  if(currency==='USD') {
    await action('desktop-sales-rep-save',{name:'Tiny projection rep',baseSalary:'0',commissionRate:0.00001});
    await action('desktop-customer-save',{name:'Tiny projection buyer',salesRep:'Tiny projection rep'});
    const tiny=(await store.mutateDesktopOrderCreateInDatabase({customer:'Tiny projection buyer',items:[{goodsId:goods.id,quantity:1}],actor:'admin',actorId:1})).order;
    await store.mutateOrderPaymentInDatabase({orderNo:tiny.orderNo,cashAmount:'10.00',collection:true,actor:'admin',actorId:1});
    check('accepted SQL scientific rate');
  }
  fs.writeFileSync(require('node:path').join(f.root,'source-projection-result.json'),JSON.stringify({passed:true,kind:'implementation-regression',engine:native?'native':'sqljs',currency,snapshots},null,2));
  console.log('MONEY_SOURCE_PROJECTION_PASS',native?'native':'sqljs',currency,f.root);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
