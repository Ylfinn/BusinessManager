'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { moneyContext } = require('../src/shared/money');
const { createMoneyV2RuntimeFixture } = require('./fixtures/money-v2-runtime.cjs');

async function runCurrency(currency) {
  let fixture;
  try {
    fixture = await createMoneyV2RuntimeFixture({ currency });
    const { store } = fixture;
    const actor = { actor: 'admin', actorId: 1 };
    const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, ...actor });
    const category = await action('desktop-goods-category-save', { name: `Return ${currency}` });
    await action('desktop-sales-rep-save', { name: `Rep ${currency}`, baseSalary: '0', commissionRate: 0 });
    await action('desktop-customer-save', { name: `Buyer ${currency}`, salesRep: `Rep ${currency}`, returnBalance: '0', commissionBalance: '0' });
    const customer = fixture.readTable('customer').find(row => row.name === `Buyer ${currency}`);
    const goods = await action('desktop-goods-save', { categoryId: category.id, name: `Item ${currency}`, size: '8', color: 'NATURE',
      originalPrice: '1000', stock: 20, customerCommissionRate: 0 });
    const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: customer.name,
      items: [{ goodsId: goods.id, quantity: 5 }], actor: 'admin' })).order;
    const returned = await action('desktop-return-save', { customer: customer.name, sourceOrderNo: order.orderNo,
      items: [{ goodsId: goods.id, sourceOrderLineId: order.items[0].lineId, size: '8', color: 'NATURE', quantity: 3, unitPrice: '1000' }] });
    const factor = Number(moneyContext(currency).factor);
    const expectedReduction = 3000 * factor;
    const expectedArrears = 2000 * factor;
    const savedOrder = fixture.readTable('sales_order').find(row => row.order_no === order.orderNo);
    const returnAccount = fixture.readTable('customer_return_account').find(row => row.customer_id === customer.id && row.currency_code === currency);
    assert.equal(returned.row.receivableReduction, expectedReduction, `${currency} return reduces the original receivable`);
    assert.equal(returned.row.deductionAmount, 0, `${currency} unpaid goods do not create return credit`);
    assert.equal(savedOrder.arrears_amount, expectedArrears, `${currency} remaining debt equals the two retained units`);
    assert.equal(returnAccount?.available_balance || 0, 0, `${currency} customer balance stays unchanged`);
    assert.equal(fixture.readTable('order_payment').filter(row => row.order_no === order.orderNo).length, 0, 'return does not fabricate payment');
    assert.equal(savedOrder.financial_effective, 0, 'return alone must not financially activate the order');
    if (process.argv.includes('--financial-inactive')) {
      const report = await store.queryTodayReportData({ date: returned.row.date.slice(0, 10) });
      const overview = report.overviewByCurrency.find(row => row.currencyCode === currency);
      assert(overview, `${currency} daily overview must exist`);
      assert.equal(overview.returnCount, 0, 'returns from never-collected orders must remain outside financial statistics');
      assert.equal(Number(overview.salesAmount), 0);
      assert.equal(Number(overview.returnAmount), 0);
      assert.equal(Number(overview.netSalesAmount), 0, 'uncollected returns must not create negative financial sales');
      await store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, cashAmount: '2000', collection: true, actor: 'admin', actorId: 1 });
      const receiptDate = fixture.readTable('order_payment').find(row => row.order_no === order.orderNo).pay_time.slice(0, 10);
      const recognized = await store.queryTodayReportData({ date: receiptDate });
      const recognizedOverview = recognized.overviewByCurrency.find(row => row.currencyCode === currency);
      assert.equal(recognizedOverview?.returnCount, 1, 'returns on an unpaid source order enter financial statistics on first collection date');
      assert.equal(Number(recognizedOverview.returnAmount), 3000);
      assert.equal(Number(recognizedOverview.netSalesAmount), 2000);
      assert.equal(Number(recognized.returnItems[0].amount), 3000, 'return retains its saved price while reporting the separate recognition date');
    }
    if (process.argv.includes('--unlinked-return')) {
      const unlinked = await action('desktop-return-save', { customer: customer.name, priceOverrideReason: '核对无原单退货的独立账户入账',
        items: [{ goodsId: goods.id, size: '8', color: 'NATURE', quantity: 1, unitPrice: '1000' }] });
      const saved = fixture.readTable('return_order').find(row => row.return_no === unlinked.returnNo);
      assert.equal(saved.receivable_reduction, 0);
      assert.equal(JSON.parse(saved.payload_json).unlinkedReturn, true);
      assert.equal(fixture.readTable('sales_order').find(row => row.order_no === order.orderNo).return_receivable_reduction, expectedReduction,
        'unlinked returns must not modify any order receivable');
      assert.equal(fixture.readTable('customer_return_account').find(row => row.customer_id === customer.id && row.currency_code === currency).available_balance, 1000 * factor,
        'an unlinked return credits the selected customer account');
      await store.queryBusinessBackupInfo();
    }
    if (currency === 'USD' || currency === 'XOF') {
      const name = 'Original title';
      const originalCategory = await action('desktop-goods-category-save', { name });
      const isDollar = currency === 'USD';
      const product = await action('desktop-goods-save', {categoryId:originalCategory.id, name, size:'12', color:'NATURE', stock:5, originalPrice:isDollar?'12.34':'13'});
      const original = (await store.mutateDesktopOrderCreateInDatabase({...actor, customer:customer.name, items:[{goodsId:product.id,quantity:5}]})).order;
      await store.mutateOrderPaymentInDatabase({...actor, orderNo:original.orderNo, collection:true, cashAmount:isDollar?'30.85':'32'});
      const beforePayments = fixture.readTable('order_payment').filter(row=>row.order_id===original.id);
      const receipt = await action('desktop-return-save',{customer:customer.name,sourceOrderNo:original.orderNo,
        items:[{goodsId:product.id,sourceOrderLineId:original.items[0].lineId,quantity:3}]});
      const persisted = fixture.readTable('return_order').find(row=>row.return_no===receipt.returnNo);
      const rowData = JSON.parse(persisted.payload_json);
      assert.deepEqual([rowData.grossReturnAmount,persisted.receivable_reduction,rowData.returnAccountCreditAmount,rowData.offlineRefundAmount],
        isDollar?[3702,3085,617,0]:[39,33,6,0]);
      assert.deepEqual(fixture.readTable('order_payment').filter(row=>row.order_id===original.id),beforePayments);
      assert.equal(fixture.readTable('sales_order').find(row=>row.id===original.id).arrears_amount,0);
      const backup = await store.queryBusinessBackupSnapshot();
      await store.queryBusinessBackupInfo(backup.snapshot);
      const previousName=fixture.readTable('sales_order_item').find(row=>row.order_id===original.id).item_name;
      assert.equal(previousName,name);
      await action('desktop-goods-category-save',{...JSON.parse(fixture.readTable('goods_category').find(row=>row.id===originalCategory.id).payload_json),name:'Renamed category'});
      const detail=await store.queryDatabaseList({module:'orderItemDetails',filters:{orderNo:original.orderNo},page:1,pageSize:10});
      assert.equal(detail.rows.find(row=>row.orderNo===original.orderNo)?.itemName,name);
    }
    console.log(`RETURN_RECEIVABLE_CURRENCY_PASS ${currency}`);
  } finally {
    const root = path.resolve(fixture?.root || process.env.BUSINESS_MANAGER_USER_DATA || '');
    if (fixture?.root) {
      const tempRoot = fs.realpathSync(os.tmpdir());
      if (path.dirname(root) !== tempRoot || !path.basename(root).startsWith('business-manager-money-v2-runtime-')
        || fs.realpathSync(root) !== root) throw new Error(`Refusing unverified fixture cleanup: ${root}`);
      fs.rmSync(root, { recursive: true, force: true });
      console.log(`TEMP_FIXTURE_CLEANED=${root}`);
    }
  }
}

(async () => {
  const currency = process.argv.find(argument => argument.startsWith('--currency='))?.slice(11);
  for (const code of currency ? [currency] : ['USD', 'XOF']) await runCurrency(code);
})().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
