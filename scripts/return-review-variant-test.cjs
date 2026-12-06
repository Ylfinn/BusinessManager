'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const RealDate = Date;
const variants = require('./fixtures/return-review-variants.json');
const sum = values => values.reduce((total, value) => total + value, 0);
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const errorView = error => ({ name: error.name, code: error.code || null, message: error.message, stack: error.stack });
const originalEnvironment = { ...process.env };
const originalLoad = Module._load;
const evidence = {
  kind: 'incremental-return-review-variant', fullRegression: false, amountFormatVersion: 2,
  engine: 'sqljs', financeLinkEnabled: false, gui: false, hostClockChanged: false,
  startedAt: new RealDate().toISOString(), actualRound: null, configuration: null,
  checks: [], steps: [], rejections: [], cleanup: { closed: false, removed: false }, passed: false
};
let fixture, clockDay, fixtureRoot;

function validateVariants() {
  assert.equal(variants.version, 1);
  assert.equal(variants.rounds.length, 50);
  assert.equal(new Set(variants.rounds.map(row => row.date)).size, 50);
  assert.equal(new Set(variants.rounds.map(row => [row.currency, row.quantity, row.unitPriceMinor].join(':'))).size, 50);
  for (const [index, config] of variants.rounds.entries()) {
    assert.equal(config.round, index + 1);
    assert.equal(new RealDate(config.date + 'T12:00:00.000Z').toISOString().slice(0, 10), config.date);
    assert(['NGN', 'USD', 'XOF'].includes(config.currency));
    assert.equal(config.actor, index % 2 === 0 ? 'admin' : 'scoped');
    for (const value of [config.quantity, config.unitPriceMinor, config.unlinkedQuantity, ...config.preReturns, ...config.postReturns]) {
      assert(Number.isSafeInteger(value) && value > 0);
    }
    assert(Number.isInteger(config.firstPercent) && config.firstPercent > 0 && config.firstPercent < 100);
    assert(Number.isInteger(config.secondPercent) && config.secondPercent >= 0 && config.secondPercent < 100);
    assert.equal(config.postReturns.length, 2);
    assert(sum([...config.preReturns, ...config.postReturns]) < config.quantity);
    if (config.currency === 'NGN') assert.equal(config.unitPriceMinor % 10000, 0);
  }
  const requested = process.env.BUSINESS_MANAGER_REVIEW_ROUND ?? '1';
  assert(/^(?:[1-9]|[1-4][0-9]|50)$/.test(requested), 'BUSINESS_MANAGER_REVIEW_ROUND must be 1..50');
  evidence.actualRound = Number(requested);
  evidence.configuration = variants.rounds[evidence.actualRound - 1];
  evidence.configurationSha256 = sha256(JSON.stringify(variants));
}

function advanceDay() {
  clockDay = new RealDate(RealDate.parse(clockDay + 'T12:00:00.000Z') + 86400000).toISOString().slice(0, 10);
}

function readTables(tables) {
  const database = new fixture.SQL.Database(fs.readFileSync(fixture.file));
  try {
    return Object.fromEntries(tables.map(table => [table, fixture.rows(database, `SELECT * FROM "${table}" ORDER BY rowid`)]));
  } finally {
    database.close();
  }
}

