'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const run = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(run.status ?? 1);
}
const currency = process.argv.find(argument => argument.startsWith('--currency='))?.split('=')[1] || 'NGN';
const thousandMinor = currency === 'XOF' ? 1000 : 100000;
const RealDate = Date;
let clock = '2026-10-01T12:00:00.000Z';
global.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [clock])); } };

async function main() {
  const fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency, native });
  const { store, readTable } = fixture;
  const actor = { actor: 'admin', actorId: 1, actorUsername: 'admin' };
  const action = (name, payload) => store.mutateActionInDatabase('desktop-' + name, { ...payload, ...actor });
  const checks = [];
  const verify = async (label, operation) => {
    try { await operation(); checks.push({ label, passed: true }); }
    catch (error) { checks.push({ label, passed: false, error: error.message }); }
  };
  try {
    await action('sales-rep-save', { name: 'Finance rep', baseSalary: '0', commissionRate: 0.1 });
    const category = await action('goods-category-save', { name: 'Fix28 finance' });
    const goods = await action('goods-save', { categoryId: category.id, name: 'Finance goods', size: '8', color: 'NATURE', originalPrice: '1000', stock: 100 });
    const buyer = async name => action('customer-save', { name, salesRep: 'Finance rep' });
    const order = async (customer, quantity) => (await store.mutateDesktopOrderCreateInDatabase({ ...actor, customer: customer.name, items: [{ goodsId: goods.id, quantity }] })).order;
    const pay = (source, cashAmount, returnDeduction = '0') => store.mutateOrderPaymentInDatabase({ ...actor, orderNo: source.orderNo, collection: true, cashAmount, returnDeduction });
    const returned = async (customer, source = null, refundDisposition = 'return-account') => (await action('return-save', {
      customer: customer.name, sourceOrderNo: source?.orderNo || '', refundDisposition,
      priceOverrideReason: 'Verified customer return reason',
      items: [{ goodsId: goods.id, size: '8', color: 'NATURE', quantity: 1, unitPrice: '1000', ...(source && { sourceOrderLineId: source.items[0].lineId }) }]
    })).row;
    const remove = row => action('return-delete', { id: row.id, returnNo: row.returnNo });
    const empty = await buyer('Unpaid buyer');
    const unpaid = await order(empty, 2);
    await returned(empty, unpaid);
    clock = '2026-11-01T12:00:00.000Z';
    await pay(unpaid, '0');
    await verify('F01 no earned sales commission means no reversal', async () => {
      const events = readTable('money_financial_event').filter(row => row.customer_id === empty.id);
      assert(events.length > 0);
      assert(events.every(row => Number(row.sales_commission) === 0), JSON.stringify(events.map(row => [row.event_type, row.sales_commission])));
    });
    const cashBuyer = await buyer('Offline buyer');
    const cashOrder = await order(cashBuyer, 1);
    await pay(cashOrder, '1000');
    clock = '2026-11-02T12:00:00.000Z';
    if (currency === 'NGN') {
      await returned(cashBuyer, cashOrder, 'offline');
      await verify('F02 manual cash refund enters actual refunds once', async () => {
        assert.equal(readTable('money_financial_event').filter(row => row.customer_id === cashBuyer.id).reduce((sum, row) => sum + row.refund_amount, 0), thousandMinor);
      });
      await verify('F04 direct cash refund does not create negative opening', async () => {
        const ledger = await store.queryDatabaseList({ module: 'returnAccountLedger', filters: { exactCustomer: cashBuyer.name, customerId: cashBuyer.id, currencyCode: currency } });
        assert.equal(ledger.summary.availableBalance, 0);
        assert(ledger.rows.every(row => row.previous >= 0 && row.current >= 0), JSON.stringify(ledger.rows));
      });
    } else {
      await verify('Unsupported non-NGN offline refund remains atomically rejected', async () => {
        const before = Object.fromEntries(['return_order', 'customer_return_account', 'order_payment', 'goods', 'audit_log'].map(table => [table, readTable(table)]));
        await assert.rejects(() => returned(cashBuyer, cashOrder, 'offline'), /NGN.*线下退款/);
        assert.deepEqual(Object.fromEntries(Object.keys(before).map(table => [table, readTable(table)])), before);
      });
    }
    const statusBuyer = await buyer('Status buyer');
    const statusOrder = await order(statusBuyer, 2);
    const statusReturn = await returned(statusBuyer, statusOrder);
    await pay(statusOrder, '1000');
    await remove(statusReturn);
    await verify('F05 return cancellation restores outstanding order status', async () => {
      const saved = readTable('sales_order').find(row => row.id === statusOrder.id);
      assert.equal(saved.arrears_amount, thousandMinor);
      assert.equal(saved.status, '待付款');
    });
    const creditBuyer = await buyer('Credit dependency buyer');
    const credit = await returned(creditBuyer);
    clock = '2026-11-03T12:00:00.000Z';
    const creditOrder = await order(creditBuyer, 1);
    await pay(creditOrder, '0', '1000');
    clock = '2026-11-04T12:00:00.000Z';
    await returned(creditBuyer);
    await verify('F06 later credit cannot fund past consumed credit cancellation', async () => {
      const before = Object.fromEntries(['return_order', 'customer_return_account', 'order_payment', 'goods'].map(table => [table, readTable(table)]));
      const preflight = await store.queryReturnDeleteBlockReason({ id: credit.id, returnNo: credit.returnNo });
      assert.match(preflight.reason, /退货余额被使用|待管理员核对/);
      assert.equal(preflight.counts.currencyCode, currency);
      assert(!preflight.reason.includes('100000'));
      await assert.rejects(() => remove(credit), /退货余额被使用|后来新增余额不能解除原依赖|历史来源待核对/);
      assert.deepEqual(Object.fromEntries(Object.keys(before).map(table => [table, readTable(table)])), before);
    });
    const instantBuyer = await buyer('Same second dependency');
    const instantCredit = (await action('return-save', { customer: instantBuyer.name, priceOverrideReason: 'Two returned items', items: [
      { goodsId: goods.id, size: '8', color: 'NATURE', quantity: 2, unitPrice: '1000' }
    ] })).row;
    const instantOrder = await order(instantBuyer, 2);
    await pay(instantOrder, '0', '2000');
    await returned(instantBuyer);
    await returned(instantBuyer);
    await verify('F06 same-second consumption uses persisted audit sequence', async () => {
      await assert.rejects(() => remove(instantCredit), /退货余额被使用|历史|依赖/);
    });
    await verify('F06 editing consumed credit cannot borrow later receipts', async () => {
      await assert.rejects(() => action('return-save', { id: instantCredit.id, returnNo: instantCredit.returnNo,
        customer: instantBuyer.name, priceOverrideReason: 'Reduce previously consumed credit',
        items: [{ goodsId: goods.id, size: '8', color: 'NATURE', quantity: 1, unitPrice: '1000' }] }), /后续业务|历史退货来源/);
    });
    const unusedBuyer = await buyer('Unused credit control');
    const unusedCredit = await returned(unusedBuyer);
    await verify('F06 unused credit can still be cancelled', () => remove(unusedCredit));
    const batchBuyer = await buyer('Batch unused credit');
    const batchFirst = await returned(batchBuyer);
    clock = '2026-11-05T12:00:00.000Z';
    const batchSecond = await returned(batchBuyer);
    await verify('F06 batch preflight evaluates the whole cancellation', async () => {
      const preview = await store.queryReturnDeleteBlockReason({ returnNos: [batchFirst.returnNo, batchSecond.returnNo] });
      assert.equal(preview.reason, '');
      assert.equal(preview.counts.targetCount, 2);
      await remove(batchFirst); await remove(batchSecond);
      assert.equal(readTable('customer_return_account').find(row => row.customer_id === batchBuyer.id).available_balance, 0);
    });
    const mergedSource = await buyer('Merged consumed source'), mergedTarget = await buyer('Merged credit target');
    clock = '2026-11-06T12:00:00.000Z';
    const mergedCredit = await returned(mergedSource);
    clock = '2026-11-07T12:00:00.000Z';
    await pay(await order(mergedSource, 1), '0', '1000');
    clock = '2026-11-08T12:00:00.000Z';
    await returned(mergedTarget);
    await store.mutateCustomerCommissionInDatabase('desktop-commission-customer-merge', { ...actor, sourceCustomerId: mergedSource.id,
      targetCustomerId: mergedTarget.id, reason: 'Confirmed same business identity' });
    await verify('F06 merged replacement balances do not erase old consumption', async () => {
      const before = readTable('customer_return_account');
      await assert.rejects(() => remove(mergedCredit), /余额|历史|核对|依赖/);
      assert.deepEqual(readTable('customer_return_account'), before);
    });
    const editedBuyer = await buyer('Later edit dependency');
    clock = '2026-11-09T12:00:00.000Z';
    const editedFirst = await returned(editedBuyer), editedSecond = await returned(editedBuyer);
    await pay(await order(editedBuyer, 2), '0', '2000');
    clock = '2026-11-10T12:00:00.000Z';
    await returned(editedBuyer);
    await action('return-save', { id: editedSecond.id, returnNo: editedSecond.returnNo, customer: editedBuyer.name,
      priceOverrideReason: 'Later additional item confirmed', items: [{ goodsId: goods.id, size: '8', color: 'NATURE', quantity: 2, unitPrice: '1000' }] });
    await verify('F06 later increase of an old return cannot backfill past consumption', async () => {
      const before = Object.fromEntries(['return_order', 'customer_return_account', 'order_payment', 'goods', 'audit_log'].map(table => [table, readTable(table)]));
      const preview = await store.queryReturnDeleteBlockReason({ id: editedFirst.id, returnNo: editedFirst.returnNo });
      assert.match(preview.reason, /余额被使用|历史|核对|依赖/);
      await assert.rejects(() => remove(editedFirst), /余额|历史|核对|依赖/);
      assert.deepEqual(Object.fromEntries(Object.keys(before).map(table => [table, readTable(table)])), before);
    });
    await verify('F06 an unused later increase can be reduced without undoing original consumption', async () => {
      await action('return-save', { id: editedSecond.id, returnNo: editedSecond.returnNo, customer: editedBuyer.name,
        priceOverrideReason: 'Remove only the unused later addition', items: [{ goodsId: goods.id, size: '8', color: 'NATURE', quantity: 1, unitPrice: '1000' }] });
      assert.equal(readTable('customer_return_account').find(row => row.customer_id === editedBuyer.id).available_balance, thousandMinor);
      await assert.rejects(() => remove(editedSecond), /余额|历史|核对|依赖/);
    });
    const cancelledBuyer = await buyer('Cancelled consumption control');
    const cancelledCredit = await returned(cancelledBuyer);
    const cancelledOrder = await order(cancelledBuyer, 1);
    await pay(cancelledOrder, '0', '1000');
    await action('order-delete', { id: cancelledOrder.id, orderNo: cancelledOrder.orderNo, reason: 'Cancel the original consumption' });
    await verify('F06 verified cancellation of consumption releases its original credit', async () => {
      const preview = await store.queryReturnDeleteBlockReason({ id: cancelledCredit.id, returnNo: cancelledCredit.returnNo });
      assert.equal(preview.reason, '');
      await remove(cancelledCredit);
      assert.equal(readTable('customer_return_account').find(row => row.customer_id === cancelledBuyer.id).available_balance, 0);
    });
    const restoredBuyer = await buyer('Restored consumption dependency');
    const restoredCredit = await returned(restoredBuyer);
    const restoredOrder = await order(restoredBuyer, 1);
    await pay(restoredOrder, '0', '1000');
    await action('order-delete', { id: restoredOrder.id, orderNo: restoredOrder.orderNo, reason: 'Temporarily cancel original consumption' });
    await verify('F06 restoring a cancelled order restores its consumption dependency', async () => {
      assert.equal((await store.queryReturnDeleteBlockReason({ id: restoredCredit.id, returnNo: restoredCredit.returnNo })).reason, '');
      await action('order-restore', { id: restoredOrder.id, orderNo: restoredOrder.orderNo, reason: 'Restore the original consumption' });
      await returned(restoredBuyer);
      const before = readTable('customer_return_account');
      assert.match((await store.queryReturnDeleteBlockReason({ id: restoredCredit.id, returnNo: restoredCredit.returnNo })).reason, /余额被使用|历史|核对|依赖/);
      await assert.rejects(() => remove(restoredCredit), /余额|历史|核对|依赖/);
      assert.deepEqual(readTable('customer_return_account'), before);
    });
    console.log(JSON.stringify({ currency, engine: native ? 'native' : 'sqljs', checks }, null, 2));
    assert(checks.every(check => check.passed), 'Return finance regression failed');
  } finally {
    global.Date = RealDate;
    await store.closeStoreWorkerConnections();
    const root = path.resolve(fixture.root);
    assert.equal(fs.realpathSync(root), root);
    assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir()));
    assert(path.basename(root).startsWith('business-manager-money-v2-runtime-'));
    fs.rmSync(root, { recursive: true });
  }
  console.log('FIX28_RETURN_FINANCE_PASS');
}

main().catch(error => { global.Date = RealDate; console.error(error.stack || error); process.exitCode = 1; });
