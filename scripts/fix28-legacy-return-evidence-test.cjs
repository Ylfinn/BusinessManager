'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const { spawnSync } = require('node:child_process');
const native = process.argv.includes('--native');
const builtin = process.argv.includes('--builtin');
const selected = process.argv.find(argument => argument.startsWith('--case='))?.slice(7);
if (native && !process.versions.electron) {
  const result = spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  });
  if (result.error) console.error(result.error);
  process.exit(result.status ?? 1);
}
const cases = ['linked-rate', 'header-rate', 'explicit', 'line-explicit', 'explicit-zero', 'zero-unlinked', 'zero-linked', 'unlinked-rate', 'legacy-sales'];
if (!selected) {
  for (const scenario of cases) {
    const result = spawnSync(process.execPath, [__filename, ...process.argv.slice(2), '--case=' + scenario], {
      env: process.env, windowsHide: true, stdio: 'inherit'
    });
    if (result.error) console.error(result.error);
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
  console.log('FIX28_LEGACY_RETURN_EVIDENCE_PASS');
  process.exit(0);
}
assert(cases.includes(selected));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-return-evidence-'));
Object.assign(process.env, {
  BUSINESS_MANAGER_USER_DATA: root, BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1', BUSINESS_MANAGER_NEW_LEDGER_V2: '0',
  BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: native || builtin ? '0' : '1', BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE: builtin ? '1' : '0'
});
const originalLoad = Module._load;
Module._load = function(name, ...args) { return name === 'electron' ? { app: { getPath: () => root } } : originalLoad.call(this, name, ...args); };
const RealDate = Date;
global.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : ['2026-10-15T12:00:00.000Z'])); } };
const store = require('../src/store');

