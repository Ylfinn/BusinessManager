const assert = require('node:assert/strict');
const { calculateOrderPricing, assertOrderPricing, cumulativeNetReturn, retainedNetAmount } = require('../src/shared/order-pricing');
const line = (lineId, unitPrice, quantity = 1) => ({ lineId, goodsId: lineId.charCodeAt(0), unitPrice, quantity, amount: unitPrice * quantity });
const result = calculateOrderPricing([line('A', 3000000, 2), line('B', 2000000, 2)], 'NGN', {
  lines: [{ lineId: 'A', kind: 'unit-price', value: '25000' }], order: { kind: 'amount', value: '9000' }
});
assert.equal(result.originalAmount, 10000000);
assert.equal(result.itemDiscountAmount, 1000000);
assert.equal(result.orderDiscountAmount, 900000);
assert.equal(result.orderAmount, 8100000);
assert.deepEqual(result.items.map(item => item.amount), [4500000, 3600000]);
assertOrderPricing(result);
const repeated = calculateOrderPricing(result.items, 'NGN', result.pricingInstructions);
assert.equal(repeated.orderAmount, 8100000, 'Reapplying an absolute quote must not compound the discounts.');
const reset = calculateOrderPricing(result.items, 'NGN', { reset: true });
assert.equal(reset.orderAmount, 10000000);
const proportions = calculateOrderPricing([line('A', 30000), line('B', 70000)], 'NGN', { order: { kind: 'amount', value: '100' } });
assert.deepEqual(proportions.items.map(item => item.amount), [27000, 63000]);
const tied = calculateOrderPricing([line('B', 10000), line('A', 10000), line('C', 10000)], 'NGN', { order: { kind: 'amount', value: '100' } });
assert.equal(tied.items.find(item => item.lineId === 'A').orderDiscountAllocated, 3400, 'Remainder allocation uses stable line identity.');
const three = calculateOrderPricing([line('A', 20000, 3)], 'NGN', { order: { kind: 'amount', value: '100' } }).items[0];
const targets = [0, 1, 2, 3].map(quantity => cumulativeNetReturn(three, quantity, 'NGN'));
assert.deepEqual(targets, [0, 16700, 33300, 50000]);
assert.deepEqual(targets.slice(1).map((value, index) => value - targets[index]), [16700, 16600, 16700]);
assert.equal(retainedNetAmount(three, 1, 'NGN'), 33300);
const usd = calculateOrderPricing([line('A', 1234)], 'USD', { lines: [{ lineId: 'A', kind: 'pay-rate', value: '90' }] });
assert.equal(usd.orderAmount, 1111);
const xof = calculateOrderPricing([line('A', 1234)], 'XOF', { lines: [{ lineId: 'A', kind: 'unit-reduction', value: '34' }] });
assert.equal(xof.orderAmount, 1200);
for (const pricing of [
  { lines: [{ lineId: 'A', kind: 'unit-price', value: '1000.50' }] },
  { lines: [{ lineId: 'A', kind: 'unit-price', value: '50' }] },
  { lines: [{ lineId: 'A', kind: 'unit-price', value: '0' }] },
  { lines: [{ lineId: 'A', kind: 'unit-price', value: '1100' }] },
  { order: { kind: 'amount', value: '1000' } },
  { order: { kind: 'amount', value: '1100' } }
]) assert.throws(() => calculateOrderPricing([line('A', 100000)], 'NGN', pricing));
assert.throws(() => calculateOrderPricing([line('A', 10000), line('B', 99990000)], 'NGN', { order: { kind: 'amount', value: '999900' } }), { code: 'ORDER_PRICING_ZERO_NOT_ALLOWED' });
assert.throws(() => calculateOrderPricing([line('A', 5000000000000000), line('B', 5000000000000000)], 'USD', {}));
assert.throws(() => assertOrderPricing({ ...result, orderAmount: result.orderAmount + 1 }), { code: 'ORDER_PRICING_CONSERVATION' });
console.log('ORDER_PRICING_CALCULATION_PASS');
