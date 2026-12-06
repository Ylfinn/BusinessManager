'use strict';

// The screen shows every payment but does not need its nested commission rule,
// allocation or tender evidence. Full detail reads, edits and exports retain
// those historical snapshots; only this explicit display projection is narrow.
const PAYMENT_FIELDS = Object.freeze([
  'time', 'amount', 'cashAmount', 'actualAmount', 'actualPaidAmount',
  'returnDeduction', 'returnDeductionAmount', 'refundDeduction', 'refundDeductionAmount',
  'prepaymentDeduction',
  'commissionDeduction', 'commissionDeductionAmount', 'remaining', 'source', 'method',
  'currencyCode', 'commissionCurrencyCode', 'customerCommissionRate',
  'customerCommissionRateLockedAt', 'salesCommissionRate', 'salesCommissionRateLockedAt',
  'recordedAction'
]);
function projectOrderPaymentDisplay(order) {
  if (!order || !Array.isArray(order.paymentRecords)) return order;
  return { ...order, paymentDisplayOnly: true, paymentRecords: order.paymentRecords.map(record => {
    if (!record || typeof record !== 'object') return record;
    return Object.fromEntries(PAYMENT_FIELDS.filter(key => Object.hasOwn(record, key)).map(key => [key, record[key]]));
  }) };
}
module.exports = { PAYMENT_FIELDS, projectOrderPaymentDisplay };
