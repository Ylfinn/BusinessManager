'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit', timeout: 90000
  });
  if (child.error) console.error(child.error);
  process.exit(child.status ?? 1);
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-fix28-legacy-return-'));
Object.assign(process.env, { BUSINESS_MANAGER_USER_DATA: root, BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1', BUSINESS_MANAGER_NEW_LEDGER_V2: '0',
  BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: native || process.argv.includes('--builtin') ? '0' : '1', BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE: process.argv.includes('--builtin') ? '1' : '0' });
const originalLoad = Module._load;
Module._load = function(name, ...args) { return name === 'electron' ? { app: { getPath: () => root } } : originalLoad.call(this, name, ...args); };
const store = require('../src/store');
let failure;
const checks = [];
async function main() {
  try {
    const state = await store.loadState();
    state.orders = [];
    state.sampleRecords = [];
    state.inventoryMoves = [];
    state.stockHistory = [];
    state.financialAdjustments = [];
    state.auditLog = [];
    state.salesReps = [{ id: 1, name: 'Legacy rep', commissionRate: 0 }];
    state.customers = [1, 2].map(id => ({ id, name: 'Legacy buyer ' + id, salesRep: 'Legacy rep', returnBalance: 1000, commissionBalance: 0 }));
    state.goodsCategories = [{ id: 1, name: 'Legacy goods', priority: 0 }];
    state.goods = [0.1, 0].map((rate, index) => ({ id: index + 1, name: 'Legacy item ' + (index + 1), categoryId: 1, size: '8', color: 'NATURE',
      price: 1000, originalPrice: 1000, stock: 11, discount: 1, status: '启用', customerCommissionRate: rate }));
    state.returns = state.goods.map(goods => ({ id: goods.id, returnNo: 'RT-LEGACY-' + goods.id, date: '2026-10-01', customer: state.customers[goods.id - 1].name,
      salesRep: 'Legacy rep', customerId: goods.id, sourceOrderNo: '', unlinkedReturn: true, quantity: 1, deductionAmount: 1000, grossReturnAmount: 1000,
      currencyCode: 'NGN', stockReturned: true, items: [{ goodsId: goods.id, itemName: 'Legacy original name', size: '8', color: 'NATURE', quantity: 1,
        unitPrice: 1000, amount: 1000, customerCommissionRate: goods.customerCommissionRate }] }));
    const original = structuredClone(state.returns);
    await store.importStateAndAiSnapshot(state);
    const SQL = await require('../vendor/sqljs/node_modules/sql.js')();
    const read = () => {
      const db = new SQL.Database(fs.readFileSync(store.getSqliteStorePath()));
      const rows = table => { const result = db.exec('SELECT * FROM ' + table)[0]; return result ? result.values.map(values => Object.fromEntries(result.columns.map((key, index) => [key, values[index]]))) : []; };
      try { return Object.fromEntries(['sales_order', 'order_payment', 'customer_commission_ledger', 'customer', 'return_order', 'return_order_item', 'goods'].map(table => [table, rows(table)])); }
      finally { db.close(); }
    };
    const after = read();
    assert.equal(after.sales_order.length, 0); assert.equal(after.order_payment.length, 0);
    assert(after.customer_commission_ledger.every(row => row.earned_amount === 0));
    assert.deepEqual(after.customer.map(row => [row.return_balance, row.commission_balance]), [[1000, 0], [1000, 0]]);
    assert.deepEqual(after.goods.map(row => row.stock), [11, 11]);
    assert.equal(JSON.parse(after.return_order[0].payload_json).commissionMigrationReviewRequired, true);
    assert(after.return_order.every(row => !JSON.parse(row.payload_json).priceOverrideReason));
    checks.push({ case: 'rate-only-legacy-json', input: original, actualEarned: after.customer_commission_ledger.map(row => row.earned_amount) });
    await store.loadState();
    assert.deepEqual(read(), after);
    checks.push({ case: 'restart-does-not-rewrite-original-books', passed: true });
  } catch (error) { failure = error; }
  finally {
    try { await store.closeStoreWorkerConnections(); } catch (error) { failure ||= error; }
    Module._load = originalLoad;
    fs.writeFileSync(path.join(root, 'legacy-return-import.json'), JSON.stringify({ passed: !failure, checks, error: failure?.stack }, null, 2));
  }
  if (failure) throw failure;
  console.log(JSON.stringify({ root, checks }));
  console.log('FIX28_LEGACY_RETURN_IMPORT_PASS');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
