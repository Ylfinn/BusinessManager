const { cumulativeProration, splitMoneyAmount, ALLOCATION_VERSION } = require("./commission-allocation");

const RETURN_AMOUNT_FIELDS = ["earned", "instantDeduction", "walletCredit", "deferred", "recoveryApplied", "eligibleBase"];

function cumulativeReturnTarget(source, quantity, currencyCode) {
  const earned = cumulativeProration(source.earned, quantity, source.sourceQuantity, currencyCode);
  const channels = [source.instantDeduction, source.walletCredit, source.deferred, source.recoveryApplied];
  if (channels.reduce((sum, value) => sum + value, 0) !== source.earned) {
    throw Object.assign(new Error("原收款佣金渠道不守恒，请先进行历史数据检查。"), { code: "HISTORICAL_COMMISSION_REVIEW_REQUIRED", status: 409 });
  }
  const [instantDeduction, walletCredit, deferred, recoveryApplied] = splitMoneyAmount(earned, channels, currencyCode);
  return { quantity, earned, instantDeduction, walletCredit, deferred, recoveryApplied,
    eligibleBase: cumulativeProration(source.eligibleBase, quantity, source.sourceQuantity, currencyCode),
    algorithmVersion: ALLOCATION_VERSION };
}

function returnTargetDifference(next, previous) {
  return Object.fromEntries(RETURN_AMOUNT_FIELDS.map((field) => [field, Number(next[field] || 0) - Number(previous[field] || 0)]));
}

// A restoration first clears outstanding recovery, then returns the remainder
// to the wallet. Previously recovered credit must never be refunded twice.
function applyReturnWalletDelta(account, walletDelta, directRecoveryDelta = 0) {
  let balance = account.availableBalance, recovery = account.recoveryBalance;
  const debt = Math.max(0, walletDelta) + Math.max(0, directRecoveryDelta);
  const debit = Math.min(balance, Math.max(0, walletDelta));
  balance -= debit;
  recovery += debt - debit;
  const credit = Math.max(0, -walletDelta) + Math.max(0, -directRecoveryDelta);
  const cleared = Math.min(recovery, credit);
  recovery -= cleared;
  balance += credit - cleared;
  return { balanceDelta: balance - account.availableBalance, recoveryDelta: recovery - account.recoveryBalance,
    availableBalance: balance, recoveryBalance: recovery };
}

module.exports = { RETURN_AMOUNT_FIELDS, cumulativeReturnTarget, returnTargetDifference, applyReturnWalletDelta };
