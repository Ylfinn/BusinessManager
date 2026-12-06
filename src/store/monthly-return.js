const { calculateMonthlyDelta, allocateFulfillment } = require("../shared/customer-commission");
const { cumulativeProration, splitMoneyAmount } = require("../shared/commission-allocation");
const { RETURN_AMOUNT_FIELDS, cumulativeReturnTarget } = require("../shared/commission-return");

// A monthly tier belongs to the customer/rule/month, even when one order is
// collected in several months. Keep the original month on every adjustment.
function reconcileMonthlyReturnTargets({ rule, allocations, targets, savedByLine, baseForPeriod, isRecoveryPeriod, noPositivePayment = false }) {
  const periods = new Set(allocations.map(row => row.period));
  const priorByLine = new Map();
  for (const target of targets) {
    const saved = savedByLine.get(target.lineId);
    const prior = JSON.parse(saved?.period_targets_json || "{}");
    priorByLine.set(target.lineId, prior);
    Object.keys(prior).forEach(period => periods.add(period));
  }
  const invalid = message => Object.assign(new Error(message), { code: "HISTORICAL_COMMISSION_REVIEW_REQUIRED", status: 409 });
  for (const target of targets) {
    const prior = priorByLine.get(target.lineId);
    if (target.previous.quantity > 0 && !Object.keys(prior).length) {
      if (periods.size === 0 && noPositivePayment && RETURN_AMOUNT_FIELDS.every(field => Number(target.previous[field] || 0) === 0)
        && Number(target.previous.componentEarned || 0) === 0 && Number(target.previous.deferredRecovery || 0) === 0) {
        target.next.periodTargets = {};
        continue;
      }
      if (periods.size !== 1) throw invalid("跨期历史退货缺少原收款期间的冲销证据，请先进行历史数据检查。");
      prior[[...periods][0]] = { ...target.previous };
    }
    target.next.periodTargets = {};
  }
  const sourcePeriodDeltas = [];
  for (const period of [...periods].sort()) {
    if (!/^\d{4}-\d{2}$/.test(period || "")) throw invalid("原付款的佣金账期待核对。");
    const byLine = new Map(allocations.filter(row => row.period === period).map(row => [row.lineId,row]));
    const states = targets.map(target => {
      const allocation = byLine.get(target.lineId) || {};
      const source = { sourceQuantity:target.sourceQuantity,
        ...Object.fromEntries(RETURN_AMOUNT_FIELDS.map(field => [field,Number(allocation[field] || 0)])) };
      const previous = priorByLine.get(target.lineId)[period] || {};
      const paidTargets=target.next.unpaidFirstPeriodTargets;
      const next = paidTargets ? {...Object.fromEntries([...RETURN_AMOUNT_FIELDS,'componentEarned'].map(field=>[field,0])),...paidTargets[period]}
        : cumulativeReturnTarget(source,target.next.quantity,rule.currencyCode);
      next.quantity=target.next.quantity;
      if (!paidTargets) next.componentEarned = cumulativeProration(Number(allocation.componentEarned || 0),target.next.quantity,target.sourceQuantity,rule.currencyCode);
      return { target, previous, next };
    });
    const baseDelta = states.reduce((sum,row) => sum + row.next.eligibleBase - Number(row.previous.eligibleBase || 0),0);
    const globalBase = baseForPeriod(period);
    if (globalBase < baseDelta) throw invalid("原账期的有效佣金基数不足，请先核对历史调整。");
    const tier = calculateMonthlyDelta({ ...rule, components:[] }, { previousBase:globalBase, nextBase:globalBase-baseDelta });
    const componentDelta = states.reduce((sum,row) => sum + row.next.componentEarned - Number(row.previous.componentEarned || 0),0);
    const amount = -Number(tier.amount) + componentDelta, sign = amount < 0 ? -1 : 1;
    const channelFields = ["instantDeduction","walletCredit","deferred","recoveryApplied"];
    let weights = channelFields.map(field => states.reduce((sum,row) => sum + Math.abs(row.next[field]-Number(row.previous[field] || 0)),0));
    if (!weights.some(Boolean)) {
      const fulfillment = allocateFulfillment(Math.abs(amount),rule,{ remainingReceivable:Math.abs(baseDelta) });
      weights = [fulfillment.deduction,fulfillment.wallet,fulfillment.deferred,0];
    }
    const channels = splitMoneyAmount(Math.abs(amount),weights,rule.currencyCode).map(value => value*sign);
    let lineWeights = states.map(row => Math.abs(row.next.eligibleBase-Number(row.previous.eligibleBase || 0))
      + Math.abs(row.next.componentEarned-Number(row.previous.componentEarned || 0)));
    if (!lineWeights.some(Boolean)) lineWeights = states.map(row => row.target.next.quantity || row.target.previous.quantity);
    const earnedParts = splitMoneyAmount(Math.abs(amount),lineWeights,rule.currencyCode);
    let available = [...earnedParts];
    const shares = {};
    channelFields.forEach((field,index) => {
      shares[field] = splitMoneyAmount(Math.abs(channels[index]),available,rule.currencyCode);
      available = available.map((value,lineIndex) => value-shares[field][lineIndex]);
    });
    states.forEach((row,index) => {
      row.next.earned = Number(row.previous.earned || 0)+sign*earnedParts[index];
      channelFields.forEach(field => { row.next[field] = Number(row.previous[field] || 0)+sign*shares[field][index]; });
      if (row.target.next.unpaidFirstPeriodTargets) {
        // A later order can have paid a monthly tier top-up for this order.
        // Recover that excess separately: it was never an automatic payment on
        // the returned order and cannot reduce this order's cash refund.
        const originalInstant=Number(row.target.next.unpaidFirstPeriodTargets[period]?.instantDeduction || 0);
        const excess=Math.max(0,row.next.instantDeduction-originalInstant);
        row.next.instantDeduction-=excess;row.next.recoveryApplied+=excess;
      }
      const deferredDelta = row.next.deferred-Number(row.previous.deferred || 0);
      const recovered = Number(row.previous.deferredRecovery || 0);
      row.next.deferredRecovery = recovered + (deferredDelta > 0 && isRecoveryPeriod(period) ? deferredDelta
        : deferredDelta < 0 ? -Math.min(-deferredDelta,recovered) : 0);
      row.target.next.periodTargets[period] = row.next;
    });
    sourcePeriodDeltas.push({ period, baseDelta, earnedDelta:amount });
  }
  let deferredRecoveryDelta = 0;
  const effect = Object.fromEntries(RETURN_AMOUNT_FIELDS.map(field => [field,0]));
  for (const target of targets) {
    const periodTargets = Object.values(target.next.periodTargets);
    for (const field of [...RETURN_AMOUNT_FIELDS,"componentEarned","deferredRecovery"]) {
      target.next[field] = periodTargets.reduce((sum,row) => sum+Number(row[field] || 0),0);
      if (field in effect) effect[field] += target.next[field]-Number(target.previous[field] || 0);
    }
    deferredRecoveryDelta += target.next.deferredRecovery-Number(target.previous.deferredRecovery || 0);
  }
  return { effect, sourcePeriodDeltas, deferredRecoveryDelta };
}

