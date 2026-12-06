'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
if (process.argv.includes('--native') && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(child.status ?? 1);
}
if (!process.argv.includes('--native')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const helper = require('./store-source-fixture.cjs');
const projection = require('../src/store/order-detail-display');
const native = require('../src/store/backup-native');
const stability = helper.captureStability(['src/store.js', 'src/store/order-detail-display.js', 'src/renderer/app.js'], [__filename]);
const directory = helper.fixtureDirectory('order-detail-display'), record = { name: 'order-detail-display', directory,
  engine: process.argv.includes('--native') ? 'native' : 'builtin', checks: [], qualification: 'Isolated real detail query and actual renderer normalization; no scale qualification.' };
let db;
(async () => {
  let bodyError;
  try {
    db = native.openNativeDatabase(path.join(directory, 'fixture.sqlite'));
    db.run(fs.readFileSync(path.join(__dirname, '../database/schema-v2.sql'), 'utf8'));
    const api = helper.compileStore('queryDetailFromDb', directory).api;
    const rendererSource = require('./fixtures/renderer-review-source.cjs')();
    for (const currency of ['NGN', 'USD', 'XOF']) {
      const full = { id: 1, orderNo: 'DISPLAY-' + currency, date: '2020-01-01 00:00:00', currencyCode: currency, salesRep: 'Original rep',
        customer: 'Original buyer', items: [{ goodsId: 7, lineId: 'line-' + currency, itemName: 'Returned item', size: '8', color: 'NATURE',
          unitPrice: 100, discount: 1, quantity: 5, amount: 500 }], paidAmount: 102400, arrearsAmount: 100000, orderAmount: 202400,
        commissionRuleSnapshot: { name: '原订单规则' }, paymentRecords: Array.from({ length: 1024 }, (_, index) => ({
          time: index % 2 ? '2021-02-03' : '2020-01-01 00:00:00', amount: index % 7 ? 100 : 0,
          cashAmount: index % 7 ? 80 : 0, returnDeductionAmount: index % 7 ? 10 : 0, commissionDeduction: index % 7 ? 10 : 0,
          remaining: 100000 - index, currencyCode: index % 2 ? currency : 'USD', recordedAction: true,
          customerCommissionRate: 0.06, customerCommissionRateLockedAt: '2020-01-01 00:00:00',
          salesCommissionRate: 0.07, salesCommissionRateLockedAt: '2020-01-01 00:00:00',
          source: index % 3 ? '历史收款' : '', method: index % 5 ? '原银行转账' : '',
          commissionRuleSnapshot: { name: '原收款规则', evidence: '历史快照'.repeat(1024) }, paymentTenders: [{ method: 'Original bank', amount: 80, currency }]
        })) };
      full.paidAmount = full.paymentRecords.reduce((sum, payment) => sum + payment.amount, 0);
      full.orderAmount = full.paidAmount + full.arrearsAmount;
      const payload = JSON.stringify(full);
      db.run('INSERT OR REPLACE INTO sales_order(id,order_no,sales_rep_key,payload_json) VALUES(1,$no,$rep,$payload)', { $no: full.orderNo, $rep: 'original rep', $payload: payload });
      const returnId = ['NGN', 'USD', 'XOF'].indexOf(currency) + 1;
      const returnRecord = { id: returnId, returnNo: 'RT-' + currency, date: '2020-02-01', sourceOrderNo: full.orderNo,
        customer: full.customer, salesRep: full.salesRep, currencyCode: currency, quantity: 2, grossReturnAmount: 200,
        deductionAmount: 0, receivableReduction: 200, items: [{ goodsId: 7, sourceOrderLineId: 'line-' + currency,
          itemName: 'Returned item', size: '8', color: 'NATURE', unitPrice: 100, quantity: 2, amount: 200 }] };
      db.run(`INSERT INTO return_order(id,return_no,return_date,source_order_no,customer,sales_rep,quantity,deduction_amount,receivable_reduction,payload_json)
        VALUES($id,$no,$date,$source,$customer,$rep,$quantity,$deduction,$reduction,$payload)`, {
        $id: returnId, $no: returnRecord.returnNo, $date: returnRecord.date, $source: full.orderNo, $customer: full.customer,
        $rep: full.salesRep, $quantity: returnRecord.quantity, $deduction: returnRecord.deductionAmount,
        $reduction: returnRecord.receivableReduction, $payload: JSON.stringify(returnRecord)
      });
      const request = { module: 'orders', businessNo: full.orderNo, includeReturns: true };
      const returnRequest = { module: 'returns', businessNo: returnRecord.returnNo };
      const pending = api.queryDetailFromDb(db, returnRequest);
      assert.equal(pending.returnDate, '2020-02-01');
      assert.equal(pending.recognitionDate, null, 'A return on a never-collected order has no financial recognition date');
      db.run("UPDATE sales_order SET accounting_date='2020-03-01',financial_effective=1 WHERE id=1");
      const original = api.queryDetailFromDb(db, request);
      assert.equal(original.returnRecords.length, 1);
      assert.equal(original.returnRecords[0].returnNo, returnRecord.returnNo);
      assert.deepEqual([original.returnRecords[0].returnDate,original.returnRecords[0].recognitionDate],['2020-02-01','2020-03-01']);
      assert.equal(api.queryDetailFromDb(db, returnRequest).recognitionDate,'2020-03-01');
      assert.equal(native.scalar(db,'SELECT payload_json FROM return_order WHERE id=$id',{$id:returnId}),JSON.stringify(returnRecord));
      const display = api.queryDetailFromDb(db, { ...request, paymentDisplayOnly: true });
      assert.equal(display.paymentRecords.length, 1024); assert.equal(display.paymentDisplayOnly, true);
      assert.deepEqual(display.commissionRuleSnapshot, original.commissionRuleSnapshot);
      assert.equal(display.paymentRecords[0].commissionRuleSnapshot, undefined);
      assert.equal(display.paymentRecords[0].paymentTenders, undefined);
      assert.deepEqual(api.queryDetailFromDb(db, request), original, 'A later print/editor read must still return all snapshots');
      assert.equal(native.scalar(db, 'SELECT payload_json FROM sales_order WHERE id=1'), payload, 'Projection must never change history');
      assert.equal(api.queryDetailFromDb(db, { ...request, paymentDisplayOnly: true, filters: { __scopeSalesReps: ['other rep'] } }), null);
      assert.equal(api.queryDetailFromDb(db, { ...request, paymentDisplayOnly: true, filters: { __scopeSalesReps: [] } }), null);
      const runtime = require('./fixtures/renderer-review-runtime.cjs')(rendererSource, { currency });
      vm.runInContext(rendererSource.source.match(/^const pad2 =[^\r\n]+/m)[0], runtime);
      vm.runInContext(rendererSource.source.match(/const formatDateTime =[^]*?\n\};/)[0], runtime);
      runtime.sortedOrderLineItems = items => [...items];
      runtime.orderLineDisplayName = item => item.itemName || item.name || '';
      runtime.loadFunctions('orderDetailRows', 'orderReturnRecords', 'orderDetailRowsWithReturns');
      const detailRows = runtime.orderDetailRowsWithReturns(original);
      assert.deepEqual(detailRows.map(row => [row.returned === true, row.quantity, row.amount, row.returnNo || '']), [
        [false, 3, 300, ''], [true, 2, 200, returnRecord.returnNo]
      ], 'A partial return keeps the remaining sale line and strikes through the returned quantity with its document reference');
      assert.equal(detailRows.reduce((sum, row) => sum + row.quantity, 0), 5);
      assert.equal(detailRows.reduce((sum, row) => sum + row.amount, 0), full.items[0].amount);
      runtime.customerCommissionRate = () => 0.99; runtime.orderSalesCommissionRate = () => 0.98;
      runtime.loadFunctions('paymentRecordCashAmount', 'paymentRecordReturnDeduction', 'paymentRecordCommissionDeduction',
        'paymentRecordTotalAmount', 'paymentRecordHasRecordedAction', 'paymentRecordIsFinancialActivity',
        'paymentCustomerCommissionRate', 'paymentSalesCommissionRate', 'ensurePaymentCommissionSnapshot', 'normalizedOrderPaymentRecords', 'paymentRowsForOrder');
      const originalRows = runtime.paymentRowsForOrder(original), displayRows = runtime.paymentRowsForOrder(display);
      assert.equal(displayRows.length, 1024, 'Zero collections remain visible without a synthetic extra payment');
      assert.deepEqual(displayRows, originalRows, 'Every date, amount, deduction, source, method and remaining amount stays identical');
      const wire = require('../src/shared/money-wire');
      const roundTrip = value => wire.transform(wire.envelope(value, currency), { direction: 'decode', currencyCode: currency });
      assert.deepEqual(runtime.paymentRowsForOrder(roundTrip(display)), runtime.paymentRowsForOrder(roundTrip(original)), 'Exact money IPC encoding preserves the same screen');
      const originalNormalized = runtime.normalizedOrderPaymentRecords(original), displayNormalized = runtime.normalizedOrderPaymentRecords(display);
      assert.deepEqual(displayNormalized.map(row => [row.customerCommissionRate, row.salesCommissionRate]), originalNormalized.map(row => [row.customerCommissionRate, row.salesCommissionRate]));
      assert.equal(JSON.stringify(display).length < JSON.stringify(original).length / 5, true, 'The display IPC must remove the large nested evidence');
      record.checks.push({ currency, passed: true, paymentCount: displayRows.length, fullBytes: Buffer.byteLength(JSON.stringify(original)), displayBytes: Buffer.byteLength(JSON.stringify(display)) });
    }
    assert.equal(projection.projectOrderPaymentDisplay(null), null);
    record.assertionsCompleted = true;
  } catch (error) { bodyError = error; }
  finally { await helper.finalize(record, bodyError, async () => { db?.close(); }, stability); }
})().catch(error => helper.failEarly(error, 'order-detail-display'));
