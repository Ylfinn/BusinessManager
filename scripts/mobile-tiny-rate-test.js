"use strict";
const assert = require('node:assert/strict');
const mobile = require('../src/shared/mobile-order');
const { withMoneyScope } = require('../src/shared/money-scope');
const { parseMoneyAmount } = require('../src/shared/money');
const { decimalRatio } = require('../src/shared/exact-ratio');
withMoneyScope({ amountFormatVersion: 2, currencyCode: 'USD' }, () => {
  const data = { settings: { amountFormatVersion: 2, customerCommissionRate: 0, salesCommissionRate: 0 }, configs: [{ code: 'currency_code', value: 'USD' }],
    customers: [{ id: 1, name: 'Buyer', salesRep: 'Rep', returnBalance: 0, commissionBalance: 0 }], salesReps: [{ id: 1, name: 'Rep', commissionRate: 1e-7 }], goods: [], auditLog: [],
    orders: [{ id: 1, orderNo: 'TINY-RATE', customer: 'Buyer', customerId: 1, salesRep: 'Rep', orderAmount: 100000000, payableAmount: 100000000,
      paidAmount: 0, arrearsAmount: 100000000, currencyCode: 'USD', amountFormatVersion: 2,
      items: [{ lineId: 'line1', goodsId: 1, itemName: 'Goods', quantity: 1, unitPrice: 100000000, amount: 100000000, customerCommissionRate: 1e-7 }] }] };
  const result = mobile.applyOrderPaymentMutation(data, { orderNo: 'TINY-RATE', cashAmount: 100000000, collection: true, method: '现金' });
  assert.equal(result.paymentRecord.allocations[0].commissionAmount, 10, 'USD 1,000,000 at a validated rate of 0.00001% posts ten cents');
  assert.equal(mobile.exactSalesCommissionForRecords([{ cashAmount: 100000000, salesCommissionRate: 1e-7 }], 'USD'), 10);
  assert.equal(mobile.exactSalesCommissionForRecords([{ cashAmount: -100000000, salesCommissionRate: 1e-7, reversal: true }], 'USD'), -10);
  assert.equal(mobile.exactSalesCommissionForRecords([{ cashAmount: 10000000, salesCommissionRate: 0.00001 }], 'USD'), 100);
  for (const salesCommissionRate of ['bad', Infinity, ' ', true, -0.1, 1.1]) {
    assert.throws(() => mobile.exactSalesCommissionForRecords([{ cashAmount: 100000000, salesCommissionRate }], 'USD'), { code: 'EXACT_RATIO_INVALID' });
  }
  assert.throws(() => decimalRatio('1e-7'), { code: 'EXACT_RATIO_INVALID' });
  assert.throws(() => parseMoneyAmount('1e3', 'USD', 'business'));
});
console.log('MOBILE_TINY_RATE_PASS (snapshot rates, item allocation, reversal, strict external decimal amounts)');
