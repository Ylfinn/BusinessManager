'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const files = ['src/store.js', 'src/store/money-runtime.js', 'src/store/customer-commission.js', 'scripts/scale200k-commission-currency-test.js'];
const hashes = () => Object.fromEntries(files.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', file))).digest('hex')]));
(async () => {
  const before = hashes(), fixtures = [];
  let f, customer, activeCompany;
  const act = (name, payload) => f.store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  async function prepareCompany(company) {
    if (activeCompany === company) return;
    f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: company });
    fixtures.push({ company, root: f.root }); activeCompany = company;
    await act('desktop-sales-rep-save', { name: 'Currency review rep', baseSalary: '0', commissionRate: 0 });
    customer = await act('desktop-customer-save', { name: 'Currency review buyer', salesRep: 'Currency review rep' });
  }
  await prepareCompany('USD');
  const cases = [];
  async function adjust(company, currencyCode, amount, expected, expectedCode = null) {
    await prepareCompany(company);
    const tables = ['customer_commission_adjustment', 'customer_commission_ledger', 'customer_commission_account', 'customer_commission_period', 'audit_log', 'business_no_counter'];
    const state = () => JSON.stringify(tables.map(table => f.readTable(table)));
    const prior = state();
    try {
      const result = await f.store.mutateCustomerCommissionInDatabase('desktop-commission-adjustment-save', {
        customerId: customer.id, currencyCode, period: new Date().toISOString().slice(0, 7), amount,
        reason: 'Independent selected-currency regression', actor: 'admin', actorId: 1
      });
      const row = f.readTable('customer_commission_adjustment').find(item => item.id === result.adjustmentId);
      cases.push({ company, selected: currencyCode, input: amount, expectedMinor: expected, storedMinor: row.amount,
        storedCurrency: row.currency_code, passed: !expectedCode && row.amount === expected && row.currency_code === (currencyCode || company) });
    } catch (error) { cases.push({ company, selected: currencyCode, input: amount, expectedMinor: expected,
      passed: error.code === expectedCode && state() === prior, rolledBack: state() === prior,
      error: { code: error.code, message: error.message } }); }
  }
  await adjust('USD', 'XOF', '100', 100);
  await adjust('XOF', 'USD', '100', 10000);
  await adjust('XOF', 'USD', '1.23', 123);
  await adjust('XOF', 'USD', '-1.23', -123);
  await adjust('USD', 'NGN', '100', 10000);
  await adjust('XOF', 'NGN', '99', null, 'COMMISSION_MONEY_STEP_INVALID');
  await adjust('USD', 'UNKNOWN', '100', null, 'NUMERIC_VALUE_INVALID');
  await adjust('XOF', undefined, '100', 100);
  await adjust('USD', undefined, '1.23', 123);
  await prepareCompany('USD');
  const category = await act('desktop-goods-category-save', { name: 'Owner currency' });
  const goods = await act('desktop-goods-save', { categoryId: category.id, name: 'Owner item', size: '8', color: 'NATURE', originalPrice: '1.23', stock: 10 });
  const order = (await f.store.mutateDesktopOrderCreateInDatabase({ customer: 'Currency review buyer', items: [{ goodsId: goods.id, quantity: 1 }], actor: 'admin', actorId: 1 })).order;
  await f.store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, currencyCode: 'XOF', cashAmount: '1.23', collection: true, actor: 'admin', actorId: 1 });
  const payment = f.readTable('order_payment').find(row => row.order_no === order.orderNo);
  cases.push({ id: 'stored-order-currency-wins', company: 'USD', spoofedCurrency: 'XOF', originalCurrency: 'USD',
    expectedMinor: 123, storedMinor: payment.cash_amount, storedCurrency: payment.money_currency_code,
    passed: payment.cash_amount === 123 && payment.money_currency_code === 'USD' });
  const after = hashes(), dir = require('./test-evidence-path').validationPath('reviews');
  fs.mkdirSync(dir, { recursive: true });
  const output = path.join(dir, 'commission-currency-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
  fs.writeFileSync(output, JSON.stringify({ kind: 'author-regression-after-independent-finding', createdAt: new Date().toISOString(), fixture: f.root, fixedCompanyFixtures: fixtures,
    sourceHashesBefore: before, sourceHashesAfter: after, changedDuringRun: files.filter(file => before[file] !== after[file]), cases }, null, 2) + '\n');
  console.log(JSON.stringify({ output, cases }, null, 2));
  assert(cases.every(row => row.passed), 'The selected commission account currency must determine input units');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