async function runVariant() {
  validateVariants();
  const config = evidence.configuration;
  clockDay = config.date;
  global.Date = class GlobalDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [clockDay + 'T12:00:00.000Z'])); }
  };
  assert.equal(Date.now, RealDate.now, 'Timeouts keep the real host clock');
  Object.assign(process.env, {
    TZ: 'Africa/Lagos', BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1',
    BUSINESS_MANAGER_NEW_LEDGER_V2: '0', BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE: '0'
  });
  fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({
    currency: config.currency,
    beforeMigration: async () => { fixtureRoot = process.env.BUSINESS_MANAGER_USER_DATA; return {}; }
  });
  fixtureRoot = fixture.root;
  const { store } = fixture;
  const factor = config.currency === 'XOF' ? 1 : 100;
  const collectionStep = config.currency === 'NGN' ? 10000 : 1;
  const decimal = minor => {
    assert(Number.isSafeInteger(minor) && minor >= 0);
    return factor === 1 ? String(minor) : `${Math.floor(minor / factor)}.${String(minor % factor).padStart(2, '0')}`;
  };
  const minorFromDecimal = value => {
    const parts = String(value).split('.');
    assert(/^\d+$/.test(parts[0]) && parts.length <= 2);
    assert((parts[1] || '').length <= (factor === 1 ? 0 : 2));
    return Number(parts[0]) * factor + Number((parts[1] || '').padEnd(factor === 1 ? 0 : 2, '0'));
  };
  const adminRow = fixture.readTable('app_user').find(row => row.username === 'admin');
  assert(adminRow);
  const adminRoleId = Number(fixture.readTable('app_meta').find(row => row.key === 'system_admin_role_id').value);
  assert.equal(adminRow.role_id, adminRoleId);
  const identity = row => ({ actor: row.username, actorUsername: row.username, actorId: row.id });
  const admin = identity(adminRow);
  const administrator = { ...admin, currentUser: { id: adminRow.id, username: adminRow.username, roleId: adminRow.role_id },
    actorAccess: { admin: adminRow.role_id === adminRoleId,
      permissions: fixture.readTable('role_permission').filter(row => row.role_id === adminRow.role_id).map(row => row.permission_code) } };
  const act = (action, payload, actor = admin) => store.mutateActionInDatabase(action, { ...payload, ...actor });
  const buyer = 'Round variant buyer', rep = 'Round variant rep', outsideRep = 'Outside variant rep', outsideBuyer = 'Outside variant buyer';
  for (const name of [rep, outsideRep]) await act('desktop-sales-rep-save', { name, commissionRate: 0, baseSalary: '0' });
  for (const [name, salesRep] of [[buyer, rep], [outsideBuyer, outsideRep]]) {
    await act('desktop-customer-save', { name, salesRep, returnBalance: '0', commissionBalance: '0' });
  }
  const role = await act('desktop-role-save', {
    name: 'Round variant selected scope', code: 'round_variant_scope', scope: '指定销售代表', dataScopeSalesReps: [rep],
    permissions: ['createOrder', 'orderManage', 'orderMoney', 'arrearsOrder', 'returnService', 'customerManage', 'accountDetails', 'reportStats']
  }, administrator);
  const user = await act('desktop-user-save', {
    nickname: 'Round variant reviewer', username: 'round_variant_reviewer', password: 'VariantFixture-2026',
    roleId: role.id, status: '启用'
  }, administrator);
  const savedRole = fixture.readTable('role').find(row => row.id === role.id);
  const savedUser = fixture.readTable('app_user').find(row => row.id === user.id);
  assert.equal(savedUser.role_id, savedRole.id);
  assert.notEqual(savedUser.role_id, adminRoleId);
  assert.equal(savedRole.scope, '指定销售代表');
  assert(fixture.readTable('role_permission').some(row => row.role_id === savedRole.id && row.permission_code === 'returnService'));
  const scoped = identity(savedUser);
  const actor = config.actor === 'scoped' ? scoped : admin;
  const trustedScope = JSON.parse(savedRole.payload_json).dataScopeSalesReps;
  assert.deepEqual(trustedScope, [rep]);
  const filters = config.actor === 'scoped' ? { __scopeSalesReps: trustedScope } : {};
  evidence.actor = { id: actor.actorId, username: actor.actorUsername, scope: config.actor === 'scoped' ? trustedScope : null };
  const category = await act('desktop-goods-category-save', { name: 'Round variants' });
  const initialStock = 80;
  const product = await act('desktop-goods-save', {
    categoryId: category.id, name: 'Variant item', size: '12', color: 'NATURE',
    originalPrice: decimal(config.unitPriceMinor), stock: initialStock, customerCommissionRate: 0
  });
  const customer = fixture.readTable('customer').find(row => row.name === buyer);
  assert.equal(fixture.readTable('app_meta').find(row => row.key === 'finance_link_enabled')?.value || '0', '0');
  const orders = [], returns = [], immutablePayments = new Map(), immutableAllocations = new Map(), immutableTenders = new Map();
  let expectedCredit = 0;
  const remaining = order => order.amount - order.paid - order.reduction;
  const chosenPayment = (order, percent) => remaining(order) === 0 ? 0
    : Math.min(remaining(order), Math.max(collectionStep, Math.floor(remaining(order) * percent / 100 / collectionStep) * collectionStep));
  const stateTables = ['sales_order', 'sales_order_item', 'order_payment', 'order_payment_item_allocation', 'order_payment_tender',
    'return_order', 'return_order_item', 'customer', 'customer_return_account', 'customer_commission_account',
    'customer_commission_ledger', 'finance_transaction', 'goods', 'stock_history', 'money_financial_event'];
  function verifyState(label) {
    const tables = readTables(stateTables);
    assert.equal(tables.sales_order.length, orders.length, label + ' order count');
    assert.equal(tables.return_order.length, returns.length, label + ' return count');
    for (const order of orders) {
      const saved = tables.sales_order.find(row => row.id === order.id), payload = JSON.parse(saved.payload_json);
      assert.equal(saved.order_date.slice(0, 10), order.date);
      assert.deepEqual([saved.order_amount, saved.payable_amount, saved.paid_amount, saved.return_receivable_reduction, saved.arrears_amount],
        [order.amount, order.amount, order.paid, order.reduction, remaining(order)], label + ' independent receivable equation');
      assert.deepEqual([payload.orderAmount, payload.paidAmount, payload.returnReceivableReduction || 0, payload.arrearsAmount],
        [order.amount, order.paid, order.reduction, remaining(order)]);
      assert.equal(saved.financial_effective, order.firstCollection ? 1 : 0);
      assert.equal(saved.accounting_date.slice(0, 10), order.firstCollection || '');
      assert.equal(saved.money_currency_code, config.currency);
      assert.equal(tables.sales_order_item.filter(row => row.order_id === order.id).length, 1);
      const line = tables.sales_order_item.find(row => row.order_id === order.id);
      assert.deepEqual([line.quantity, line.unit_price, line.amount], [order.quantity, config.unitPriceMinor, order.amount]);
      assert.deepEqual(tables.order_payment.filter(row => row.order_id === order.id)
        .map(row => [row.pay_time.slice(0, 10), row.cash_amount, row.amount, row.remaining, row.money_currency_code]),
      order.payments.map(payment => [payment.date, payment.cash, payment.cash, payment.remaining, config.currency]));
      assert.equal(sum(tables.stock_history.filter(row => row.goods_id === product.id && row.source_no === order.number)
        .map(row => row.change_qty)), -order.quantity);
      const orderEvent = tables.money_financial_event.find(row => row.event_key === `order:${order.id}`);
      assert.equal(Boolean(orderEvent), Boolean(order.firstCollection), label + ' uncollected orders stay outside statistics');
      if (orderEvent) assert.equal(orderEvent.event_date, order.firstCollection);
    }
    for (const returned of returns) {
      const saved = tables.return_order.find(row => row.id === returned.id), payload = JSON.parse(saved.payload_json);
      assert.equal(saved.return_date.slice(0, 10), returned.date, 'Actual return date never changes at first collection');
      assert.equal(saved.source_order_no, returned.order?.number || '');
      assert.equal(saved.money_currency_code, config.currency);
      assert.equal(payload.returnSettlementVersion, 1);
      assert.deepEqual([payload.grossReturnAmount, saved.receivable_reduction, saved.deduction_amount, payload.returnAccountCreditAmount, payload.offlineRefundAmount],
        [returned.gross, returned.reduction, returned.credit, returned.credit, 0], label + ' gross = receivable reduction + credit');
      assert.equal(saved.commission_reversal, 0);
      assert.equal(sum(tables.stock_history.filter(row => row.goods_id === product.id && row.source_no === saved.return_no)
        .map(row => row.change_qty)), returned.quantity);
      const item = tables.return_order_item.find(row => row.return_id === returned.id);
      assert.deepEqual([item.quantity, item.amount], [returned.quantity, returned.gross]);
      const recognition = returned.order ? returned.order.firstCollection && [returned.date, returned.order.firstCollection].sort().at(-1) : returned.date;
      const event = tables.money_financial_event.find(row => row.event_key === `return:${returned.id}`);
      assert.equal(Boolean(event), Boolean(recognition), label + ' return recognition eligibility');
      if (event) assert.deepEqual([event.event_date, event.returns_amount, event.receivable_reduction, String(event.customer_commission)],
        [recognition, returned.gross, returned.reduction, '0']);
    }
    for (const [id, original] of immutablePayments) assert.deepEqual(tables.order_payment.find(row => row.id === id), original, 'Original payment row cannot be rewritten');
    for (const [id, original] of immutableAllocations) assert.deepEqual(tables.order_payment_item_allocation.find(row => row.id === id), original, 'Original allocation cannot be rewritten');
    for (const [id, original] of immutableTenders) assert.deepEqual(tables.order_payment_tender.find(row => row.id === id), original, 'Original tender cannot be rewritten');
    assert.equal(tables.order_payment_item_allocation.filter(row => immutablePayments.has(row.payment_id)).length, immutableAllocations.size);
    assert.equal(tables.order_payment_tender.filter(row => immutablePayments.has(row.payment_id)).length, immutableTenders.size);
    assert.equal(tables.order_payment.length, sum(orders.map(order => order.payments.length)));
    assert.equal(sum(tables.order_payment.map(row => row.cash_amount)), sum(orders.map(order => order.paid)));
    assert(tables.order_payment.every(row => row.recorded_action === 1 && row.commission_earned === 0 && row.commission_deduction === 0 && row.return_deduction === 0));
    const account = tables.customer_return_account.filter(row => row.customer_id === customer.id && row.currency_code === config.currency);
    assert(account.length <= 1);
    assert.equal(account[0]?.available_balance || 0, expectedCredit, label + ' customer currency account');
    assert.equal(tables.customer.find(row => row.id === customer.id).return_balance, expectedCredit, label + ' compatibility mirror');
    assert(tables.customer_commission_account.every(row => row.available_balance === 0 && row.recovery_balance === 0));
    assert.equal(tables.customer_commission_ledger.length, 0);
    assert.equal(tables.finance_transaction.length, 0, 'Finance linkage is off; no invented cash transaction');
    const stock = initialStock - sum(orders.map(order => order.quantity)) + sum(returns.map(row => row.quantity));
    assert.equal(tables.goods.find(row => row.id === product.id).stock, stock, label + ' independent stock equation');
    evidence.steps.push({ label, date: clockDay, paid: sum(orders.map(order => order.paid)), credit: expectedCredit, stock,
      orderCount: orders.length, returnCount: returns.length, paymentCount: tables.order_payment.length });
  }
  async function createOrder(quantity, outside = false) {
    const result = await store.mutateDesktopOrderCreateInDatabase({
      ...(outside ? admin : actor), customer: outside ? outsideBuyer : buyer, salesRep: outside ? outsideRep : rep,
      items: [{ goodsId: product.id, quantity }]
    });
    const order = { id: result.order.id, number: result.order.orderNo, lineId: result.order.items[0].lineId,
      quantity, date: clockDay, amount: quantity * config.unitPriceMinor, paid: 0, reduction: 0, returned: 0, firstCollection: null, payments: [], outside };
    orders.push(order);
    verifyState(outside ? 'outside unpaid control' : 'create unpaid order');
    return order;
  }
  const returnPayload = (order, quantity) => ({
    customer: order?.outside ? outsideBuyer : buyer, salesRep: order?.outside ? outsideRep : rep,
    sourceOrderNo: order?.number || '',
    priceOverrideReason: order ? '' : '独立历史退货凭证核对',
    items: [{ goodsId: product.id, sourceOrderLineId: order?.lineId || '', size: '12', color: 'NATURE',
      quantity, unitPrice: decimal(config.unitPriceMinor) }]
  });
  async function returnGoods(order, quantity) {
    const gross = quantity * config.unitPriceMinor, reduction = order ? Math.min(gross, remaining(order)) : 0;
    const credit = gross - reduction;
    const result = await act('desktop-return-save', returnPayload(order, quantity), actor);
    if (order) { order.reduction += reduction; order.returned += quantity; }
    expectedCredit += credit;
    returns.push({ id: result.row.id, order, quantity, gross, reduction, credit, date: clockDay });
    verifyState(order ? 'linked return' : 'no-source return');
    return returns.at(-1);
  }
  async function collect(order, cash) {
    assert(cash >= 0 && cash <= remaining(order));
    await store.mutateOrderPaymentInDatabase({ ...actor, orderNo: order.number, cashAmount: decimal(cash), collection: true });
    order.paid += cash;
    order.firstCollection ||= clockDay;
    order.payments.push({ date: clockDay, cash, remaining: remaining(order) });
    verifyState(cash ? 'cash collection' : 'explicit zero first collection');
    const tables = readTables(['order_payment', 'order_payment_item_allocation', 'order_payment_tender']);
    for (const row of tables.order_payment) immutablePayments.set(row.id, row);
    for (const row of tables.order_payment_item_allocation) immutableAllocations.set(row.id, row);
    for (const row of tables.order_payment_tender) immutableTenders.set(row.id, row);
  }
  const atomicTables = [...stateTables, 'customer_return_account_state', 'business_no_counter', 'audit_log', 'dashboard_revision', 'app_meta'];
  async function rejectsWithoutWrites(label, operation, validator) {
    const before = readTables(atomicTables);
    let rejection;
    await assert.rejects(operation, error => {
      assert(!(error instanceof TypeError), 'A TypeError is not the expected business rejection');
      assert(validator(error), `Unexpected rejection: ${error.code || ''} ${error.message}`);
      rejection = { code: error.code || null, message: error.message };
      return true;
    });
    assert.deepEqual(readTables(atomicTables), before, label + ' must not change relational state, audit, revision or numbers');
    evidence.rejections.push({ label, ...rejection, unchanged: true, beforeSha256: sha256(JSON.stringify(before)) });
  }
  const outside = await createOrder(1, true);
  const main = await createOrder(config.quantity);
  const early = [];
  for (const quantity of config.preReturns) {
    advanceDay();
    early.push(await returnGoods(main, quantity));
    const stats = await store.queryDatabaseStats({ module: 'dailySales', filters: { ...filters, exactCustomer: buyer, date: clockDay, currencyCode: config.currency }, page: 1, pageSize: 30 });
    assert.equal(stats.rows.length, 0, 'Pre-first-collection return must not create financial statistics');
  }
  advanceDay();
  await collect(main, chosenPayment(main, config.firstPercent));
  for (const [index, quantity] of config.postReturns.entries()) {
    advanceDay(); await returnGoods(main, quantity);
    if (index === 0 && config.secondPercent > 0) {
      advanceDay(); await collect(main, chosenPayment(main, config.secondPercent));
    }
  }
  advanceDay();
  await returnGoods(main, main.quantity - main.returned);
  assert.equal(remaining(main), 0);
  assert.equal(expectedCredit, main.paid, 'A complete return credits exactly original cash receipts');
  await rejectsWithoutWrites('return exceeds original quantity', () => act('desktop-return-save', returnPayload(main, 1), actor),
    error => error.status === 409 && /退货数量不能超过原订单数量/.test(error.message));
  await rejectsWithoutWrites('collect above remaining receivable', () => store.mutateOrderPaymentInDatabase({
    ...actor, orderNo: main.number, cashAmount: decimal(config.unitPriceMinor), collection: true
  }), error => /支付与抵扣合计不能超过剩余应付金额/.test(error.message));
  await rejectsWithoutWrites('scoped actor cannot widen original-order scope', () => act('desktop-return-save', {
    ...returnPayload(outside, 1), salesRep: rep, scopeSalesReps: [rep, outsideRep]
  }, scoped), error => error.code === 'DATA_SCOPE_FORBIDDEN');
  advanceDay();
  const zero = await createOrder(2);
  advanceDay();
  early.push(await returnGoods(zero, 1));
  advanceDay();
  await collect(zero, 0);
  advanceDay();
  const never = await createOrder(3);
  advanceDay();
  await returnGoods(never, 2);
  advanceDay();
  const beforeUnlinkedOrders = fixture.readTable('sales_order');
  await returnGoods(null, config.unlinkedQuantity);
  assert.deepEqual(fixture.readTable('sales_order'), beforeUnlinkedOrders, 'No-source return must not rewrite any order');
  await rejectsWithoutWrites('no-source nonpositive quantity', () => act('desktop-return-save', returnPayload(null, 0), actor),
    error => error.code === 'NUMERIC_VALUE_INVALID' && error.message.includes('items[0].quantity'));

  const daily = new Map();
  const day = date => {
    if (!daily.has(date)) daily.set(date, { date, orderCount: 0, orderAmount: 0, paidAmount: 0, returnsAmount: 0, returnsQty: 0 });
    return daily.get(date);
  };
  for (const order of orders.filter(row => !row.outside && row.firstCollection)) {
    day(order.firstCollection).orderCount++;
    day(order.firstCollection).orderAmount += order.amount;
    for (const payment of order.payments) day(payment.date).paidAmount += payment.cash;
  }
  for (const returned of returns) {
    const recognition = returned.order ? returned.order.firstCollection && [returned.date, returned.order.firstCollection].sort().at(-1) : returned.date;
    if (!recognition) continue;
    day(recognition).returnsAmount += returned.gross;
    day(recognition).returnsQty += returned.quantity;
  }
  const stats = await store.queryDatabaseStats({ module: 'dailySales', filters: {
    ...filters, exactCustomer: buyer, currencyCode: config.currency, startDate: config.date, endDate: clockDay
  }, page: 1, pageSize: 100 });
  assert.equal(stats.amountFormatVersion, 2);
  assert.equal(stats.total, daily.size);
  const observedDaily = stats.rows.map(row => {
    assert.equal(row.currencyCode, config.currency);
    assert(daily.has(row.date), `Unexpected financial recognition date: ${row.date}`);
    return Object.fromEntries(Object.keys(daily.get(row.date)).map(key => [key, row[key]]));
  }).sort((left, right) => left.date.localeCompare(right.date));
  assert.deepEqual(observedDaily, [...daily.values()].sort((left, right) => left.date.localeCompare(right.date)), 'Daily statistics use independent recognition dates and gross returns');
  for (const returned of early) {
    const oldReport = await store.queryTodayReportData({ date: returned.date, scopeSalesReps: config.actor === 'scoped' ? trustedScope : null });
    assert(!(oldReport.returnItems || []).some(row => row.returnId === returned.id), 'First collection cannot backwrite old daily returns');
    const recognizedReport = await store.queryTodayReportData({ date: returned.order.firstCollection, scopeSalesReps: config.actor === 'scoped' ? trustedScope : null });
    const item = recognizedReport.returnItems.find(row => row.returnId === returned.id);
    assert(item, 'Return appears on first collection business date');
    assert.equal(item.returnDate.slice(0, 10), returned.date);
    assert.equal(item.recognitionDate, returned.order.firstCollection);
    assert.equal(minorFromDecimal(item.amount), returned.gross);
  }
  const accounts = await store.queryDatabaseList({ module: 'accountDetails', filters: { ...filters, exactCustomer: buyer, currencyCode: config.currency }, page: 1, pageSize: 20 });
  assert.equal(accounts.rows.length, 1);
  assert.equal(accounts.rows[0].returnBalance, expectedCredit);
  const hidden = await store.queryDatabaseStats({ module: 'dailySales', filters: { __scopeSalesReps: [], currencyCode: config.currency }, page: 1, pageSize: 100 });
  assert.equal(hidden.total, 0);
  verifyState('final relational and recognition check');
  evidence.daily = observedDaily;
  const final = readTables(['return_order', 'money_financial_event']);
  evidence.returns = final.return_order.map(row => ({ id: row.id, source: row.source_order_no || null, date: row.return_date.slice(0, 10),
    recognized: final.money_financial_event.find(event => event.event_key === `return:${row.id}`)?.event_date ?? null,
    gross: JSON.parse(row.payload_json).grossReturnAmount, reduction: row.receivable_reduction, credit: row.deduction_amount }));
  evidence.checks.push('Independent integer receivable/credit/stock formulas', 'Original payments, allocations and tenders unchanged',
    'No-source return credits only the chosen customer account', 'Uncollected orders and returns excluded',
    'Zero first collection activates original order and earlier returns', 'Return recognition date preserves original return date',
    'Scope and invalid-amount rejections leave relational state unchanged', 'Finance linkage remains off');
  evidence.assertionsCompleted = true;
}

