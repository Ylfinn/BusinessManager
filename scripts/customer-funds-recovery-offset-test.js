const assert = require('node:assert/strict');
const native = process.argv.includes('--native');
const monthlyTier = process.argv.includes('--monthly-tier');
if (native && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  }); process.exit(result.status ?? 1);
}
(async () => {
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'NGN', native, completeOnboarding: process.argv.includes('--ui-prepare') });
  const { store } = f;
  console.log('Recovery fixture:',f.root);
  const RealDate = Date;
  let clock = RealDate.parse('2026-06-15T12:00:00.000Z');
  global.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [clock])); } static now() { return clock; } };
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  const commission = (name, payload) => store.mutateCustomerCommissionInDatabase(`desktop-commission-${name}`, { ...payload, actor: 'admin', actorId: 1 });
  const finance = (name, payload) => store.mutateFinanceInDatabase(`desktop-finance-${name}`, { ...payload, actorId: 1, actorUsername: 'admin' });
  const draft = await commission('setup-revise', {});
  await commission('rule-save', { versionId: draft.versionId, name: 'Monthly paid commission', currencyCode: 'NGN', type: monthlyTier ? 'monthly_tier' : 'product_rate', basis: 'actual_payment', fulfillmentType: 'monthly',
    ...(monthlyTier ? { tierAlgorithm: 'volume', tiers: [{ minAmount: '0', maxAmount: null, ratePercent: 10 }] } : {}) });
  await commission('setup-confirm', { versionId: draft.versionId, confirmed: true });
  const category = await action('desktop-goods-category-save', { name: 'Offset goods' });
  await action('desktop-sales-rep-save', { name: 'Rep', baseSalary: '0', commissionRate: 0 });
  await action('desktop-customer-save', { name: 'Buyer', salesRep: 'Rep', returnBalance: '0', commissionBalance: '0' });
  let customerId = f.readTable('customer')[0].id,customerName='Buyer';
  const goods = await action('desktop-goods-save', { categoryId: category.id, name: 'Item', size: '8', color: 'NATURE', originalPrice: '1000', stock: 100, customerCommissionRate: 0.1 });
  await finance('account-save', { name: 'Bank', accountType: 'cash', currency: 'NGN', openingBalance: '0', openingDate: '2026-01-01' });
  const accountId = f.readTable('finance_account')[0].id;
  await finance('link-toggle', { enabled: 1 });
  let sequence = 0;
  const request = payload => ({ ...payload, customerId, actorId: 1, requestId: `offset-${++sequence}`,
    ledgerGeneration: f.readTable('app_meta').find(row => row.key === 'ledger_generation').value,
    expectedLedgerRevision: f.readTable('dashboard_revision')[0].revision });
  const funds = (suffix, payload) => store.mutateCustomerFundsInDatabase(`desktop-customer-funds-${suffix}`, request(payload));
  const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: 'Buyer', items: [{ goodsId: goods.id, quantity: 10 }], actor: 'admin' })).order;
  await funds('receive', { accountId, amount: '10000', orderAllocations: [{ orderNo: order.orderNo, amount: '10000' }] });
  assert.equal(f.readTable('order_payment')[0].commission_deferred, 100000);
  clock = RealDate.parse('2026-07-02T12:00:00.000Z');
  await commission('period-generate', { period: '2026-06' });
  await commission('period-review', { period: '2026-06', reason: 'Verified month' });
  const payable = f.readTable('customer_commission_payable').find(row => row.customer_id === customerId);
  await commission('payable-settle', { payableId: payable.id, settlementType: 'offline_paid', paymentChannel: 'finance_account', financeAccountId: accountId, reason: 'Commission actually paid' });
  await commission('period-close', { period: '2026-06', reason: 'Closed month' });
  await action('desktop-return-save', { customer: 'Buyer', sourceOrderNo: order.orderNo,
    items: [{ goodsId: goods.id, sourceOrderLineId: order.items[0].lineId, quantity: 10, unitPrice: '1000', size: '8', color: 'NATURE' }] });
  const balance = () => f.readTable('customer_commission_account').find(row => row.customer_id === customerId).recovery_balance;
  const returned = () => f.readTable('customer_return_account').find(row => row.customer_id === customerId).available_balance;
  assert.equal(balance(), 100000); assert.equal(returned(), 1000000);
  const mixed=process.argv.includes('--mixed');let clerk;
  if(mixed) {
    await action('desktop-return-save',{customer:'Buyer',priceOverrideReason:'Independent documented return',items:[{goodsId:goods.id,quantity:1,unitPrice:'1000',size:'8',color:'NATURE'}]});
    const opening=request({amount:'1000',sourceKind:'return_credit',refundable:false,evidence:'已核对不可现金退还的历史余额',receivedAt:'2026-01-01T00:00:00.000Z'});
    const reviewed=await store.mutateCustomerFundsInDatabase('desktop-customer-funds-opening',opening,{preview:true});
    await store.mutateCustomerFundsInDatabase('desktop-customer-funds-opening',{...opening,confirmed:true,evidenceFingerprint:reviewed.evidenceFingerprint});
    const role=await action('desktop-role-save',{name:'Refund clerk',code:'refund-clerk',scope:'all',permissions:['customerFundsRefund','financeEntry','accountDetails'],dataScopeFinanceAccounts:[accountId]});
    clerk=await action('desktop-user-save',{username:'clerk',nickname:'Clerk',roleId:role.id,role:'Refund clerk',password:'test-password',status:'启用'});
    const before=f.readTable('customer_fund_movement');
    await assert.rejects(store.mutateCustomerFundsInDatabase('desktop-customer-funds-offset-recovery',{...request({amount:'1000',sourceKind:'return_credit',reason:'Unauthorized offset'}),actorId:clerk.id,admin:true}),/管理员|权限/);
    assert.deepEqual(f.readTable('customer_fund_movement'),before);
  }
  if(process.argv.includes('--ui-prepare')) {global.Date=RealDate;console.log('OFFSET_UI_FIXTURE '+JSON.stringify({root:f.root,file:f.file,customerId,accountId}));return;}
  for (const amount of ['-50','0','50.5']) await assert.rejects(funds('offset-recovery', { amount, sourceKind: 'return_credit', reason: 'Invalid precision' }), /金额|奈拉/);
  await assert.rejects(store.mutateCustomerFundsInDatabase('desktop-customer-funds-offset-recovery', { ...request({amount:'1000',sourceKind:'return_credit',reason:'Untrusted identity'}), actorId:999 }), {code:'FORBIDDEN'});
  if (process.argv.includes('--partial')) {
    const monthly=process.argv.includes('--monthly');
    const next = await commission('rule-save', { name: 'First positive payment', type: 'order_tier', currencyCode: 'NGN',
      basis: 'full_order_first_positive_payment', fulfillmentType: monthly?'monthly':'instant_deduction', tiers: [{ minAmount: '0', maxAmount: null, ratePercent: 10 }] });
    await commission('rule-activate', { versionId: next.versionId, effectiveFrom: '2026-08-01', reason: 'Confirmed next month policy' });
    await commission('assignment-save', { versionId: next.versionId, scopeType: 'customer', customerId, effectiveFrom: '2026-08-01', reason: 'Customer policy' });
    const partial = request({ amount: '950', sourceKind: 'return_credit', reason: 'Explicit partial recovery' });
    await store.mutateCustomerFundsInDatabase('desktop-customer-funds-offset-recovery', partial);
    assert.equal(balance(), 5000); assert.equal(returned(), 905000);
    assert.equal((await store.mutateCustomerFundsInDatabase('desktop-customer-funds-offset-recovery', partial)).replayed, true);
    await assert.rejects(funds('offset-recovery', { amount: '51', sourceKind: 'return_credit', reason: 'Excess' }), { code: 'CUSTOMER_RECOVERY_OFFSET_INVALID' });
    const held = await funds('refund-draft', { amount:'100',recoveryOffset:'50',sourceKind:'return_credit',reason:'Pending refund with recovery' });
    await funds('refund-reserve',{refundId:held.refundId});
    clock = RealDate.parse('2026-08-02T12:00:00.000Z');
    const later = (await store.mutateDesktopOrderCreateInDatabase({ customer: 'Buyer', items: [{ goodsId: goods.id, quantity: 1 }], actor: 'admin' })).order;
    const pay = (cash, wallet = '0') => store.mutateOrderPaymentInDatabase({ orderNo: later.orderNo, cashAmount: cash, commissionDeduction: wallet,
      paymentTenders: [{ method: '现金', amount: cash, financeAccountId: accountId }], collection: true, actor: 'admin', actorId: 1 });
    await pay('900');
    const payment = f.readTable('order_payment').find(row => row.order_no === later.orderNo);
    assert.equal(payment.commission_earned, 10000); assert.equal(payment.commission_recovery_applied, 5000);
    assert.equal(payment.commission_auto_deduction, 0); assert.equal(payment.commission_wallet_credit, monthly?0:5000);
    assert.equal(payment.commission_deferred,monthly?5000:0);
    assert.equal(payment.amount, 90000); assert.equal(payment.remaining, 10000);
    const accrual=f.readTable('customer_commission_ledger').find(row=>row.payment_id===payment.id);
    assert.equal(accrual.wallet_amount,monthly?0:5000,'commission ledger must retain the posted payment fulfillment');
    assert.equal(accrual.deferred_amount,monthly?5000:0);
    assert.equal(accrual.recovery_delta,-5000);assert.equal(accrual.balance_delta,monthly?0:5000);
    assert.equal(accrual.earned_amount,accrual.deduction_amount+accrual.wallet_amount+accrual.deferred_amount-accrual.recovery_delta);
    assert.equal(balance(), 0);
    assert.equal(f.readTable('customer_commission_account')[0].available_balance, monthly?0:5000, 'posted fifty-naira wallet must not become one hundred');
    const financeCount=f.readTable('finance_transaction').length;
    await assert.rejects(funds('refund-pay',{refundId:held.refundId,accountId}),{code:'CUSTOMER_RECOVERY_OFFSET_INVALID'});
    assert.equal(f.readTable('finance_transaction').length,financeCount,'a changed recovery balance cannot partially pay the pending refund');
    await funds('refund-cancel',{refundId:held.refundId});
    assert.equal(f.readTable('customer_fund_source').reduce((sum,row)=>sum+row.reserved_minor,0),0);
    await pay(monthly?'100':'50', monthly?'0':'50');
    assert.equal(f.readTable('sales_order').find(row => row.order_no === later.orderNo).arrears_amount, 0);
    assert.equal(f.readTable('customer_commission_account')[0].available_balance, 0);
    if(monthly) {
      clock=RealDate.parse('2026-09-02T12:00:00.000Z');
      await commission('period-generate',{period:'2026-08'});await commission('period-review',{period:'2026-08',reason:'Verify exact fifty-naira deferred payment'});
      const due=f.readTable('customer_commission_payable').find(row=>row.period==='2026-08' && row.customer_id===customerId);
      assert.equal(due.net_payable,5000,'monthly payable must preserve the remainder after recovery');
      const listed=await store.queryDatabaseList({module:'commissionPayables',filters:{period:'2026-08',currencyCode:'NGN'},pageSize:50});
      const wire=require('../src/shared/money-wire');
      assert.equal(listed.amountFormatVersion,2);
      assert.equal(wire.envelope(listed,null).rows[0].netPayable,'50.00');
      const detail=await store.queryDatabaseList({module:'commissionPayableItems',filters:{payableId:due.id},pageSize:50});
      assert.equal(detail.amountFormatVersion,2);assert(detail.rows.every(row=>row.currencyCode==='NGN'));
      assert.equal(detail.rows.reduce((sum,row)=>sum+row.amount,0),5000,'payable evidence includes historical recovery and its offsets exactly once');
      const encodedItems=wire.envelope(detail,null);
      for(let index=0;index<detail.rows.length;index++)assert.equal(require('../src/shared/money').decimalToMinor(encodedItems.rows[index].amount,'NGN',{posting:false}),detail.rows[index].amount);
      await commission('payable-settle',{payableId:due.id,settlementType:'offline_paid',paymentChannel:'finance_account',financeAccountId:accountId,reason:'Actual fifty-naira commission payment'});
      assert.equal(f.readTable('finance_transaction').at(-1).amount,5000);
    }
    const saved=(await store.queryBusinessBackupSnapshot()).snapshot;
    await store.queryBusinessBackupInfo(saved);
    await require('./fixtures/backup-integrity.cjs').rejectsResignedBackup(store,saved,(snapshot)=>{
      const tables=Object.assign({},...Object.values(snapshot.modules).map(module=>module.tables));
      const row=tables.customer_commission_ledger.find(row=>row.payment_id===payment.id);
      row.wallet_amount=10000;row.balance_delta=10000;row.recovery_delta=-10000;row.recovery_amount=-10000;
    },/佣金付款.*不守恒/);
    console.log(`CUSTOMER_FUNDS_PARTIAL_RECOVERY_PASS ${native ? 'native' : 'sqljs'} ${f.root}`);
    global.Date = RealDate; return;
  }
  const refund = await funds('refund-draft', { amount: '9000', recoveryOffset: '1000', sourceKind: 'return_credit', reason: 'Return and recover paid commission' });
  await funds('refund-reserve', { refundId: refund.refundId });
  if(mixed) {
    const sources=new Map(f.readTable('customer_fund_source').map(row=>[row.id,row]));
    for(const row of f.readTable('customer_fund_movement').filter(row=>row.target_id===refund.refundId && row.movement_kind==='reserve'))assert.equal(sources.get(row.source_id).refundable,row.target_type==='refund'?1:0);
    await assert.rejects(store.mutateCustomerFundsInDatabase('desktop-customer-funds-refund-pay',{...request({refundId:refund.refundId,accountId}),actorId:clerk.id,admin:true}),/管理员|权限/);
  }
  assert.equal(f.readTable('customer_fund_source').reduce((sum, row) => sum + row.reserved_minor, 0), 1000000);
  const reservedBackup=(await store.queryBusinessBackupSnapshot()).snapshot;
  await store.queryBusinessBackupInfo(reservedBackup);
  // The paid commission is exactly 1,000 naira under both rules. Monthly-tier
  // periods record recovery explicitly; original product-rate periods omit it.
  const reservedTables=Object.assign({},...Object.values(reservedBackup.modules).map(module=>module.tables));
  const recoveryState=reservedTables.commission_return_state[0];
  assert.equal(recoveryState.deferred_recovery_amount,100000);
  const originalPeriods=Object.values(JSON.parse(recoveryState.period_targets_json));
  if(monthlyTier)assert.equal(originalPeriods.reduce((sum,row)=>sum+row.deferredRecovery,0),100000);
  else assert(originalPeriods.every(row=>!Object.hasOwn(row,'deferredRecovery')));
  const rejectRecoveryBackup=require('./fixtures/backup-integrity.cjs').rejectsResignedBackup;
  const allTables=snapshot=>Object.assign({},...Object.values(snapshot.modules).map(module=>module.tables));
  await rejectRecoveryBackup(store,reservedBackup,snapshot=>{allTables(snapshot).commission_return_state[0].deferred_recovery_amount=0;},monthlyTier?/期间累计目标.*SQL/:/累计递延追偿.*台账/);
  await rejectRecoveryBackup(store,reservedBackup,snapshot=>{
    const row=allTables(snapshot).commission_return_state[0];row.deferred_recovery_amount=0;row.period_targets_json='{}';
  },/期间累计目标缺失|累计递延追偿.*台账/);
  await rejectRecoveryBackup(store,reservedBackup,snapshot=>{
    const row=allTables(snapshot).commission_return_state[0],periods=JSON.parse(row.period_targets_json);
    Object.values(periods)[0].deferredRecovery=99900;row.period_targets_json=JSON.stringify(periods);
  },/期间累计目标.*SQL/);
  if(monthlyTier){
    await rejectRecoveryBackup(store,reservedBackup,snapshot=>{
      allTables(snapshot).commission_return_state[0].period_targets_json='{}';
    },/期间累计目标缺失/);
    await rejectRecoveryBackup(store,reservedBackup,snapshot=>{
      const row=allTables(snapshot).commission_return_state[0],periods=JSON.parse(row.period_targets_json);
      for(const period of Object.values(periods))delete period.deferredRecovery;
      row.period_targets_json=JSON.stringify(periods);
    },/期间累计目标.*SQL/);
  }else{
  await rejectRecoveryBackup(store,reservedBackup,snapshot=>{
    const tables=allTables(snapshot);
    const row=tables.customer_commission_ledger.find(row=>row.source_type==='return_order');
    const payload=JSON.parse(row.payload_json);delete payload.lineTargets;row.payload_json=JSON.stringify(payload);
  },/累计递延追偿缺少.*台账/);
  await rejectRecoveryBackup(store,reservedBackup,snapshot=>{
    const tables=allTables(snapshot);
    const row=tables.commission_return_state[0],periods=JSON.parse(row.period_targets_json);
    row.deferred_recovery_amount=0;Object.values(periods)[0].deferredRecovery=0;row.period_targets_json=JSON.stringify(periods);
  },/累计递延追偿.*台账/);
  await rejectRecoveryBackup(store,reservedBackup,snapshot=>{
    const row=allTables(snapshot).commission_return_state[0],periods=JSON.parse(row.period_targets_json);
    Object.values(periods)[0].deferredRecovery=100000;
    periods['2026-07']={earned:0,instantDeduction:0,walletCredit:0,deferred:0,recoveryApplied:0,eligibleBase:0,componentEarned:0};
    row.period_targets_json=JSON.stringify(periods);
  },/期间追偿字段部分缺失/);
  const explicitRecovery=structuredClone(reservedBackup),explicitState=allTables(explicitRecovery).commission_return_state[0];
  const explicitPeriods=JSON.parse(explicitState.period_targets_json);Object.values(explicitPeriods)[0].deferredRecovery=100000;
  explicitState.period_targets_json=JSON.stringify(explicitPeriods);
  await store.queryBusinessBackupInfo(require('./fixtures/backup-integrity.cjs').signSnapshot(explicitRecovery));
  }
  // Inject a late database failure after finance and recovery work; every row,
  // business counter and revision must roll back with the same transaction.
  const fs = require('node:fs');
  function sql(command) { const db = new f.SQL.Database(fs.readFileSync(f.file)); try { db.run(command); fs.writeFileSync(f.file, db.export()); } finally { db.close(); } }
  const guardedTables = ['customer_fund_source', 'customer_fund_movement', 'customer_fund_operation', 'customer_refund', 'customer_commission_account', 'customer_commission_ledger', 'finance_transaction', 'business_no_counter', 'dashboard_revision'];
  const before = Object.fromEntries(guardedTables.map(table => [table, f.readTable(table)]));
  sql("CREATE TRIGGER offset_failure BEFORE INSERT ON customer_fund_recovery_offset BEGIN SELECT RAISE(ABORT,'offset fault injection'); END");
  const paidRequest = request({ refundId: refund.refundId, accountId });
  await assert.rejects(store.mutateCustomerFundsInDatabase('desktop-customer-funds-refund-pay', paidRequest), /offset fault injection/);
  for (const table of guardedTables) assert.deepEqual(f.readTable(table), before[table], table + ' rollback');
  sql('DROP TRIGGER offset_failure');
  await store.mutateCustomerFundsInDatabase('desktop-customer-funds-refund-pay', paidRequest);
  assert.equal((await store.mutateCustomerFundsInDatabase('desktop-customer-funds-refund-pay', paidRequest)).replayed, true);
  assert.equal(balance(), 0); assert.equal(returned(), mixed?100000:0);
  assert.equal(f.readTable('commission_return_state')[0].deferred_recovery_amount,100000,'settling recovery must not erase the cumulative historical return target');
  if(process.argv.includes('--merge')) {
    const target=await action('desktop-customer-save',{name:'Merged buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
    await commission('customer-merge',{sourceCustomerId:customerId,targetCustomerId:target.id,reason:'Merge after a completed refund'});
    customerId=target.id;customerName='Merged buyer';
  }
  if(process.argv.includes('--reverse')) {
    const correction=await funds('refund-reverse',{refundId:refund.refundId,reason:'原退款登记有误，核对后更正'});
    assert.equal(balance(),100000);assert.equal(returned(),1000000);
    assert.equal(f.readTable('finance_transaction').find(row=>row.id===correction.financeTransactionId).amount,900000);
    assert.equal(f.readTable('customer_fund_source').reduce((sum,row)=>sum+row.available_minor+row.reserved_minor,0),1000000);
    const correctedBackup=(await store.queryBusinessBackupSnapshot()).snapshot;
    await store.queryBusinessBackupInfo(correctedBackup);
    await require('./fixtures/backup-integrity.cjs').rejectsResignedBackup(store,correctedBackup,(snapshot)=>{
      const tables=Object.assign({},...Object.values(snapshot.modules).map(module=>module.tables));
      tables.customer_commission_ledger.find(row=>row.source_type==='customer_fund_offset_reversal').status='cancelled';
      const account=tables.customer_commission_account.find(row=>row.customer_id===customerId && row.currency_code==='NGN');
      account.recovery_balance=0;account.payload_json=JSON.stringify({...JSON.parse(account.payload_json),recoveryBalance:0});
    },/更正.*追偿/);
    const replacement=await funds('refund-draft',{amount:'9000',recoveryOffset:'1000',sourceKind:'return_credit',reason:'重新核对后实际退款'});
    await funds('refund-reserve',{refundId:replacement.refundId});await funds('refund-pay',{refundId:replacement.refundId,accountId});
    assert.equal(balance(),0);assert.equal(returned(),0);
  }
  const bank = await store.queryDatabaseList({ module: 'financeAccounts', pageSize: 20 });
  assert.equal(bank.rows[0].balance, 0);
  const ledger = await store.queryDatabaseList({ module: 'returnAccountLedger', filters: { customerId, exactCustomer: customerName, currencyCode: 'NGN' }, pageSize: 100 });
  assert(!ledger.rows.some(row => row.type === '历史期初退货余额'), 'recovery offset must be recorded in the return balance ledger, not a fabricated opening');
  assert.equal(ledger.rows.find(row => row.type === '退货余额抵消追偿').amount, 100000);
  const backup = (await store.queryBusinessBackupSnapshot()).snapshot;
  await store.queryBusinessBackupInfo(backup);
  const { rejectsResignedBackup } = require('./fixtures/backup-integrity.cjs');
  await rejectsResignedBackup(store, backup, (_, tables) => { tables.customer_fund_recovery_offset[0].amount_minor += 100; }, /抵消|追偿/);
  console.log(`CUSTOMER_FUNDS_RECOVERY_OFFSET_PASS ${native ? 'native' : 'sqljs'} ${f.root}`);
  global.Date = RealDate;
})().catch(error => { console.error(error.code, error.stack); process.exitCode = 1; });
