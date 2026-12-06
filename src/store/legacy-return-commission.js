'use strict';

function legacyReturnCommissionEvidence(payload = {}) {
  const storedAmount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const items = Array.isArray(payload.items) ? payload.items : [];
  if (payload.commissionMigrationReviewRequired) return { amount: null, reviewRequired: true };
  if (storedAmount(payload.commissionReversal)) return { amount: payload.commissionReversal, reviewRequired: false };
  if (items.length && items.every(item => storedAmount(item.commissionReversal))) {
    return { amount: items.reduce((total, item) => total + item.commissionReversal, 0), reviewRequired: false };
  }
  const rates = [payload.customerCommissionRate, ...items.map(item => item.customerCommissionRate)];
  const knownRates = rates.filter(value => value !== undefined && value !== null && value !== '');
  const zeroRate = knownRates.length > 0 && knownRates.every(value => value === 0)
    && items.every(item => item.customerCommissionRate === 0 || payload.customerCommissionRate === 0)
    && items.every(item => !item.originalCommissionEarned && !item.commissionReversal);
  return { amount: zeroRate ? 0 : null, reviewRequired: !zeroRate };
}

module.exports = { legacyReturnCommissionEvidence };