async function main() {
  const evidencePath = require('./test-evidence-path').validationPath('round-variant.json');
  const failures = [];
  try { await runVariant(); } catch (error) { failures.push(error); }
  try {
    const store = fixture?.store || require.cache[require.resolve('../src/store')]?.exports;
    await store?.closeStoreWorkerConnections();
    evidence.cleanup.closed = true;
    const candidate = fixtureRoot || (process.env.BUSINESS_MANAGER_USER_DATA !== originalEnvironment.BUSINESS_MANAGER_USER_DATA
      ? process.env.BUSINESS_MANAGER_USER_DATA : null);
    if (candidate) {
      const root = path.resolve(candidate), temporary = fs.realpathSync(os.tmpdir());
      assert.equal(path.dirname(root), temporary, 'Cleanup is restricted to the temporary fixture parent');
      assert(path.basename(root).startsWith('business-manager-money-v2-runtime-'));
      assert.equal(fs.realpathSync(root), root, 'Cleanup rejects redirected fixture paths');
      fs.rmSync(root, { recursive: true, force: true });
      assert(!fs.existsSync(root));
      evidence.cleanup.removed = true;
    }
  } catch (error) { failures.push(error); }
  finally {
    global.Date = RealDate;
    Module._load = originalLoad;
    for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
    Object.assign(process.env, originalEnvironment);
  }
  evidence.finishedAt = new RealDate().toISOString();
  evidence.passed = evidence.assertionsCompleted === true && failures.length === 0 && evidence.cleanup.removed;
  evidence.errors = failures.map(errorView);
  fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ marker: evidence.passed ? 'RETURN_REVIEW_VARIANT_PASS' : 'RETURN_REVIEW_VARIANT_FAIL',
    actualRound: evidence.actualRound, currency: evidence.configuration?.currency, actor: evidence.configuration?.actor,
    incrementalOnly: true, cleanup: evidence.cleanup, evidencePath }));
  if (failures.length) throw new AggregateError(failures, 'Incremental return variant failed');
}

if (require.main === module) main().catch(error => {
  console.error(error.stack);
  for (const cause of error.errors || []) console.error(cause.stack);
  process.exitCode = 1;
});
