'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { moneyContext } = require('../src/shared/money');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const result = childProcess.spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit', timeout: 180000
  });
  if (result.error) console.error(result.error.stack);
  process.exit(result.status ?? 1);
}

const CASES = [
  { format: 'v1', currency: 'NGN' },
  { format: 'v1', currency: 'USD' },
  { format: 'v1', currency: 'XOF' },
  { format: 'v2', currency: 'NGN' },
  { format: 'v2', currency: 'USD' },
  { format: 'v2', currency: 'XOF' }
];

function verifyHistoricalAllocation() {
  const { normalizedOrderPaymentRecords } = require('../src/shared/mobile-order');
  const { withMoneyScope } = require('../src/shared/money-scope');
  for (const format of [1, 2]) for (const currencyCode of ['NGN','USD','XOF']) {
    const unit = format === 1 ? 1 : Number(moneyContext(currencyCode).factor);
    const order = { orderNo: 'HISTORY', currencyCode, payableAmount: 2000 * unit, paidAmount: 1000 * unit,
      date: '2026-01-02 09:00:00', items: [
        { lineId: 'A', goodsId: 1, amount: 1000 * unit, quantity: 1, customerCommissionRate: 0.1 },
        { lineId: 'B', goodsId: 2, amount: 1000 * unit, quantity: 1, customerCommissionRate: 0 }
      ], paymentRecords: [{ time: '2026-01-02 10:00:00', amount: 1000 * unit, cashAmount: 1000 * unit,
        returnDeduction: 0, commissionDeduction: 0, recordedAction: true,
        customerCommissionRate: 0.05, customerCommissionRateLockedAt: '2026-01-02 10:00:00',
        salesCommissionRate: 0, salesCommissionRateLockedAt: '2026-01-02 10:00:00' }] };
    const data = { settings: { amountFormatVersion: format }, configs: [{ code: 'currency_code', value: currencyCode }],
      returns: [{ sourceOrderNo: order.orderNo, returnSettlementVersion: 1, items: [{ sourceOrderLineId: 'A', quantity: 1 }] }] };
    const original = structuredClone(order);
    const records = withMoneyScope({ amountFormatVersion: format, currencyCode }, () => normalizedOrderPaymentRecords(order, data));
    assert.deepEqual(records[0].allocations.map(row=>[row.orderLineId,row.paymentAmount]),[['A',500*unit],['B',500*unit]],
      'compatibility allocation of an old payment must not use later returns');
    assert.deepEqual(order, original, 'reading a legacy allocation must not rewrite the persisted payment snapshot');
  }
}

function readSqliteTables(file, tableNames) {
  const SQL = require('../vendor/sqljs/node_modules/sql.js');
  return SQL().then(SQLModule => {
    const database = new SQLModule.Database(fs.readFileSync(file));
    try {
      return Object.fromEntries(tableNames.map(table => {
        const statement = database.prepare(`SELECT * FROM ${table}`);
        const rows = [];
        try {
          while (statement.step()) rows.push(statement.getAsObject());
        } finally {
          statement.free();
        }
        return [table, rows];
      }));
    } finally {
      database.close();
    }
  });
}

function check(failures, label, actual, expected) {
  try {
    assert.deepEqual(actual, expected, label);
  } catch (error) {
    failures.push(`${label}: ${error.message}`);
  }
}

async function assertDuplicateUndo(store, action, returned, format, expectedError) {
  const tables = ['sales_order', 'sales_order_item', 'order_payment', 'order_payment_item_allocation', 'order_payment_tender',
    'return_order', 'return_order_item', 'goods', 'stock_history', 'customer', 'customer_return_account', 'customer_return_account_state',
    'customer_commission_account', 'customer_commission_ledger', 'commission_return_state', 'finance_transaction',
    'business_no_counter', 'audit_log', 'dashboard_revision'];
  if (format === 'v2') tables.push('customer_fund_source', 'customer_fund_movement', 'customer_refund', 'money_financial_event');
  const read = () => {
    const { DatabaseSync } = require('node:sqlite');
    const database = new DatabaseSync(store.getSqliteStorePath(), { readOnly: true });
    try {
      database.exec('BEGIN');
      return Object.fromEntries(tables.map(table => [table, database.prepare(`SELECT * FROM ${table}`).all()]));
    } finally { database.close(); }
  };
  const before = read();
  await assert.rejects(() => action('desktop-return-delete', { id: returned.id, returnNo: returned.returnNo }), expectedError);
  const after = read();
  for (const table of tables) assert.deepEqual(after[table], before[table], `Duplicate undo must not write ${table}`);
}

