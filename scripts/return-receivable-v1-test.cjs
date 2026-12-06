'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { moneyContext } = require('../src/shared/money');
const { createMoneyV2RuntimeFixture } = require('./fixtures/money-v2-runtime.cjs');
const { planMoneyMigration } = require('../src/store/money-migration');

const currency = process.argv.find(argument => argument.startsWith('--currency='))?.split('=')[1] || 'NGN';
const factor = 10 ** moneyContext(currency).minorDigits;
let fixtureRoot = '';
let fixture;

(async () => {
  try {
    fixture = await createMoneyV2RuntimeFixture({
      currency,
      beforeMigration: async store => {
        fixtureRoot = process.env.BUSINESS_MANAGER_USER_DATA;
        const actor = { actor: 'admin', actorId: 1 };
        const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, ...actor });
        const category = await action('desktop-goods-category-save', { name: `V1 return ${currency} category` });
        await action('desktop-sales-rep-save', { name: `V1 return ${currency} rep`, baseSalary: 0, commissionRate: 0 });
        await action('desktop-customer-save', { name: `V1 return ${currency} buyer`, salesRep: `V1 return ${currency} rep`, returnBalance: 0, commissionBalance: 0 });
        const state = await store.loadState();
        const customer = state.customers.find(row => row.name === `V1 return ${currency} buyer`);
        const goods = await action('desktop-goods-save', { categoryId: category.id, name: `V1 return ${currency} item`, size: '8', color: 'NATURE',
          originalPrice: 1000, stock: 20, customerCommissionRate: 0 });
        const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: customer.name,
          items: [{ goodsId: goods.id, quantity: 5 }], actor: 'admin' })).order;
        const returned = await action('desktop-return-save', { sourceOrderNo: order.orderNo, customer: customer.name,
          items: [{ goodsId: goods.id, sourceOrderLineId: order.items[0].lineId, size: '8', color: 'NATURE', quantity: 3, unitPrice: 1000 }] });

        assert.equal(returned.row.receivableReduction, 3000);
        assert.equal(returned.row.deductionAmount, 0);
        const detail = (await store.queryDatabaseDetail({ module: 'orders', businessNo: order.orderNo })).row;
        assert.equal(detail.arrearsAmount, 2000);
        assert.equal(detail.returnReceivableReduction, 3000);
        assert.equal((await store.loadState()).customers.find(row => row.id === customer.id).returnBalance, 0);

        const backup = await store.queryBusinessBackupSnapshot();
        const plan = planMoneyMigration(backup, { confirmSingleCurrencyLegacy: true });
        assert.equal(plan.canConvert, true, JSON.stringify(plan.issues));
        const tables = plan.proposedBackup.snapshot.modules.business.tables;
        const migratedOrder = tables.sales_order.find(row => row.order_no === order.orderNo);
        const migratedReturn = tables.return_order.find(row => row.return_no === returned.row.returnNo);
        assert.equal(migratedOrder.return_receivable_reduction, 3000 * factor);
        assert.equal(JSON.parse(migratedOrder.payload_json).returnReceivableReduction, 3000 * factor);
        assert.equal(migratedReturn.receivable_reduction, 3000 * factor);
        assert.equal(JSON.parse(migratedReturn.payload_json).receivableReduction, 3000 * factor);
        return {};
      }
    });

    const upgraded = await fixture.store.queryBusinessBackupSnapshot();
    const upgradedTables = upgraded.snapshot.modules.business.tables;
    assert.equal(upgraded.snapshot.amountFormatVersion, 2);
    assert.equal(upgradedTables.sales_order.find(row => row.order_no && JSON.parse(row.payload_json).returnReceivableReduction > 0).return_receivable_reduction, 3000 * factor);
    assert.equal(upgradedTables.return_order.find(row => JSON.parse(row.payload_json).receivableReduction > 0).receivable_reduction, 3000 * factor);
    console.log(`RETURN_RECEIVABLE_V1_MIGRATION_PASS ${currency}`);
  } catch (error) {
    console.error(error.stack || error);
    process.exitCode = 1;
  } finally {
    const candidate = fixtureRoot || fixture?.root;
    if (candidate) {
      const root = path.resolve(candidate);
      const tempRoot = fs.realpathSync(os.tmpdir());
      if (path.dirname(root) !== tempRoot || !path.basename(root).startsWith('business-manager-money-v2-runtime-')
        || fs.realpathSync(root) !== root) throw new Error(`Refusing unverified fixture cleanup: ${root}`);
      fs.rmSync(root, { recursive: true, force: true });
      console.log(`TEMP_FIXTURE_CLEANED=${root}`);
    }
  }
})().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
