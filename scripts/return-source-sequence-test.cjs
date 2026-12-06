'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const backupChecksum = require('../src/store/business-backup').checksum;

const cases = ['dependent-usd', 'source-only-usd', 'independent-usd', 'mixed-ngn', 'history-ngn'];
const selected = process.argv.find(value=>value.startsWith('--case='))?.slice(7);
const native = process.argv.includes('--native');
const snapshotTable = (snapshot, table) => Object.values(snapshot.modules).find(module=>Array.isArray(module.tables[table]))?.tables[table] || [];
const resealSnapshot = snapshot => {
  for (const module of Object.values(snapshot.modules)) module.checksum = backupChecksum(module.tables);
  delete snapshot.checksum;
  snapshot.checksum = backupChecksum(snapshot);
  return snapshot;
};
if (native && !process.versions.electron) {
  const run = spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename,...process.argv.slice(2)], {
    env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}, windowsHide:true, stdio:'inherit'
  });
  if (run.error) console.error(run.error.stack);
  process.exit(run.status ?? 1);
}

async function runCase(name) {
  assert.ok(cases.includes(name), `Unknown case ${name}`);
  const currency = name.endsWith('usd') ? 'USD' : 'NGN';
  const fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency,native});
  const { store } = fixture;
  const actor = {actor:'admin',actorId:1,actorUsername:'admin'};
  const action = (name,payload) => store.mutateActionInDatabase(name,{...payload,...actor});
  const finance = (name,payload) => store.mutateFinanceInDatabase(name,{...payload,...actor});
  const generation = fixture.readTable('app_meta').find(row=>row.key==='ledger_generation').value;
  let request = 0;
  let customer, goodsA, goodsB, accountId;
  const funds = (name,payload) => store.mutateCustomerFundsInDatabase(`desktop-customer-funds-${name}`, {
    ...payload,...actor,customerId:customer.id,ledgerGeneration:generation,
    expectedLedgerRevision:fixture.readTable('dashboard_revision')[0].revision,requestId:`source-sequence-${++request}`
  });
  const tables = ['sales_order','sales_order_item','order_payment','order_payment_item_allocation','order_payment_tender',
    'return_order','return_order_item','goods','stock_history','customer','customer_return_account','customer_return_account_state',
    'customer_commission_account','customer_commission_ledger','commission_return_state','customer_fund_operation',
    'customer_fund_source','customer_fund_movement','customer_fund_order_application','customer_receipt','customer_refund',
    'finance_transaction','finance_transaction_allocation','business_no_counter','audit_log','dashboard_revision'];
  const snapshot = () => Object.fromEntries(tables.map(table=>[table,fixture.readTable(table)]));
  const atomicReject = async (operation,expected) => {
    const before = snapshot();
    await assert.rejects(operation,expected);
    assert.deepEqual(snapshot(),before,'rejected operation must leave every affected relational table unchanged');
  };
  const order = async (quantityA=1,quantityB=1) => (await store.mutateDesktopOrderCreateInDatabase({
    ...actor,customer:customer.name,items:[{goodsId:goodsA.id,quantity:quantityA},{goodsId:goodsB.id,quantity:quantityB}]
  })).order;
  const returnPayload = (source,quantityA,quantityB,previous) => ({
    customer:customer.name,sourceOrderNo:source.orderNo,
    ...(previous ? {id:previous.id,returnNo:previous.returnNo} : {}),
    items:[[goodsA,quantityA],[goodsB,quantityB]].filter(([,quantity])=>quantity>0).map(([goods,quantity])=>{
      const line = source.items.find(row=>row.goodsId===goods.id);
      return {goodsId:goods.id,sourceOrderLineId:line.lineId,size:line.size,color:line.color,quantity,unitPrice:'1000'};
    })
  });
  const saveReturn = async (...args) => (await action('desktop-return-save',returnPayload(...args))).row;
  const removeReturn = row => action('desktop-return-delete',{id:row.id,returnNo:row.returnNo,reason:'source sequence regression'});
  const collect = (source,cash,prepayment='0') => store.mutateOrderPaymentInDatabase({
    ...actor,orderNo:source.orderNo,collection:true,cashAmount:cash,prepaymentDeduction:prepayment,
    ...(accountId ? {method:'转账',paymentTenders:cash==='0'?[]:[{method:'转账',amount:cash,financeAccountId:accountId}]} : {})
  });
  const originalPayments = source => ({
    payments:fixture.readTable('order_payment').filter(row=>row.order_id===source.id),
    allocations:fixture.readTable('order_payment_item_allocation').filter(row=>row.order_id===source.id)
  });
  const earned = source => fixture.readTable('customer_commission_ledger').filter(row=>row.order_id===source.id)
    .reduce((total,row)=>total+row.earned_amount,0);
  const balance = () => fixture.readTable('customer_return_account').find(row=>row.customer_id===customer.id && row.currency_code===currency)?.available_balance || 0;
  const sourceBalance = () => fixture.readTable('customer_fund_source').filter(row=>row.customer_id===customer.id && row.source_kind==='return_credit')
    .reduce((total,row)=>total+row.available_minor,0);
  const activeReturns = source => fixture.readTable('return_order').filter(row=>row.source_order_no===source.orderNo && !row.deleted_at).map(row=>JSON.parse(row.payload_json));
  const checkClaims = source => {
    const payments = new Map(originalPayments(source).payments.map(row=>[row.id,row]));
    const columns = {cash:'cash_amount',prepayment:'prepayment_deduction',return_credit:'return_deduction',commission:'commission_balance_deduction',automatic:'commission_auto_deduction'};
    const totals = new Map();
    for (const returned of activeReturns(source)) {
      const funding = returned.paymentCoverage?.map(row=>({...row,amountMinor:row.amount}))
        || [...returned.fundsSettlement.allocations,...returned.fundsSettlement.automaticAllocations];
      assert.equal(returned.grossReturnAmount,returned.receivableReduction+returned.commissionBenefitRetained+returned.commissionBalanceRestored+returned.returnAccountCreditAmount+(returned.offlineRefundAmount||0));
      for (const entry of funding) {
        const kind = entry.kind || 'automatic', key = `${entry.paymentId}:${kind}`;
        assert.ok(columns[kind],kind);
        totals.set(key,(totals.get(key)||0)+entry.amountMinor);
        assert.ok(totals.get(key)<=payments.get(entry.paymentId)[columns[kind]],key);
      }
    }
    const allMovements = fixture.readTable('customer_fund_movement');
    for (const sourceRow of fixture.readTable('customer_fund_source')) {
      const movements = allMovements.filter(row=>row.source_id===sourceRow.id);
      assert.equal(movements.filter(row=>row.movement_kind==='create').length,1);
      assert.equal(movements.reduce((total,row)=>total+row.available_delta,0),sourceRow.available_minor);
      assert.equal(movements.reduce((total,row)=>total+row.reserved_delta,0),sourceRow.reserved_minor);
    }
  };
  const checkBackup = async () => {
    const {snapshot:backup} = await store.queryBusinessBackupSnapshot();
    await store.queryBusinessBackupInfo(backup);
  };
  try {
    const draft = await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise',actor);
    await store.mutateCustomerCommissionInDatabase('desktop-commission-rule-save',{
      ...actor,versionId:draft.versionId,name:'Source sequence',currencyCode:currency,type:'product_rate',basis:'actual_payment',fulfillmentType:'monthly'
    });
    await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{...actor,versionId:draft.versionId,confirmed:true});
    const category = await action('desktop-goods-category-save',{name:'Source sequence'});
    await action('desktop-sales-rep-save',{name:'Source rep',baseSalary:'0',commissionRate:0});
    await action('desktop-customer-save',{name:'Source buyer',salesRep:'Source rep',returnBalance:'0',commissionBalance:'0'});
    customer = fixture.readTable('customer').find(row=>row.name==='Source buyer');
    goodsA = await action('desktop-goods-save',{categoryId:category.id,name:'A',size:'8',color:'NATURE',stock:40,originalPrice:'1000',customerCommissionRate:0.1});
    goodsB = await action('desktop-goods-save',{categoryId:category.id,name:'B',size:'10',color:'NATURE',stock:40,originalPrice:'1000',customerCommissionRate:0.1});
    if (currency === 'NGN') {
      await finance('desktop-finance-account-save',{name:'Sequence bank',accountType:'bank',bankName:'Test',accountNumber:'0001',currency:'NGN',openingBalance:'0',openingDate:'2026-01-01'});
      accountId = fixture.readTable('finance_account')[0].id;
    }
    if (name === 'dependent-usd') {
      const source = await order(2,1);
      await collect(source,'1000');
      const paymentsBefore = originalPayments(source);
      const early = await saveReturn(source,2,0);
      assert.equal(early.receivableReduction,200000);
      const later = await saveReturn(source,0,1);
      assert.equal(later.deductionAmount,100000);
      assert.equal(later.commissionReversal,10000);
      assert.equal(earned(source),0);
      for (const operation of [()=>removeReturn(early),()=>saveReturn(source,1,0,early)]) {
        await atomicReject(operation,{code:'RETURN_FUNDS_DEPENDENT_RETURN'});
      }
      assert.deepEqual(originalPayments(source),paymentsBefore,'return changes never rewrite original receipts or allocations');
      await checkBackup();
      await removeReturn(later);
      assert.equal(balance(),0);
      assert.equal(earned(source),10000);
      await removeReturn(early);
      await atomicReject(()=>removeReturn(early),/不存在|撤销/);
      assert.equal(earned(source),10000);
      assert.equal(fixture.readTable('sales_order').find(row=>row.id===source.id).arrears_amount,200000);
      await checkBackup();
    } else if (name === 'source-only-usd') {
      const goodsC = await action('desktop-goods-save',{categoryId:category.id,name:'C',size:'12',color:'NATURE',stock:10,originalPrice:'1000',customerCommissionRate:0.1});
      const source = (await store.mutateDesktopOrderCreateInDatabase({...actor,customer:customer.name,
        items:[goodsA,goodsB,goodsC].map(goods=>({goodsId:goods.id,quantity:1}))})).order;
      await collect(source,'2000');
      const before = originalPayments(source);
      const saveLine = async goods => {
        const line = source.items.find(row=>row.goodsId===goods.id);
        return (await action('desktop-return-save',{sourceOrderNo:source.orderNo,customer:customer.name,
          items:[{sourceOrderLineId:line.lineId,goodsId:goods.id,size:line.size,color:line.color,quantity:1,unitPrice:'1000'}]})).row;
      };
      const first = await saveLine(goodsA), middle = await saveLine(goodsB), last = await saveLine(goodsC);
      assert.deepEqual([first.receivableReduction,middle.receivableReduction,last.receivableReduction],[100000,0,0]);
      assert.equal(balance(),200000);
      assert.equal(earned(source),0);
      const middleLine = source.items.find(row=>row.goodsId===goodsB.id).lineId;
      assert.ok(last.paymentCoverage.some(row=>row.sourceOrderLineId===middleLine && row.amount>0),'later refund owns some of the middle line’s original paid coverage');
      await atomicReject(()=>removeReturn(middle),{code:'RETURN_FUNDS_DEPENDENT_RETURN'});
      assert.deepEqual(originalPayments(source),before);
      await removeReturn(last);
      await removeReturn(middle);
      await removeReturn(first);
      assert.equal(balance(),0);
      assert.equal(earned(source),20000);
      await checkBackup();
    } else if (name === 'independent-usd') {
      const source = await order(2,2);
      const early = await saveReturn(source,1,0);
      const later = await saveReturn(source,0,1);
      await removeReturn(early);
      assert.equal(activeReturns(source).length,1,'later returns without paid-source dependencies do not block all older corrections');
      assert.equal(fixture.readTable('sales_order').find(row=>row.id===source.id).arrears_amount,300000);
      await removeReturn(later);
      await checkBackup();
      const paid = await order();
      await collect(paid,'2000');
      const paidEarly = await saveReturn(paid,1,0);
      const paidLater = await saveReturn(paid,0,1);
      await removeReturn(paidEarly);
      assert.equal(balance(),100000,'independent fully paid lines can be reversed in either order');
      assert.equal(earned(paid),10000);
      await removeReturn(paidLater);
      assert.equal(balance(),0);
      await checkBackup();
    } else if (name === 'mixed-ngn') {
      await finance('desktop-finance-link-toggle',{enabled:1});
      await funds('receive',{accountId,amount:'1000'});
      const prepaymentReceipt = fixture.readTable('customer_receipt')[0].id;
      const source = await order();
      await collect(source,'1000','1000');
      const paymentsBefore = originalPayments(source), bankBefore = fixture.readTable('finance_transaction');
      const early = await saveReturn(source,1,0);
      assert.deepEqual(early.fundsSettlement.allocations.map(row=>[row.kind,row.amountMinor]),[['cash',100000]]);
      const earlyTable = fixture.readTable('return_order').find(row=>row.id===early.id);
      const earlyLinks = structuredClone(early.fundsSettlement.links);
      const later = await saveReturn(source,0,1);
      assert.deepEqual(later.fundsSettlement.allocations.map(row=>[row.kind,row.amountMinor]),[['prepayment',100000]]);
      assert.deepEqual(fixture.readTable('return_order').find(row=>row.id===early.id),earlyTable,'later return never reallocates an older return');
      const sources = new Map(fixture.readTable('customer_fund_source').map(row=>[row.id,row]));
      const movements = new Map(fixture.readTable('customer_fund_movement').map(row=>[row.id,row]));
      const earlyParent = sources.get(movements.get(earlyLinks[0].originalMovementId).source_id);
      const laterParent = sources.get(movements.get(later.fundsSettlement.links[0].originalMovementId).source_id);
      assert.notEqual(earlyParent.origin_id,prepaymentReceipt,'cash claim must use the same-payment receipt, not an older prepayment');
      assert.equal(laterParent.origin_id,prepaymentReceipt,'remaining prepayment must use its original receipt');
      assert.equal(balance(),200000);
      assert.equal(sourceBalance(),200000);
      assert.equal(earned(source),0);
      checkClaims(source);
      await checkBackup();
      const beforeSave = fixture.readTable('customer_fund_movement');
      const saved = await saveReturn(source,0,1,later);
      assert.deepEqual(saved.fundsSettlement.links,later.fundsSettlement.links);
      assert.deepEqual(fixture.readTable('customer_fund_movement'),beforeSave,'same-value edit creates no new funds');
      await removeReturn(saved);
      assert.deepEqual(fixture.readTable('return_order').find(row=>row.id===early.id),earlyTable);
      assert.equal(sourceBalance(),100000);
      await atomicReject(()=>removeReturn(saved),/不存在|撤销/);
      const again = await saveReturn(source,0,1);
      assert.equal(sourceBalance(),200000);
      const lockedLater = fixture.readTable('return_order').find(row=>row.id===again.id);
      await removeReturn(early);
      assert.equal(sourceBalance(),100000);
      assert.deepEqual(fixture.readTable('return_order').find(row=>row.id===again.id),lockedLater,'independent earlier undo preserves even the physical source of the later prepayment claim');
      assert.equal(earned(source),10000);
      await removeReturn(again);
      assert.equal(sourceBalance(),0);
      assert.equal(balance(),0);
      assert.equal(earned(source),20000);
      assert.deepEqual(originalPayments(source),paymentsBefore);
      assert.deepEqual(fixture.readTable('finance_transaction'),bankBefore,'returns do not invent bank receipts or cash refunds');
      await checkBackup();
      const partial = await order(2,1);
      await collect(partial,'1000');
      const first = await saveReturn(partial,2,0);
      const second = await saveReturn(partial,0,1);
      await atomicReject(()=>removeReturn(first),{code:'RETURN_FUNDS_DEPENDENT_RETURN'});
      await atomicReject(()=>saveReturn(partial,1,0,first),{code:'RETURN_FUNDS_DEPENDENT_RETURN'});
      await removeReturn(second);
      await removeReturn(first);
      checkClaims(partial);
      await checkBackup();
      const editedOrder = await order(2,2);
      await collect(editedOrder,'4000');
      let edited = await saveReturn(editedOrder,1,1);
      edited = await saveReturn(editedOrder,2,1,edited);
      assert.equal(edited.cashRefundableAmount,300000);
      assert.equal(sourceBalance(),300000);
      edited = await saveReturn(editedOrder,1,1,edited);
      assert.equal(edited.cashRefundableAmount,200000);
      assert.equal(sourceBalance(),200000);
      const sourcesBeforePreview = fixture.readTable('customer_fund_movement');
      const previewPayload = returnPayload(editedOrder,2,1,edited);
      delete previewPayload.id;
      const preview = await store.queryDatabaseList({module:'commissionReturnPreview',...previewPayload});
      assert.equal(preview.cashRefundableAmount,300000,'read-only preview includes the sources released by the edit');
      assert.deepEqual(fixture.readTable('customer_fund_movement'),sourcesBeforePreview);
      const refund = await funds('refund-draft',{sourceKind:'return_credit',amount:'1000',reason:'Sequence reserve',unsettledReason:'Other receivables remain separate'});
      await funds('refund-reserve',{refundId:refund.refundId});
      await atomicReject(()=>removeReturn(edited),{code:'RETURN_FUNDS_SOURCE_USED'});
      await atomicReject(()=>saveReturn(editedOrder,2,1,edited),{code:'RETURN_FUNDS_SOURCE_USED'});
      await checkBackup();
    } else if (name === 'history-ngn') {
      const source = await order(2,2);
      accountId = 0;
      await collect(source,'4000');
      accountId = fixture.readTable('finance_account')[0].id;
      assert.equal(fixture.readTable('customer_fund_movement').length,0);
      await finance('desktop-finance-link-toggle',{enabled:1});
      const bankBefore = fixture.readTable('finance_transaction'), paymentsBefore = originalPayments(source);
      const returned = await saveReturn(source,1,1);
      assert.equal(returned.cashRefundableAmount,0);
      assert.equal(returned.fundsSettlement.allocations.length,2);
      assert.equal(returned.fundsSettlement.links.length,1,'one original payment and kind creates one history-review source across multiple lines');
      assert.equal(balance(),200000);
      assert.equal(sourceBalance(),200000);
      const fundEvidence = () => ['customer_fund_operation','customer_fund_source','customer_fund_movement'].map(table=>fixture.readTable(table));
      const beforeSave = fundEvidence();
      const same = await saveReturn(source,1,1,returned);
      assert.deepEqual(same.fundsSettlement.links,returned.fundsSettlement.links);
      assert.deepEqual(fundEvidence(),beforeSave);
      const firstBackup = (await store.queryBusinessBackupSnapshot()).snapshot;
      assert.deepEqual((await store.queryBusinessBackupInfo(firstBackup)).referenceErrors,[]);
      const firstSource = beforeSave[1].find(row=>row.id===same.fundsSettlement.links[0].sourceId);
      assert.equal(firstSource.origin_id,`${returned.returnNo}:${paymentsBefore.payments[0].id}:cash`);
      const rejectBackup = async (backup,change,message) => {
        const copy = structuredClone(backup);
        change(name=>snapshotTable(copy,name));
        await assert.rejects(()=>store.queryBusinessBackupInfo(resealSnapshot(copy)),{code:'BACKUP_INTEGRITY_INVALID',message});
      };
      const setReviewOrigin = (table, sourceId, originId) => {
        table('customer_fund_source').find(row=>row.id===sourceId).origin_id=originId;
        table('customer_fund_movement').find(row=>row.source_id===sourceId && row.movement_kind==='create').target_id=originId;
      };
      await rejectBackup(firstBackup,table=>setReviewOrigin(table,firstSource.id,`${firstSource.origin_id}#${firstSource.operation_id}`),/重建顺序/);
      let changed = await saveReturn(source,2,1,same);
      assert.equal(sourceBalance(),300000);
      assert.equal(balance(),300000);
      assert.equal(changed.cashRefundableAmount,0);
      const revisedBackup = (await store.queryBusinessBackupSnapshot()).snapshot;
      const revisedSource = snapshotTable(revisedBackup,'customer_fund_source').find(row=>row.origin_type==='return_history_review' && row.origin_id.includes('#'));
      assert.ok(revisedSource,'editing a previously saved review source records its operation id in the origin key');
      assert.equal(revisedSource.origin_id,`${firstSource.origin_id}#${revisedSource.operation_id}`);
      assert.notEqual(firstSource.operation_id,revisedSource.operation_id);
      assert.deepEqual((await store.queryBusinessBackupInfo(revisedBackup)).referenceErrors,[]);
      if (native) assert.equal((await store.queryBusinessBackupFile({destinationPath:path.join(fixture.root,'review-sequence-backup.json')})).verified,true);
      await rejectBackup(revisedBackup,table=>setReviewOrigin(table,revisedSource.id,`${firstSource.origin_id}#${firstSource.operation_id}`),/幂等资金操作/);
      await rejectBackup(revisedBackup,table=>{
        const operation = table('customer_fund_operation').find(row=>row.id===revisedSource.operation_id);
        const result = JSON.parse(operation.result_json);
        result.links.find(link=>link.sourceId===revisedSource.id).amountMinor+=100;
        operation.result_json=JSON.stringify(result);
      },/幂等资金操作/);
      await rejectBackup(revisedBackup,table=>{
        const operation = table('customer_fund_operation').find(row=>row.id===revisedSource.operation_id);
        const result = JSON.parse(operation.result_json);
        result.links=[];
        operation.result_json=JSON.stringify(result);
      },/幂等创建凭证/);
      await rejectBackup(revisedBackup,table=>{
        table('customer_fund_movement').find(row=>row.source_id===firstSource.id && row.target_type==='return_correction').target_id='different-return';
      },/等额冲销凭证/);
      changed = await saveReturn(source,1,1,changed);
      assert.equal(sourceBalance(),200000);
      assert.equal(balance(),200000);
      const currentLinks = changed.fundsSettlement.links;
      const currentFunds = fundEvidence();
      changed = await saveReturn(source,1,1,changed);
      assert.deepEqual(changed.fundsSettlement.links,currentLinks);
      assert.deepEqual(fundEvidence(),currentFunds);
      await checkBackup();
      for (const sourceRow of fixture.readTable('customer_fund_source')) {
        assert.equal(sourceRow.refundable,0,'missing receipt evidence cannot become cash refundable');
        const parseOrigin = require('../src/store/return-funds').parseReturnReviewOrigin;
        assert.deepEqual(parseOrigin(sourceRow.origin_id,sourceRow.operation_id),{returnNo:returned.returnNo,paymentId:paymentsBefore.payments[0].id,kind:'cash'});
        if (sourceRow.origin_id.includes('#')) assert.equal(parseOrigin(sourceRow.origin_id,'not-the-funding-operation'),null);
      }
      await atomicReject(()=>action('desktop-return-save',{...returnPayload(source,1,1,changed),refundDisposition:'offline',refundAccountId:accountId}),{code:'RETURN_REFUND_SOURCE_UNAVAILABLE'});
      checkClaims(source);
      await removeReturn(changed);
      assert.equal(sourceBalance(),0);
      assert.equal(balance(),0);
      await atomicReject(()=>removeReturn(changed),/不存在|撤销/);
      assert.deepEqual(originalPayments(source),paymentsBefore);
      assert.deepEqual(fixture.readTable('finance_transaction'),bankBefore);
      assert.equal(fixture.readTable('customer_refund').length,0);
      await checkBackup();
    }
    console.log(`RETURN_SOURCE_SEQUENCE_CASE_PASS ${name} ${native?'native':'sqljs'}`);
  } finally {
    const actual = path.resolve(fixture.root), temporary = path.resolve(require('node:os').tmpdir());
    assert.equal(path.dirname(actual),temporary);
    assert.ok(path.basename(actual).startsWith('business-manager-money-v2-runtime-'));
    fs.rmSync(actual,{recursive:true,force:true});
  }
}

(async()=>{
  if (selected) return runCase(selected);
  let failures = 0;
  for (const name of cases) {
    const result = spawnSync(process.execPath,[__filename,`--case=${name}`,...(native?['--native']:[])],{
      env:process.env,windowsHide:true,stdio:'inherit',timeout:90000
    });
    if (result.error) console.error(result.error.stack);
    if (result.status !== 0) failures++;
  }
  assert.equal(failures,0,`${failures} source sequence cases failed`);
  console.log('RETURN_SOURCE_SEQUENCE_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