async function exerciseScenario(store, readTables, { format, currency }, failures) {
  const actor = { actor: 'admin', actorId: 1 };
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, ...actor });
  const unit = format === 'v1' ? 1 : 10 ** moneyContext(currency).minorDigits;
  const partialPayment = currency === 'NGN' ? 400 : 500;
  const continuationPayment = currency === 'NGN' ? 300 : 250;
  const amount = value => String(value);
  const orderRow = async order => (await readTables(['sales_order'])).sales_order.find(row => row.id === order.id);
  const orderPayments = async order => (await readTables(['order_payment'])).order_payment.filter(row => row.order_id === order.id);
  const orderAllocations = async order => (await readTables(['order_payment_item_allocation'])).order_payment_item_allocation
    .filter(row => row.order_id === order.id);
  const netEarned = async order => (await readTables(['customer_commission_ledger'])).customer_commission_ledger
    .filter(row => row.order_id === order.id)
    .reduce((total, row) => total + Number(row.earned_amount || 0), 0);

  const draft = await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise', actor);
  await store.mutateCustomerCommissionInDatabase('desktop-commission-rule-save', {
    ...actor,
    versionId: draft.versionId,
    name: `Return collection ${format} ${currency}`,
    currencyCode: currency,
    type: 'product_rate',
    basis: 'actual_payment',
    fulfillmentType: 'monthly'
  });
  await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm', {
    ...actor,
    versionId: draft.versionId,
    confirmed: true
  });

  const category = await action('desktop-goods-category-save', { name: `Return coverage ${format} ${currency}` });
  const repName = `Return coverage rep ${format} ${currency}`;
  const customerName = `Return coverage buyer ${format} ${currency}`;
  await action('desktop-sales-rep-save', { name: repName, baseSalary: '0', commissionRate: 0 });
  await action('desktop-customer-save', { name: customerName, salesRep: repName, returnBalance: '0', commissionBalance: '0' });
  const goodsA = await action('desktop-goods-save', {
    categoryId: category.id,
    name: 'A ten percent',
    size: '8',
    color: 'NATURE',
    originalPrice: '1000',
    stock: 30,
    customerCommissionRate: 0.1
  });
  const goodsB = await action('desktop-goods-save', {
    categoryId: category.id,
    name: 'B zero percent',
    size: '10',
    color: 'NATURE',
    originalPrice: '1000',
    stock: 30,
    customerCommissionRate: 0
  });

  const createOrder = async label => (await store.mutateDesktopOrderCreateInDatabase({
    ...actor,
    customer: customerName,
    items: [{ goodsId: goodsA.id, quantity: 1 }, { goodsId: goodsB.id, quantity: 1 }],
    operationId: `return-coverage-${format}-${currency}-${label}`
  })).order;
  const returnA = (order, lineA) => action('desktop-return-save', {
    sourceOrderNo: order.orderNo,
    customer: customerName,
    items: [{ goodsId: goodsA.id, sourceOrderLineId: lineA.lineId, size: lineA.size, color: lineA.color, quantity: 1, unitPrice: '1000' }]
  });
  const collect = (order, amountMajor) => store.mutateOrderPaymentInDatabase({
    ...actor,
    orderNo: order.orderNo,
    cashAmount: amount(amountMajor),
    collection: true
  });
  const lineOf = (order, goodsId) => order.items.find(item => item.goodsId === goodsId);
  const assertNewPaymentOnBOnly = async (order, paymentId, label) => {
    const rows = (await orderAllocations(order)).filter(row => row.payment_id === paymentId);
    check(failures, `${label}: returned A payment allocation`,
      rows.filter(row => row.order_line_id === lineOf(order, goodsA.id).lineId).reduce((sum, row) => sum + Number(row.payment_amount || 0), 0), 0);
    check(failures, `${label}: valid B receives the whole collection`,
      rows.filter(row => row.order_line_id === lineOf(order, goodsB.id).lineId).reduce((sum, row) => sum + Number(row.payment_amount || 0), 0),
      (await readTables(['order_payment'])).order_payment.find(row => row.id === paymentId)?.amount);
    check(failures, `${label}: returned A commission base`,
      rows.filter(row => row.order_line_id === lineOf(order, goodsA.id).lineId).reduce((sum, row) => sum + Number(row.commission_base || 0), 0), 0);
    check(failures, `${label}: zero-rate B creates no commission`,
      rows.reduce((sum, row) => sum + Number(row.commission_earned || 0), 0), 0);
    check(failures, `${label}: zero-rate B commission amount`,
      rows.reduce((sum, row) => sum + Number(row.commission_amount || 0), 0), 0);
  };

  const meta = (await readTables(['app_meta'])).app_meta.find(row => row.key === 'finance_link_enabled');
  check(failures, `${format}/${currency}: finance linking stays disabled`, meta?.value || '0', '0');

  const unpaidOrder = await createOrder('unpaid');
  const unpaidLineA = lineOf(unpaidOrder, goodsA.id);
  const unpaidLineB = lineOf(unpaidOrder, goodsB.id);
  const unpaidReturn = await returnA(unpaidOrder, unpaidLineA);
  const unpaidReturnRow = (await readTables(['return_order'])).return_order.find(row => row.return_no === unpaidReturn.row.returnNo);
  const unpaidReturnPayload = JSON.parse(unpaidReturnRow.payload_json);
  check(failures, `${format}/${currency}: return settlement version is recorded`, unpaidReturnPayload.returnSettlementVersion, 1);
  check(failures, `${format}/${currency}: unpaid return reduces receivable by A`,
    unpaidReturn.row.receivableReduction, unpaidLineA.amount);
  check(failures, `${format}/${currency}: no customer commission before collection`, await netEarned(unpaidOrder), 0);
  const unpaidReceipt = await collect(unpaidOrder, 1000);
  await assertNewPaymentOnBOnly(unpaidOrder, unpaidReceipt.paymentRecord?.id
    || (await orderPayments(unpaidOrder)).at(-1)?.id, `${format}/${currency} unpaid-return continuation`);
  check(failures, `${format}/${currency}: fully returned A leaves no commission`, await netEarned(unpaidOrder), 0);
  check(failures, `${format}/${currency}: unpaid return then B collection closes order`,
    (await orderRow(unpaidOrder)).arrears_amount, 0);
  check(failures, `${format}/${currency}: original A line identity is distinct from B`,
    unpaidLineA.lineId === unpaidLineB.lineId, false);

  const partialOrder = await createOrder('partial');
  const partialLineA = lineOf(partialOrder, goodsA.id);
  await collect(partialOrder, partialPayment);
  const initialPayment = (await orderPayments(partialOrder)).at(-1);
  const initialAllocations = (await orderAllocations(partialOrder)).filter(row => row.payment_id === initialPayment.id);
  check(failures, `${format}/${currency}: partial payment covers some A`,
    initialAllocations.filter(row => row.order_line_id === partialLineA.lineId)
      .reduce((sum, row) => sum + Number(row.payment_amount || 0), 0) > 0, true);
  check(failures, `${format}/${currency}: partial payment covers some B`,
    initialAllocations.filter(row => row.order_line_id === lineOf(partialOrder, goodsB.id).lineId)
      .reduce((sum, row) => sum + Number(row.payment_amount || 0), 0) > 0, true);
  const commissionBeforeReturn = await netEarned(partialOrder);
  const partialReturn = await returnA(partialOrder, partialLineA);
  const partialReturnRow = (await readTables(['return_order'])).return_order.find(row => row.return_no === partialReturn.row.returnNo);
  const partialReturnPayload = JSON.parse(partialReturnRow.payload_json);
  check(failures, `${format}/${currency}: partial-payment return applies A value to receivable first`,
    partialReturnPayload.receivableReduction, partialLineA.amount);
  check(failures, `${format}/${currency}: receivable after partial payment and return`,
    (await orderRow(partialOrder)).arrears_amount, (2000 - partialPayment - 1000) * unit);
  check(failures, `${format}/${currency}: receivable-first return preserves already-earned commission`,
    await netEarned(partialOrder), commissionBeforeReturn);

  await collect(partialOrder, continuationPayment);
  let payments = await orderPayments(partialOrder);
  await assertNewPaymentOnBOnly(partialOrder, payments.at(-1).id, `${format}/${currency} first continuation`);
  await collect(partialOrder, continuationPayment);
  payments = await orderPayments(partialOrder);
  await assertNewPaymentOnBOnly(partialOrder, payments.at(-1).id, `${format}/${currency} second continuation`);
  check(failures, `${format}/${currency}: repeated collections do not add commission on returned A`,
    await netEarned(partialOrder), commissionBeforeReturn);
  check(failures, `${format}/${currency}: repeated collections settle only remaining receivable`,
    (await orderRow(partialOrder)).arrears_amount, 0);

  await action('desktop-return-delete', { id: partialReturn.row.id, returnNo: partialReturn.row.returnNo });
  let partialOrderRow = await orderRow(partialOrder);
  check(failures, `${format}/${currency}: undo restores the original receivable reduction once`,
    partialOrderRow.return_receivable_reduction, 0);
  check(failures, `${format}/${currency}: undo restores correct outstanding balance`,
    partialOrderRow.arrears_amount, (2000 - partialPayment - 2 * continuationPayment) * unit);
  check(failures, `${format}/${currency}: undo restores exactly the pre-return earned amount`,
    await netEarned(partialOrder), commissionBeforeReturn);
  await assertDuplicateUndo(store, action, partialReturn.row, format, { name: 'Error', status: 404, message: '退货记录不存在。' });

  const repeatedReturn = await returnA(partialOrder, partialLineA);
  partialOrderRow = await orderRow(partialOrder);
  check(failures, `${format}/${currency}: re-return consumes A receivable only once`,
    repeatedReturn.row.receivableReduction, partialLineA.amount);
  check(failures, `${format}/${currency}: repeated return reduction is not accumulated twice`,
    partialOrderRow.return_receivable_reduction, partialLineA.amount);
  check(failures, `${format}/${currency}: repeated return does not reverse receivable-only coverage commission`,
    await netEarned(partialOrder), commissionBeforeReturn);
  check(failures, `${format}/${currency}: repeated return preserves settled balance`, partialOrderRow.arrears_amount, 0);
  if (format === 'v2' && currency === 'NGN') {
    await store.mutateFinanceInDatabase('desktop-finance-account-save', { ...actor, name: 'Undo cash', accountType: 'cash', currency,
      openingBalance: '0', openingDate: '2026-01-01' });
    await store.mutateFinanceInDatabase('desktop-finance-link-toggle', { ...actor, enabled: 1 });
    const linkedOrder = await createOrder('linked-undo');
    const linked = (await returnA(linkedOrder, lineOf(linkedOrder, goodsA.id))).row;
    assert.equal(linked.fundsSettlementVersion, 1);
    await action('desktop-return-delete', { id: linked.id, returnNo: linked.returnNo });
    await assertDuplicateUndo(store, action, linked, format, { name: 'Error', status: 409, code: 'RETURN_ALREADY_REVERSED' });
  }
}