async function main() {
  let failure;
  try {
    const state = await store.loadState();
    for (const key of ['orders', 'returns', 'sampleRecords', 'inventoryMoves', 'stockHistory', 'financialAdjustments', 'auditLog']) state[key] = [];
    for (const config of state.configs) {
      if (config.code === 'currency_code') config.value = 'NGN';
      if (config.code === 'customer_commission_rate') config.value = '0';
    }
    const salesCase = selected === 'legacy-sales';
    const unlinked = ['zero-unlinked', 'unlinked-rate'].includes(selected);
    const rate = selected.startsWith('zero-') || salesCase ? 0 : 0.1;
    const total = salesCase ? 1000 : 10000;
    state.salesReps = [{ id: 1, name: 'Evidence rep', baseSalary: 0, commissionRate: salesCase ? 0.1 : 0 }];
    state.customers = [{ id: 1, name: 'Evidence buyer', salesRep: 'Evidence rep', returnBalance: salesCase ? 0 : total, commissionBalance: 0 }];
    state.goodsCategories = [{ id: 1, name: 'Evidence goods', priority: 0 }];
    state.goods = [{ id: 1, name: 'Evidence item', categoryId: 1, size: '8', color: 'NATURE', price: total, originalPrice: total,
      stock: 100, discount: 1, status: '启用', customerCommissionRate: rate }];
    if (!unlinked) state.orders = [{
      id: 1, orderNo: 'SO-EVIDENCE-1', date: '2026-10-01 12:00:00', customer: 'Evidence buyer', customerId: 1,
      salesRep: 'Evidence rep', currencyCode: 'NGN', quantity: 1, orderAmount: total, payableAmount: total,
      paidAmount: 1000, arrearsAmount: total - 1000, status: salesCase ? '已结清' : '待付款', financialEffective: true,
      financialActive: true, collectionProcessed: true, collectionProcessedAt: '2026-10-01 12:00:00', accountingDate: '2026-10-01',
      stockDeducted: true, customerCommissionRate: rate, salesCommissionRate: salesCase ? 0.1 : 0,
      items: [{ goodsId: 1, lineId: 'SO-EVIDENCE-1:1', itemName: 'Evidence original item', size: '8', color: 'NATURE',
        quantity: 1, unitPrice: total, amount: total, customerCommissionRate: rate }],
      paymentRecords: [{ time: '2026-10-01 12:00:00', currencyCode: 'NGN', amount: 1000, cashAmount: 1000,
        returnDeduction: 0, commissionDeduction: 0, remaining: total - 1000, recordedAction: true, customerCommissionRate: rate,
        salesCommissionRate: salesCase ? 0.1 : 0, commissionEarned: rate * 1000, commissionDeferred: rate * 1000,
        source: '历史收款', method: '现金', allocations: [{ orderLineId: 'SO-EVIDENCE-1:1', goodsId: 1, itemName: 'Evidence original item',
          paymentAmount: 1000, commissionBase: 1000, commissionAmount: rate * 1000, commissionEarned: rate * 1000,
          commissionDeferred: rate * 1000, customerCommissionRate: rate }] }]
    }];
    if (!salesCase) {
      const returned = { id: 1, returnNo: 'RT-EVIDENCE-1', date: '2026-10-02', customer: 'Evidence buyer', customerId: 1,
        salesRep: 'Evidence rep', sourceOrderNo: unlinked ? '' : 'SO-EVIDENCE-1', unlinkedReturn: unlinked,
        currencyCode: 'NGN', stockReturned: true, quantity: 1, deductionAmount: total, grossReturnAmount: total,
        customerCommissionRate: rate, salesCommissionRate: 0, items: [{ goodsId: 1, sourceOrderLineId: unlinked ? '' : 'SO-EVIDENCE-1:1',
          itemName: 'Evidence original item', size: '8', color: 'NATURE', quantity: 1, unitPrice: total, amount: total, customerCommissionRate: rate }] };
      if (selected === 'header-rate') delete returned.items[0].customerCommissionRate;
      if (selected === 'explicit') returned.commissionReversal = 100;
      if (['explicit', 'line-explicit'].includes(selected)) Object.assign(returned.items[0], { commissionReversal: 100, originalCommissionEarned: 100 });
      if (selected === 'explicit-zero') returned.commissionReversal = 0;
      state.returns = [returned];
    }
    await store.importStateAndAiSnapshot(state);
    const SQL = await require('../vendor/sqljs/node_modules/sql.js')();
    const read = () => {
      const database = new SQL.Database(fs.readFileSync(store.getSqliteStorePath()));
      try {
        return Object.fromEntries(['sales_order', 'order_payment', 'return_order', 'return_order_item', 'customer_commission_ledger', 'customer', 'goods'].map(table => {
          const result = database.exec('SELECT * FROM ' + table)[0];
          return [table, result ? result.values.map(values => Object.fromEntries(result.columns.map((key, index) => [key, values[index]]))) : []];
        }));
      } finally { database.close(); }
    };
    if (salesCase) {
      const returned = await store.mutateActionInDatabase('desktop-return-save', { actor: 'admin', actorId: 1, actorUsername: 'admin',
        customer: 'Evidence buyer', sourceOrderNo: 'SO-EVIDENCE-1', refundDisposition: 'return-account',
        items: [{ goodsId: 1, sourceOrderLineId: 'SO-EVIDENCE-1:1', size: '8', color: 'NATURE', quantity: 1, unitPrice: 1000 }] });
      const verifyStats = async () => {
        for (const request of [{}, { filters: { __scopeSalesReps: ['Evidence rep'] } }, { filters: { __scopeSalesReps: ['Evidence rep'] }, page: 1, pageSize: 20 }]) {
          const report = await store.queryDatabaseStats({ ...request, module: 'salesRepStats', filters: { ...request.filters, period: '2026-10' } });
          const row = report.rows.find(candidate => candidate.name === 'Evidence rep');
          assert.equal(row?.commissionAmount, 0, JSON.stringify(request));
          assert.equal(row?.performanceAmount, 0, JSON.stringify(request));
        }
      };
      await verifyStats();
      await store.closeStoreWorkerConnections();
      const database = new SQL.Database(fs.readFileSync(store.getSqliteStorePath()));
      try {
        const statement = database.prepare('SELECT payload_json FROM return_order WHERE return_no=$no');
        statement.bind({ $no: returned.returnNo });
        assert(statement.step());
        const payload = JSON.parse(statement.getAsObject().payload_json);
        statement.free();
        assert(payload.salesCommissionSettlement && payload.paymentCoverage.length);
        delete payload.salesCommissionSettlement;
        database.run('UPDATE return_order SET payload_json=$json WHERE return_no=$no', { $json: JSON.stringify(payload), $no: returned.returnNo });
        fs.writeFileSync(store.getSqliteStorePath(), Buffer.from(database.export()));
      } finally { database.close(); }
      await store.rebuildDatabaseSummaries();
      await verifyStats();
    } else {
      const tables = read();
      const reversals = tables.customer_commission_ledger.filter(row => row.source_type === 'return_order');
      assert.equal(reversals.reduce((sum, row) => sum + row.earned_amount, 0), ['explicit', 'line-explicit'].includes(selected) ? -100 : 0);
      const payload = JSON.parse(tables.return_order[0].payload_json);
      const pending = ['linked-rate', 'header-rate', 'unlinked-rate'].includes(selected);
      assert.equal(Boolean(payload.commissionMigrationReviewRequired), pending);
      if (pending) {
        assert.equal(reversals.length, 0);
        assert.equal(payload.items[0].originalCommissionEarned, undefined);
      }
      if (!unlinked) assert.equal(tables.order_payment.reduce((sum, row) => sum + row.commission_earned, 0), rate * 1000);
      await store.loadState();
      assert.deepEqual(read(), tables);
    }
    console.log(JSON.stringify({ scenario: selected, engine: native ? 'native' : builtin ? 'builtin' : 'sqljs', passed: true, root }));
  } catch (error) { failure = error; }
  finally {
    try { await store.closeStoreWorkerConnections(); } catch (error) { failure ||= error; }
    Module._load = originalLoad;
    global.Date = RealDate;
  }
  if (failure) throw failure;
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
