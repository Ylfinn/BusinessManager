const assert=require('node:assert/strict'),native=process.argv.includes('--native');
if(native&&!process.versions.electron){const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(result.status??1);}
(async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native}),store=f.store;
  const act=(name,payload)=>store.mutateFinanceInDatabase('desktop-finance-'+name,{...payload,actorId:1,actorUsername:'admin'});
  const categories=await store.queryDatabaseList({module:'financeCategories',filters:{direction:'income',manualOnly:true},pageSize:100});
  const categoryId=categories.rows[0].id;
  for(const [currency,amount] of [['USD','12.34'],['NGN','150'],['XOF','1000']]) {
    await act('account-save',{name:currency+' bank',accountType:'cash',currency,openingBalance:'0',openingDate:'2026-09-01'});
    const accountId=f.readTable('finance_account').find(row=>row.currency===currency).id;
    await act('transaction-post',{accountId,currency,amount,transactionType:'income',categoryId,occurredAt:'2026-09-15',note:'Report evidence'});
    assert(f.readTable('audit_log').some(row=>row.summary.endsWith(`${currency} ${amount}`)),`${currency} audit uses major-unit display`);
  }
  const report=await store.queryFinanceReportData({filters:{startDate:'2026-09-01',endDate:'2026-09-30'}});
  const paymentAccounts=await store.queryDatabaseList({module:'financePaymentAccounts'});
  assert.deepEqual(new Set(paymentAccounts.rows.map(row=>row.currency)),new Set(['USD','NGN','XOF']));
  const ngnAccounts=await store.queryDatabaseList({module:'financePaymentAccounts',filters:{currencyCode:'NGN'}});
  assert.equal(ngnAccounts.rows.length,1);assert.equal(ngnAccounts.rows[0].currency,'NGN');
  assert.equal(report.amountFormatVersion,2);assert.equal(report.amountEncoding,'decimal');
  assert.equal(report.accounts.find(row=>row.currency==='USD').balance,'12.34');
  assert.equal(report.accounts.find(row=>row.currency==='NGN').balance,'150.00');
  assert.equal(report.ledger.find(row=>row.currency==='USD').amount,'12.34');
  assert.equal(report.summaries.find(row=>row.currency==='USD').income,'12.34');
  assert.equal(report.summaries.find(row=>row.currency==='NGN').netChange,'150.00');
  const batches=[];
  const streamed=await store.queryFinanceReportData({filters:{startDate:'2026-09-01',endDate:'2026-09-30'},onLedgerBatch:async(rows,meta)=>{assert.equal(meta.amountFormatVersion,2);batches.push(...rows);}});
  assert.deepEqual(batches,report.ledger);assert.deepEqual(streamed.ledger,[]);assert.deepEqual(streamed.summaries,report.summaries);
  const wire=require('../src/shared/money-wire');
  for(const module of ['financeAccounts','financeLedger','financePeriodDetail']) {
    const rows=await store.queryDatabaseList({module,filters:{period:'2026-09',periodKey:'2026-09'},pageSize:100});
    assert.equal(rows.amountFormatVersion,2);wire.envelope(rows,null);
  }
  const actuals={USD:'12.34',NGN:'150',XOF:'1000'};
  const count=f.readTable('finance_transaction').length;
  await act('period-close-month',{periodKey:'2026-09',financePeriodCloseAuthorized:true,accounts:f.readTable('finance_account').map(row=>({accountId:row.id,actualBalance:actuals[row.currency],reason:''}))});
  assert.equal(f.readTable('finance_transaction').length,count,'unchanged balances do not create cross-currency adjustments');
  const snapshots=f.readTable('finance_period_account_snapshot');
  assert.equal(snapshots.find(row=>row.currency==='XOF').actual_balance,1000);
  assert.equal(snapshots.find(row=>row.currency==='USD').actual_balance,1234);
  const selected=await store.queryFinanceReportData({filters:{accountId:f.readTable('finance_account').find(row=>row.currency==='USD').id,currency:'USD',startDate:'2026-09-01',endDate:'2026-09-30'}});
  assert.equal(selected.reconciliations.length,1);assert.equal(selected.periods.length,1);
  for(const section of [selected.accounts,selected.ledger,selected.reconciliations,selected.summaries,selected.periods[0].accounts,selected.periods[0].currencySummaries])assert(section.length && section.every(row=>row.currency==='USD'));
  console.log('MONEY_V2_FINANCE_REPORT_PASS',native?'native':'sqljs',f.root);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