async function runCase({ format, currency }) {
  const failures = [];
  let fixture;
  let caseStore;
  let fixtureRoot = '';
  const { createMoneyV2RuntimeFixture } = require('./fixtures/money-v2-runtime.cjs');

  try {
    if (format === 'v1') {
      fixture = await createMoneyV2RuntimeFixture({
        currency,
        native,
        beforeMigration: async store => {
          caseStore = store;
          fixtureRoot = process.env.BUSINESS_MANAGER_USER_DATA;
          const readTables = async tables => readSqliteTables(store.getSqliteStorePath(), tables);
          await exerciseScenario(store, readTables, { format, currency }, failures);
          return {};
        }
      });
    } else {
      fixture = await createMoneyV2RuntimeFixture({ currency, native });
      caseStore = fixture.store;
      fixtureRoot = fixture.root;
      const readTables = async tables => Object.fromEntries(tables.map(table => [table, fixture.readTable(table)]));
      await exerciseScenario(fixture.store, readTables, { format, currency }, failures);
    }
  } catch (error) {
    failures.push(`case setup/execution: ${error.stack || error}`);
  } finally {
    const candidate = fixtureRoot || fixture?.root || process.env.BUSINESS_MANAGER_USER_DATA;
    if (fixture?.store?.closeStoreWorkerConnections || caseStore?.closeStoreWorkerConnections) {
      try {
        await (fixture?.store || caseStore).closeStoreWorkerConnections();
      } catch (error) {
        failures.push(`close fixture store: ${error.stack || error}`);
      }
    }
    if (candidate) {
      const root = path.resolve(candidate);
      const tempRoot = fs.realpathSync(os.tmpdir());
      if (path.dirname(root) !== tempRoot || !path.basename(root).startsWith('business-manager-money-v2-runtime-')
        || fs.realpathSync(root) !== root) {
        failures.push(`refusing unverified fixture cleanup: ${root}`);
      } else {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  }

  if (failures.length) {
    console.error(`RETURN_COLLECTION_COVERAGE_FAIL ${format} ${currency}\n${failures.map((failure, index) => `${index + 1}. ${failure}`).join('\n')}`);
    process.exitCode = 1;
    return;
  }
  console.log(`RETURN_COLLECTION_COVERAGE_PASS ${format} ${currency}`);
}

async function main() {
  if (process.argv[2] === '--case') {
    const selected = CASES.find(testCase => testCase.format === process.argv[3] && testCase.currency === process.argv[4]);
    if (!selected) throw new Error(`Unknown coverage case: ${process.argv.slice(3).join(' ')}`);
    await runCase(selected);
    return;
  }

  verifyHistoricalAllocation();
  let failed = false;
  for (const testCase of CASES) {
    const result = childProcess.spawnSync(process.execPath, [__filename, '--case', testCase.format, testCase.currency, ...(native ? ['--native'] : [])], {
      encoding: 'utf8',
      windowsHide: true,
      env: process.env,
      timeout: 60000
    });
    const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
    console.log(`--- ${testCase.format.toUpperCase()} ${testCase.currency} ---`);
    if (output) console.log(output);
    if (result.error || result.status !== 0) failed = true;
  }
  if (failed) process.exitCode = 1;
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