function reconcileDeferredReturnTargets({ targets, savedByLine, sourcePeriod, isRecoveryPeriod }) {
  const sourceDeltas = new Map();
  let deferredRecoveryDelta = 0;
  const invalid = message => Object.assign(new Error(message), { code: 'HISTORICAL_COMMISSION_REVIEW_REQUIRED', status: 409 });
  for (const target of targets) {
    const saved = savedByLine.get(target.lineId);
    const prior = JSON.parse(saved?.period_targets_json || '{}');
    const next = target.next.periodTargets || { [sourcePeriod]: { ...target.next } };
    if (!Object.keys(prior).length && [...RETURN_AMOUNT_FIELDS, 'componentEarned', 'deferredRecovery'].some(field => Number(target.previous[field] || 0) !== 0)) {
      const periods = Object.keys(next);
      if (periods.length !== 1) throw invalid('历史退货缺少唯一的原收款期间，请先核对。');
      prior[periods[0]] = { ...target.previous };
    }
    const previousRecovery = Number(target.previous.deferredRecovery || 0);
    const recordedRecovery = Object.values(prior).reduce((total, row) => {
      const recovered = Number(row.deferredRecovery || 0);
      if (recovered < 0 || recovered > Number(row.deferred || 0)) throw invalid('历史追偿与原期间递延佣金不一致，请先核对原始台账。');
      return total + recovered;
    }, 0);
    if (recordedRecovery !== previousRecovery) {
      const candidates = Object.entries(prior).filter(([period, row]) => !Object.hasOwn(row, 'deferredRecovery')
        && Number(row.deferred || 0) > 0 && isRecoveryPeriod(period));
      const missing = previousRecovery - recordedRecovery;
      const capacity = candidates.reduce((sum, [, row]) => sum + Number(row.deferred), 0);
      if (missing < 0 || missing > capacity || (candidates.length > 1 && missing !== capacity)) {
        throw invalid('历史递延追偿无法唯一分配回原付款期间，请先核对原始台账。');
      }
      for (const [, row] of candidates) row.deferredRecovery = candidates.length === 1 ? missing : Number(row.deferred);
    }
    let cumulativeRecovery = 0;
    const periods = new Set([...Object.keys(prior), ...Object.keys(next)]);
    for (const period of periods) {
      if (!/^\d{4}-\d{2}$/.test(period)) throw invalid('原付款的佣金账期待核对。');
      const previous = prior[period] || {};
      const value = next[period] || Object.fromEntries(RETURN_AMOUNT_FIELDS.map(field => [field, 0]));
      const delta = Number(value.deferred || 0) - Number(previous.deferred || 0);
      const recovered = Number(previous.deferredRecovery || 0);
      const periodRecovery = recovered + (delta > 0 && isRecoveryPeriod(period) ? delta
        : delta < 0 ? -Math.min(-delta, recovered) : 0);
      cumulativeRecovery += periodRecovery;
      if (periods.size > 1) value.deferredRecovery = periodRecovery;
      next[period] = value;
      const difference = sourceDeltas.get(period) || { period, baseDelta: 0, earnedDelta: 0 };
      difference.baseDelta += Number(value.eligibleBase || 0) - Number(previous.eligibleBase || 0);
      difference.earnedDelta += Number(value.earned || 0) - Number(previous.earned || 0);
      sourceDeltas.set(period, difference);
    }
    target.next.periodTargets = next;
    target.next.deferredRecovery = cumulativeRecovery;
    deferredRecoveryDelta += cumulativeRecovery - previousRecovery;
  }
  return { deferredRecoveryDelta, sourcePeriodDeltas: [...sourceDeltas.values()] };
}

module.exports = { reconcileMonthlyReturnTargets, reconcileDeferredReturnTargets };
