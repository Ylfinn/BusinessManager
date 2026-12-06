const { roundMoney, moneyStepFor, legacyMoneyStepFor, moneyContext, checkedMinor, scopedMoneyCurrency } = require("./money");
const { RATE_SCALE, calculateCommission, normalizeCommissionLines } = require("./customer-commission");

const ALLOCATION_VERSION = 2;
function allocationError(message) {
  return Object.assign(new Error(message), { code: "COMMISSION_ALLOCATION_INVALID", status: 409 });
}
function weightInteger(value) {
  if (typeof value === "bigint") {
    if (value < 0n) throw allocationError("佣金分摊权重不能为负数。");
    return value;
  }
  const number = Number(value || 0);
  if (!Number.isSafeInteger(number) || number < 0) throw allocationError("佣金分摊权重必须为安全整数。");
  return BigInt(number);
}
function distributeInteger(total, inputWeights) {
  const weights = inputWeights.map(weightInteger);
  const result = weights.map(() => 0n);
  if (total === 0n) return result;
  const sum = weights.reduce((value, weight) => value + weight, 0n);
  if (total < 0n || sum <= 0n) throw allocationError("有佣金金额但没有可分摊的有效商品行。");
  const shares = weights.map((weight, index) => ({ index, amount: total * weight / sum, remainder: total * weight % sum }));
  let remainder = total - shares.reduce((value, row) => value + row.amount, 0n);
  shares.sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1);
  for (const row of shares) {
    if (remainder > 0n && row.remainder > 0n) { row.amount += 1n; remainder -= 1n; }
    result[row.index] = row.amount;
  }
  if (remainder !== 0n) throw allocationError("佣金分摊尾差无法闭合。");
  return result;
}
function splitMoneyAmount(total, weights, currencyCode = "NGN") {
  currencyCode = scopedMoneyCurrency(currencyCode);
  if (currencyCode?.amountFormatVersion === 2) {
    minorPostingStep(currencyCode);
    const amount = checkedMinor(total);
    if (amount < 0) throw allocationError("待分摊金额不能为负数。");
    // Posting has already happened. Split the recorded total in minimum units
    // so clipping to a historical receivable cannot discard any remainder.
    return distributeInteger(BigInt(amount), weights).map(value => checkedMinor(value));
  }
  const amount = Math.max(0, roundMoney(total, 0, currencyCode));
  const step = moneyStepFor(currencyCode);
  if (!amount) return weights.map(() => 0);
  return distributeInteger(BigInt(amount / step), weights).map((value) => Number(value) * step);
}

// Real NGN payment sources cannot contain fractional naira even though the V2
// storage unit is kobo. Divide the already posted total, retaining every naira.
function splitSettlementAmount(total, weights, currencyCode = 'NGN') {
  const contract=scopedMoneyCurrency(currencyCode);
  if(contract?.amountFormatVersion===2 && contract.currencyCode==='NGN') {
    const amount=checkedMinor(total);
    if(amount<0 || amount%100) throw allocationError('奈拉付款分摊必须使用整奈拉。');
    return distributeInteger(BigInt(amount/100),weights).map(value=>checkedMinor(value*100n));
  }
  return splitMoneyAmount(total,weights,currencyCode);
}

function minorPostingStep(contract) {
  const context = moneyContext(contract.currencyCode);
  if (contract.roundingPolicy && !["currency-minor", "legacy-major"].includes(contract.roundingPolicy)) throw allocationError("佣金舍入规则不受支持。");
  const step = contract.roundingPolicy === "legacy-major" ? legacyMoneyStepFor(context.currencyCode) * context.factor : context.postingStep;
  if (contract.moneyStep !== undefined && contract.moneyStep !== step) throw allocationError("佣金金额步长与版本不一致。");
  return step;
}

