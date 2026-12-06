'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, 'fixtures/scale-ui-scenarios.cjs'), 'utf8');
const start = source.indexOf('async function runScenario('), end = source.indexOf('\nmodule.exports', start);
assert(start > 0 && end > start);
let quantity = 6, waitedForNewRows = false;
const text = value => ({ textContent: value });
const document = { querySelector(selector) { return selector === '.page' ? { getAttribute: () => null } : { textContent: 'SO-20190101-00001' }; },
  querySelectorAll(selector) {
    if (selector === '#tableHead th') return [text('订单编号'), text('商品数量')];
    if (selector === '#tableBody tr') return [{ children: [text('SO-20190101-00001'), text(String(quantity))] }];
    return [];
  } };
const page = { locator() { return {}; }, async waitForFunction(condition, argument) {
  let result = vm.runInNewContext('(' + condition.toString() + ')(argument)', { document, argument });
  if (!result) { waitedForNewRows = true; quantity = 7; result = vm.runInNewContext('(' + condition.toString() + ')(argument)', { document, argument }); }
  assert(result, 'The saved result must eventually appear through the normal asynchronous render');
} };
const context = { assert, saveWithConfirmation: async () => {}, ui: { tableSnapshot: async () => ({ headers: ['订单编号','商品数量'], rows: [['SO-20190101-00001',String(quantity)]] }) } };
vm.createContext(context); vm.runInContext(source.slice(start, end), context);
(async () => {
  const verify = await context.runScenario({ page, one: () => ({ quantity: 7 }) }, 'historical-order-edit', { order: { id: 1, order_no: 'SO-20190101-00001', quantity: 6 } });
  assert(waitedForNewRows, 'Save timing cannot finish merely because the old row still contains the order number');
  assert.equal(verify().quantity, 7); console.log('SCALE_UI_SAVE_RESULT_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
