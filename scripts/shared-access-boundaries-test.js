'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const { mutationDescriptor } = require('../src/mutation-descriptors');
const { actionMutationScope } = require('../src/store/mutations/action-scope');
const { moneySearchTerm } = require('../src/shared/order-search');
const money = require('../src/shared/money');
const checks = [];
async function check(name, run) {
  try { await run(); checks.push({ name, passed: true }); }
  catch (error) { checks.push({ name, passed: false, message: error.message }); }
}
function icons() {
  const document = { createTextNode: value => ({ text: value }), createElementNS: (_namespace, tag) => ({ tag, setAttribute() {}, classList: { add() {} }, appendChild() {} }) };
  const context = vm.createContext({ window: {}, document });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/shared/ui-icons.js'), 'utf8'), context);
  return context.window.BusinessUIIcons;
}
(async () => {
  const icon = icons();
  for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    await check('unknown mutation descriptor ' + key, () => assert.equal(mutationDescriptor(key), null));
    await check('unknown mutation scope ' + key, () => assert.equal(actionMutationScope(key, {}), null));
    await check('unknown icon ' + key, () => assert.equal(icon.create(key).text, ''));
  }
  await check('inherited getter cannot authorize a mutation', () => {
    Object.defineProperty(Object.prototype, 'unexpectedInheritedAction', { configurable: true, get() { throw new Error('Inherited getter executed'); } });
    try { assert.equal(mutationDescriptor('unexpectedInheritedAction'), null); assert.equal(actionMutationScope('unexpectedInheritedAction', {}), null); }
    finally { delete Object.prototype.unexpectedInheritedAction; }
  });
  await check('known mutation and icon remain available', () => {
    assert.equal(mutationDescriptor('desktop-order-restore').deltaFamily, 'order');
    assert(actionMutationScope('desktop-order-save', { orderNo: 'SO-TEST' }));
    assert.equal(icon.create('copy').tag, 'svg');
  });
  for (const [input, expected] of [['$90,071,992,547,409.91', '90071992547409.91'], ['₦90,071,992,547,409.91', '90071992547409.91'],
    ['USD -90,071,992,547,409.91', '-90071992547409.91'], ['$+000012.3400', '12.34'], ['₦-0.00', '0'], ['0.00000001', '0.00000001'],
    ['00001', null], ['SO-20261107-00001', null], ['$12,34.50', null], ['$Infinity', null]]) {
    await check('money search ' + input, () => assert.equal(moneySearchTerm(input), expected));
  }
  await check('maximum supported USD cents stay exact', () => {
    assert.equal(money.decimalToMinor('90071992547409.91', 'USD', { posting: false }), Number.MAX_SAFE_INTEGER);
    assert.equal(moneySearchTerm('$90,071,992,547,409.91'), money.minorToDecimal(Number.MAX_SAFE_INTEGER, 'USD'));
  });
  const protocol = await import(pathToFileURL(path.join(__dirname, '../src/shared/dashboard-sales-protocol.mjs')).href);
  for (const [month, lastDay] of [['0099-02', '0099-02-28'], ['0000-02', '0000-02-29'], ['0100-02', '0100-02-28'], ['2000-02', '2000-02-29'], ['9999-12', '9999-12-31']]) {
    await check('accepted sales month ' + month, () => {
      assert(protocol.validSalesDate(month + '-01'));
      assert.deepEqual(protocol.salesPeriodRange('month', month), { start: month + '-01', end: lastDay });
    });
  }
  for (const [day, first] of [['2026-11-07', '2024-12-01'], ['0099-03-15', '0097-04-01'], ['0100-01-01', '0098-02-01'],
    ['0001-03-15', '0000-01-01'], ['0000-01-01', '0000-01-01']]) {
    await check('sales rolling history ' + day, () => {
      assert.equal(protocol.salesDailyFrom(day), first);
      assert(protocol.validSalesDate(first), 'Keep a valid bound inside the accepted four-digit date domain');
    });
  }
  await check('invalid calendar dates remain rejected', () => {
    assert.equal(protocol.validSalesDate('0099-02-29'), false);
    assert.equal(protocol.salesPeriodRange('month', '2026-13'), null);
    assert.throws(() => protocol.salesDailyFrom('2026-02-30'));
    assert.throws(() => require('../src/shared/business-time').businessInstant('0099-02-01'), /日期|时间/);
  });
  const failed = checks.filter(row => !row.passed);
  console.log(JSON.stringify({ kind: 'shared-access-boundary-regression', total: checks.length, passed: checks.length - failed.length, failed, success: failed.length === 0 }));
  if (failed.length) process.exitCode = 1;
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