function contributionWeights(rule, calculation, metadata, allocations) {
  const previous = calculation.coverage?.previousLines || [];
  const next = calculation.coverage?.nextLines || metadata.map((line) => ({
    orderLineId: line.orderLineId, goodsId: line.goodsId, categoryId: line.categoryId,
    amount: line.lineAmount, quantity: line.orderedQuantity, customerCommissionRate: line.customerCommissionRate
  }));
  const previousById = new Map(normalizeCommissionLines(rule, previous).map((line) => [line.orderLineId, line]));
  const nextById = new Map(normalizeCommissionLines(rule, next).map((line) => [line.orderLineId, line]));
  const deltas = allocations.map((allocation) => {
    const id = String(allocation.orderLineId || allocation.lineId || "");
    const nextLine = nextById.get(id), previousLine = previousById.get(id);
    return {
      base: nextLine?.included ? Math.max(0, nextLine.amount - (previousLine?.included ? previousLine.amount : 0)) : 0,
      quantity: nextLine?.included ? Math.max(0, nextLine.quantity - (previousLine?.included ? previousLine.quantity : 0)) : 0,
      rate: nextLine?.customerCommissionRateScale || 0
    };
  });
  const baseWeights = deltas.map((row) => BigInt(row.base));
  const quantityWeights = deltas.map((row) => BigInt(row.quantity));
  let weights;
  if (rule.type === "product_rate") weights = deltas.map((row) => BigInt(row.base) * BigInt(row.rate));
  else {
    const bare = { ...rule, components: [] };
    const before = rule.type === "monthly_tier" ? calculation.previous : calculateCommission(bare, { lines: previous });
    const after = rule.type === "monthly_tier" ? calculation.next : calculateCommission(bare, { lines: next });
    const primary = BigInt(after?.rawNumerator || "0") - BigInt(before?.rawNumerator || "0");
    weights = primary > 0n ? distributeInteger(primary, baseWeights) : baseWeights.map(() => 0n);
  }
  const previousCalculation = calculation.previousEntitlement || calculation.previousComponents || calculateCommission(rule, { lines: previous });
  const nextCalculation = calculation.nextEntitlement || calculation.nextComponents || calculateCommission(rule, { lines: next });
  const primaryMonthly = rule.type === "monthly_tier" ? weights.reduce((sum, value) => sum + value, 0n) : 0n;
  for (let index = 0; index < rule.components.length; index++) {
    const component = rule.components[index];
    const before = previousCalculation.componentDetails?.[index];
    const after = nextCalculation.componentDetails?.[index];
    if (!after) continue;
    const delta = BigInt(after.deltaNumerator || "0") - BigInt(before?.deltaNumerator || "0");
    if (delta > 0n) {
      const added = distributeInteger(delta, component.type === "per_unit" ? quantityWeights : baseWeights);
      weights = weights.map((value, position) => value + added[position]);
    }
    if (["minimum", "cap"].includes(component.type)) {
      const target = BigInt(after.resultNumerator || "0") - BigInt(before?.resultNumerator || "0") + primaryMonthly;
      if (target < 0n) throw allocationError("规则在本次收款后产生了负佣金差额。");
      const positive = weights.some((value) => value > 0n);
      weights = distributeInteger(target, positive ? weights : baseWeights);
    }
  }
  return weights;
}

function allocatePaymentCommission(rule, calculation, metadata, allocations, channels) {
  const total = Math.max(0, Number(calculation.amount || 0));
  const weights = total ? contributionWeights(rule, calculation, metadata, allocations) : allocations.map(() => 0n);
  const currency = rule.amountFormatVersion === 2 ? rule : rule.currencyCode;
  const earned = splitMoneyAmount(total, weights, currency);
  let available = [...earned];
  const results = { earned, version: ALLOCATION_VERSION, weights: weights.map(String) };
  for (const name of ["recovery", "deduction", "wallet", "deferred"]) {
    const amount = Number(channels[name] || 0);
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > available.reduce((sum, value) => sum + value, 0)) {
      throw allocationError("佣金兑现渠道与已赚金额不一致。");
    }
    const shares = splitMoneyAmount(amount, available, currency);
    available = available.map((value, index) => value - shares[index]);
    results[name] = shares;
  }
  if (available.some((value) => value !== 0)) throw allocationError("佣金兑现渠道未完整分配已赚金额。");
  return results;
}

function cumulativeProration(total, quantity, sourceQuantity, currencyCode = "NGN") {
  currencyCode = scopedMoneyCurrency(currencyCode);
  if (![total, quantity, sourceQuantity].every(Number.isSafeInteger) || total < 0 || quantity < 0 || sourceQuantity <= 0 || quantity > sourceQuantity) {
    throw allocationError("累计佣金冲销的金额或数量无效。");
  }
  const minor = currencyCode?.amountFormatVersion === 2;
  if (quantity === sourceQuantity) return minor ? checkedMinor(total) : roundMoney(total, 0, currencyCode);
  const postingStep = minor ? minorPostingStep(currencyCode) : moneyStepFor(currencyCode);
  // V2 line allocations already divide a posted amount in minimum units.
  // Preserve the old quantum only for explicitly migrated historical rules.
  const step = BigInt(minor && currencyCode.roundingPolicy !== "legacy-major" ? 1 : postingStep);
  const numerator = BigInt(total) * BigInt(quantity), denominator = BigInt(sourceQuantity) * step;
  const rounded = ((numerator * 2n + denominator) / (denominator * 2n)) * step;
  return checkedMinor(rounded > BigInt(total) ? BigInt(total) : rounded);
}

module.exports = { ALLOCATION_VERSION, splitMoneyAmount, splitSettlementAmount, allocatePaymentCommission, cumulativeProration };
