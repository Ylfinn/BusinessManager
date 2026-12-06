const {
  currencyDescriptor,
  moneyStepFor,
  legacyMoneyStepFor,
  moneyContext,
  minorToDecimal,
  addSafeIntegers,
  normalizeCurrencyCode,
  strictSafeInteger
} = require("./money");

const RATE_SCALE = 100000000;
const BPS_SCALE = 10000;

const COMMISSION_RULE_TYPES = Object.freeze([
  "disabled",
  "product_rate",
  "order_tier",
  "monthly_tier",
  "custom"
]);
const COMMISSION_BASE_TYPES = Object.freeze([
  "actual_payment",
  "full_order_first_positive_payment"
]);
const COMMISSION_TIER_ALGORITHMS = Object.freeze(["volume", "progressive"]);
const COMMISSION_FULFILLMENT_TYPES = Object.freeze([
  "monthly",
  "instant_deduction",
  "wallet",
  "mixed"
]);
const COMMISSION_COMPONENT_TYPES = Object.freeze([
  "percentage",
  "per_order",
  "per_unit",
  "bonus",
  "minimum",
  "cap"
]);
const COMMISSION_COMPONENT_ORDER = Object.freeze([
  "percentage",
  "per_order",
  "per_unit",
  "bonus",
  "minimum",
  "cap"
]);
const COMMISSION_COMPONENT_ORDER_INDEX = new Map(
  COMMISSION_COMPONENT_ORDER.map((type, index) => [type, index])
);
const COMMISSION_SCOPE_TYPES = Object.freeze(["company", "group", "customer"]);

function text(value) {
  return value === undefined || value === null ? "" : String(value);
}

function commissionSettlementPaymentChannel(payload = {}) {
  const settlementType = text(payload.settlementType || payload.type || "offline_paid");
  const accountId = Number(payload.financeAccountId);
  return settlementType === "offline_paid"
    ? text(payload.paymentChannel || (Number.isFinite(accountId) && accountId > 0 ? "finance_account" : "external"))
    : "wallet";
}

function assertCommissionFinanceSettlementAccess(payload = {}) {
  if (commissionSettlementPaymentChannel(payload) !== "finance_account") return;
  // Main always replaces this metadata with its authenticated session. Its
  // omission remains compatible with existing private trusted DAO callers.
  if (!Object.prototype.hasOwnProperty.call(payload, "actorAccess")) return;
  const access = payload.actorAccess;
  if (access && typeof access === "object" && !Array.isArray(access)
      && (access.admin === true || (Array.isArray(access.permissions)
        && access.permissions.every(permission => typeof permission === "string")
        && access.permissions.includes("financeEntry")))) return;
  const error = commissionError("FORBIDDEN", "从系统资金账户支付客户佣金还需要资金收支登记权限。");
  error.status = 403;
  throw error;
}

function commissionError(code, message, detail = {}) {
  const error = new Error(message);
  error.code = code;
  error.status = 400;
  error.detail = detail;
  return error;
}

function enumValue(value, values, fallback, label) {
  const normalized = text(value || fallback).trim();
  if (!values.includes(normalized)) {
    throw commissionError("COMMISSION_RULE_INVALID", `${label}无效：${normalized || "空"}`);
  }
  return normalized;
}

function safeInteger(value, fallback = 0, label = "数值") {
  const source = value === undefined || value === null || value === "" ? fallback : value;
  try {
    return strictSafeInteger(source, { label });
  } catch (error) {
    throw commissionError("COMMISSION_RULE_INVALID", error.message, { label, value });
  }
}

function nonNegativeInteger(value, fallback = 0, label = "金额") {
  const amount = safeInteger(value, fallback, label);
  if (amount < 0) throw commissionError("COMMISSION_RULE_INVALID", `${label}不能为负数。`, { value });
  return amount;
}

function normalizeRateScale(value, fallback = 0, label = "佣金比例") {
  if (value === undefined || value === null || value === "") value = fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) throw commissionError("COMMISSION_RULE_INVALID", `${label}必须是有效数字。`);
  if (numeric < 0 || numeric > 1) throw commissionError("COMMISSION_RULE_INVALID", `${label}必须在 0% 到 100% 之间。`);
  const scaled = Math.round(numeric * RATE_SCALE);
  if (!Number.isSafeInteger(scaled) || scaled < 0 || scaled > RATE_SCALE) {
    throw commissionError("COMMISSION_RULE_INVALID", `${label}必须在 0% 到 100% 之间。`);
  }
  return scaled;
}

function rateScaleFromInput(input = {}, fallback = 0, label = "佣金比例") {
  const supplied = [];
  if (input.rateScale !== undefined) {
    const scale = safeInteger(input.rateScale, 0, label);
    if (scale < 0 || scale > RATE_SCALE) throw commissionError("COMMISSION_RULE_INVALID", `${label}必须在 0% 到 100% 之间。`);
    supplied.push(scale);
  }
  if (input.rateBps !== undefined) {
    const rateBps = safeInteger(input.rateBps, 0, label);
    supplied.push(normalizeRateScale(rateBps / BPS_SCALE, fallback, label));
  }
  if (input.ratePercent !== undefined) supplied.push(normalizeRateScale(Number(input.ratePercent) / 100, fallback, label));
  if (input.rate !== undefined) supplied.push(normalizeRateScale(input.rate, fallback, label));
  if (supplied.some((value) => value !== supplied[0])) throw commissionError("COMMISSION_RULE_INVALID", `${label}的不同单位表示不一致。`);
  return supplied.length ? supplied[0] : normalizeRateScale(fallback, 0, label);
}

function rateDecimal(rateScale) {
  return safeInteger(rateScale, 0, "比例刻度") / RATE_SCALE;
}

function assertMoneyStep(value, currencyCode, label, options = {}) {
  const amount = safeInteger(value, 0, label);
  if (options.allowNegative !== true && amount < 0) {
    throw commissionError("COMMISSION_RULE_INVALID", `${label}不能为负数。`);
  }
  const step = typeof currencyCode === "object" ? currencyCode.moneyStep : moneyStepFor(currencyCode);
  if (amount % step !== 0) {
    throw commissionError(
      "COMMISSION_MONEY_STEP_INVALID",
      `${label}必须是 ${currencyDescriptor(currencyCode).symbol}${typeof currencyCode === "object" && currencyCode.amountFormatVersion === 2 ? minorToDecimal(step, currencyCode.currencyCode) : step} 的整数倍。`,
      { value: amount, currencyCode, moneyStep: step }
    );
  }
  return amount;
}

// The persistence boundary must supply the format. A renderer cannot turn a
// legacy major-unit ledger into a minor-unit ledger by adding a payload flag.
function ruleMoneyContract(input, options) {
  const amountFormatVersion = options.amountFormatVersion ?? 1;
  if (![1, 2].includes(amountFormatVersion) || (input.amountFormatVersion !== undefined && input.amountFormatVersion !== amountFormatVersion)) {
    throw commissionError("COMMISSION_MONEY_FORMAT_MISMATCH", "佣金金额格式与账本不一致。");
  }
  const currencyCode = amountFormatVersion === 2
    ? moneyContext(input.currencyCode || options.currencyCode).currencyCode
    : normalizeCurrencyCode(input.currencyCode || options.currencyCode || "NGN");
  const context = amountFormatVersion === 2 ? moneyContext(currencyCode) : null;
  const legacy = amountFormatVersion === 2 && options.preserveLegacyRounding === true;
  const moneyStep = context ? (legacy ? legacyMoneyStepFor(currencyCode) * context.factor : context.postingStep) : legacyMoneyStepFor(currencyCode);
  const roundingPolicy = legacy ? "legacy-major" : "currency-minor";
  if (amountFormatVersion === 2 && ((input.moneyStep !== undefined && input.moneyStep !== moneyStep)
      || (input.roundingPolicy !== undefined && input.roundingPolicy !== roundingPolicy))) {
    throw commissionError("COMMISSION_MONEY_FORMAT_MISMATCH", "佣金舍入规则与可信金额版本不一致。");
  }
  return { currencyCode, moneyStep, ...(context ? { amountFormatVersion, minorDigits: context.minorDigits, roundingPolicy } : {}) };
}

function calculationRule(input, context = {}) {
  if (input.payloadVersion === 1 && input.amountFormatVersion === undefined) return input;
  if (input.payloadVersion === 2 && input.amountFormatVersion === 2) {
    return normalizeRuleVersion(input, { amountFormatVersion: 2, preserveLegacyRounding: input.roundingPolicy === "legacy-major" });
  }
  return normalizeRuleVersion(input, context);
}

function roundRationalToStep(numerator, denominator, step) {
  const num = BigInt(numerator);
  const den = BigInt(denominator);
  const moneyStep = BigInt(step);
  if (den <= 0n || moneyStep <= 0n) throw commissionError("COMMISSION_CALC_INVALID", "佣金舍入参数无效。");
  if (num === 0n) return 0;
  const sign = num < 0n ? -1n : 1n;
  const absolute = num < 0n ? -num : num;
  const stepDenominator = den * moneyStep;
  const units = (absolute * 2n + stepDenominator) / (stepDenominator * 2n);
  const rounded = sign * units * moneyStep;
  const result = Number(rounded);
  if (!Number.isSafeInteger(result)) throw commissionError("COMMISSION_CALC_OVERFLOW", "佣金计算结果超过安全整数范围。");
  return result;
}

function roundCommission(value, currencyCode) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) throw commissionError("COMMISSION_CALC_INVALID", "佣金计算结果无效。");
  const scale = 1000000;
  return roundRationalToStep(BigInt(Math.round(numeric * scale)), BigInt(scale), moneyStepFor(currencyCode));
}

function multiplyRate(amount, rateScale, currencyCode) {
  const base = safeInteger(amount, 0, "计佣基数");
  const rate = safeInteger(rateScale, 0, "佣金比例刻度");
  return roundRationalToStep(BigInt(base) * BigInt(rate), BigInt(RATE_SCALE), moneyStepFor(currencyCode));
}

function normalizeTier(input = {}, index, currencyCode) {
  const minAmount = assertMoneyStep(input.minAmount ?? input.threshold ?? 0, currencyCode, `第 ${index + 1} 档起始金额`);
  const rawMax = input.maxAmount;
  const maxAmount = rawMax === undefined || rawMax === null || rawMax === ""
    ? null
    : assertMoneyStep(rawMax, currencyCode, `第 ${index + 1} 档结束金额`);
  if (maxAmount !== null && maxAmount <= minAmount) {
    throw commissionError("COMMISSION_TIER_INVALID", `第 ${index + 1} 档结束金额必须大于起始金额。`);
  }
  return {
    id: input.id ?? null,
    minAmount,
    maxAmount,
    rateScale: rateScaleFromInput(input, 0, `第 ${index + 1} 档佣金比例`),
    bonusAmount: assertMoneyStep(input.bonusAmount ?? 0, currencyCode, `第 ${index + 1} 档奖金`),
    label: text(input.label).trim()
  };
}

function validateTiers(tiers = [], currencyCode) {
  if (!tiers.length) throw commissionError("COMMISSION_TIER_INVALID", "阶梯规则至少需要一个档位。");
  if (tiers[0].minAmount !== 0) throw commissionError("COMMISSION_TIER_INVALID", "阶梯必须从 0 开始。");
  tiers.forEach((tier, index) => {
    if (index < tiers.length - 1) {
      if (tier.maxAmount === null) throw commissionError("COMMISSION_TIER_INVALID", "只有最后一档可以没有上限。");
      if (tier.maxAmount !== tiers[index + 1].minAmount) {
        throw commissionError("COMMISSION_TIER_INVALID", "阶梯必须连续且不能重叠。", { index, currencyCode });
      }
    } else if (tier.maxAmount !== null) {
      throw commissionError("COMMISSION_TIER_INVALID", "最后一档必须没有上限。");
    }
  });
  return tiers;
}

function normalizeComponent(input = {}, index, currencyCode) {
  const type = enumValue(input.type, COMMISSION_COMPONENT_TYPES, "percentage", `第 ${index + 1} 个组件类型`);
  const component = {
    id: input.id ?? null,
    type,
    orderIndex: index,
    label: text(input.label).trim(),
    rateScale: 0,
    amount: 0,
    threshold: 0
  };
  if (type === "percentage") component.rateScale = rateScaleFromInput(input, 0, component.label || "百分比组件");
  if (["per_order", "per_unit", "bonus", "minimum", "cap"].includes(type)) {
    component.amount = assertMoneyStep(input.amount ?? 0, currencyCode, component.label || "组件金额");
  }
  if (type === "bonus") component.threshold = assertMoneyStep(input.threshold ?? 0, currencyCode, component.label || "奖金门槛");
  return component;
}

function sortComponents(components = []) {
  return [...components].sort((left, right) =>
    (COMMISSION_COMPONENT_ORDER_INDEX.get(left.type) ?? Number.MAX_SAFE_INTEGER)
      - (COMMISSION_COMPONENT_ORDER_INDEX.get(right.type) ?? Number.MAX_SAFE_INTEGER)
    || left.orderIndex - right.orderIndex
  );
}

function normalizeGoodsScope(input = {}) {
  const ids = (value) => [...new Set((Array.isArray(value) ? value : [])
    .map((item) => safeInteger(item, 0, "商品范围编号"))
    .filter((item) => item > 0))].sort((left, right) => left - right);
  return {
    includeGoodsIds: ids(input.includeGoodsIds),
    excludeGoodsIds: ids(input.excludeGoodsIds),
    includeCategoryIds: ids(input.includeCategoryIds),
    excludeCategoryIds: ids(input.excludeCategoryIds)
  };
}

function normalizeRuleVersion(input = {}, options = {}) {
  const contract = ruleMoneyContract(input, options);
  const currencyCode = contract.currencyCode;
  const type = enumValue(input.type, COMMISSION_RULE_TYPES, "product_rate", "规则类型");
  const basis = enumValue(input.basis, COMMISSION_BASE_TYPES, "actual_payment", "计佣基数");
  const tierAlgorithm = enumValue(input.tierAlgorithm, COMMISSION_TIER_ALGORITHMS, "volume", "阶梯算法");
  const fulfillmentType = enumValue(input.fulfillmentType, COMMISSION_FULFILLMENT_TYPES, "monthly", "兑现方式");
  const tiers = ["order_tier", "monthly_tier"].includes(type)
    ? validateTiers((input.tiers || []).map((tier, index) => normalizeTier(tier, index, contract)), currencyCode)
    : [];
  const components = sortComponents(
    (input.components || []).map((component, index) => normalizeComponent(component, index, contract))
  ).map((component, index) => ({ ...component, orderIndex: index }));
  const deductionRateScale = fulfillmentType === "mixed"
    ? rateScaleFromInput({
      rateScale: input.deductionRateScale,
      rateBps: input.deductionRateBps,
      ratePercent: input.deductionPercent,
      rate: input.deductionRate
    }, 0.5, "即时抵扣比例")
    : fulfillmentType === "instant_deduction" ? RATE_SCALE : 0;
  if (type === "disabled" && (tiers.length || components.length)) {
    throw commissionError("COMMISSION_RULE_INVALID", "停用佣金规则不能包含阶梯或计算组件。");
  }
  const businessTimeZone = text(input.businessTimeZone || options.businessTimeZone || "Africa/Lagos").trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: businessTimeZone }).format(new Date());
  } catch (_error) {
    throw commissionError("COMMISSION_RULE_INVALID", `公司业务时区无效：${businessTimeZone}`);
  }
  return {
    id: input.id ?? null,
    ruleId: input.ruleId ?? null,
    versionNo: safeInteger(input.versionNo ?? 1, 1, "规则版本号"),
    code: text(input.code).trim(),
    name: text(input.name || "客户佣金规则").trim(),
    status: text(input.status || "draft").trim(),
    type,
    basis,
    tierAlgorithm,
    fulfillmentType,
    deductionRateScale,
    ...contract,
    businessTimeZone,
    customerVisible: input.customerVisible !== false,
    progressVisible: input.progressVisible === true,
    goodsScope: normalizeGoodsScope(input.goodsScope || input),
    tiers,
    components,
    effectiveFrom: text(input.effectiveFrom).trim(),
    effectiveTo: text(input.effectiveTo).trim(),
    createdAt: text(input.createdAt).trim(),
    payloadVersion: contract.amountFormatVersion === 2 ? 2 : 1
  };
}

function lineIncluded(rule, line = {}) {
  const scope = rule.goodsScope || {};
  const goodsId = safeInteger(line.goodsId ?? 0, 0, "商品编号");
  const categoryId = safeInteger(line.categoryId ?? 0, 0, "商品类别编号");
  if ((scope.excludeGoodsIds || []).includes(goodsId)) return false;
  if ((scope.excludeCategoryIds || []).includes(categoryId)) return false;
  if ((scope.includeGoodsIds || []).length && !(scope.includeGoodsIds || []).includes(goodsId)) return false;
  if ((scope.includeCategoryIds || []).length && !(scope.includeCategoryIds || []).includes(categoryId)) return false;
  return true;
}

function normalizedLines(rule, lines = []) {
  return (Array.isArray(lines) ? lines : []).map((line, index) => ({
    index,
    orderLineId: text(line.orderLineId || line.lineId || index + 1),
    goodsId: safeInteger(line.goodsId ?? 0, 0, "商品编号"),
    categoryId: safeInteger(line.categoryId ?? 0, 0, "商品类别编号"),
    amount: nonNegativeInteger(line.amount ?? line.baseAmount ?? 0, 0, "订单行成交金额"),
    quantity: nonNegativeInteger(line.quantity ?? 0, 0, "订单行数量"),
    customerCommissionRateScale: line.customerCommissionRateScale !== undefined
      ? safeInteger(line.customerCommissionRateScale, 0, "商品佣金比例刻度")
      : rateScaleFromInput({ rate: line.customerCommissionRate ?? line.commissionRate ?? 0 }, 0, "商品佣金比例"),
    included: lineIncluded(rule, line)
  }));
}

function tierAt(tiers, amount) {
  const value = safeInteger(amount, 0, "阶梯金额");
  return tiers.find((tier) => value >= tier.minAmount && (tier.maxAmount === null || value < tier.maxAmount)) || null;
}

function tierCommissionRaw(rule, amount) {
  const base = Math.max(0, safeInteger(amount, 0, "阶梯计佣金额"));
  if (!base) return { numerator: 0n, denominator: BigInt(RATE_SCALE), tier: tierAt(rule.tiers, 0), segments: [] };
  if (rule.tierAlgorithm === "volume") {
    const tier = tierAt(rule.tiers, base);
    if (!tier) throw commissionError("COMMISSION_TIER_INVALID", "计佣金额未被阶梯覆盖。", { base });
    return {
      numerator: BigInt(base) * BigInt(tier.rateScale) + BigInt(tier.bonusAmount) * BigInt(RATE_SCALE),
      denominator: BigInt(RATE_SCALE),
      tier,
      segments: [{ from: 0, to: base, amount: base, rateScale: tier.rateScale, bonusAmount: tier.bonusAmount }]
    };
  }
  let numerator = 0n;
  const segments = [];
  let selectedTier = rule.tiers[0];
  for (const tier of rule.tiers) {
    if (base < tier.minAmount) break;
    selectedTier = tier;
    const upper = tier.maxAmount === null ? base : Math.min(base, tier.maxAmount);
    const segmentAmount = Math.max(0, upper - tier.minAmount);
    if (segmentAmount > 0) {
      numerator += BigInt(segmentAmount) * BigInt(tier.rateScale);
      segments.push({ from: tier.minAmount, to: upper, amount: segmentAmount, rateScale: tier.rateScale, bonusAmount: 0 });
    }
    if (base >= tier.minAmount && (tier.maxAmount === null || base < tier.maxAmount) && tier.bonusAmount) {
      numerator += BigInt(tier.bonusAmount) * BigInt(RATE_SCALE);
      segments.push({ from: base, to: base, amount: 0, rateScale: 0, bonusAmount: tier.bonusAmount });
    }
  }
  return { numerator, denominator: BigInt(RATE_SCALE), tier: selectedTier, segments };
}

function rawProductCommission(lines) {
  let numerator = 0n;
  const details = [];
  for (const line of lines.filter((row) => row.included)) {
    numerator += BigInt(line.amount) * BigInt(line.customerCommissionRateScale);
    details.push({
      type: "product_rate",
      orderLineId: line.orderLineId,
      baseAmount: line.amount,
      rateScale: line.customerCommissionRateScale
    });
  }
  return { numerator, denominator: BigInt(RATE_SCALE), details };
}

function applyComponentsRaw(rule, context, startingNumerator = 0n) {
  const baseAmount = context.baseAmount;
  const quantity = context.quantity;
  let numerator = startingNumerator;
  const details = [];
  for (const component of rule.components) {
    let delta = 0n;
    if (component.type === "percentage") delta = BigInt(baseAmount) * BigInt(component.rateScale);
    else if (component.type === "per_order" && baseAmount > 0) delta = BigInt(component.amount) * BigInt(RATE_SCALE);
    else if (component.type === "per_unit") delta = BigInt(component.amount) * BigInt(quantity) * BigInt(RATE_SCALE);
    else if (component.type === "bonus" && baseAmount > 0 && baseAmount >= component.threshold) delta = BigInt(component.amount) * BigInt(RATE_SCALE);
    else if (component.type === "minimum" && (baseAmount > 0 || quantity > 0 || numerator > 0n)) numerator = numerator < BigInt(component.amount) * BigInt(RATE_SCALE)
      ? BigInt(component.amount) * BigInt(RATE_SCALE) : numerator;
    else if (component.type === "cap" && (baseAmount > 0 || quantity > 0 || numerator > 0n)) numerator = numerator > BigInt(component.amount) * BigInt(RATE_SCALE)
      ? BigInt(component.amount) * BigInt(RATE_SCALE) : numerator;
    if (!["minimum", "cap"].includes(component.type)) numerator += delta;
    details.push({ ...component, deltaNumerator: delta.toString(), resultNumerator: numerator.toString() });
  }
  return { numerator, details };
}

function calculateCommission(inputRule = {}, context = {}) {
  const rule = calculationRule(inputRule, context);
  const lines = normalizedLines(rule, context.lines || []);
  const eligibleLines = lines.filter((line) => line.included);
  const derivedBase = eligibleLines.reduce((sum, line) => addSafeIntegers(sum, line.amount, "计佣基数累计"), 0);
  const baseAmount = nonNegativeInteger(context.baseAmount ?? derivedBase, derivedBase, "计佣基数");
  const quantity = nonNegativeInteger(context.quantity ?? eligibleLines.reduce((sum, line) => sum + line.quantity, 0), 0, "计佣数量");
  let primary = { numerator: 0n, denominator: BigInt(RATE_SCALE), details: [] };
  let tier = null;
  let segments = [];
  if (rule.type === "product_rate") primary = rawProductCommission(eligibleLines);
  else if (["order_tier", "monthly_tier"].includes(rule.type)) {
    const tierResult = tierCommissionRaw(rule, baseAmount);
    primary = { numerator: tierResult.numerator, denominator: tierResult.denominator, details: [] };
    tier = tierResult.tier;
    segments = tierResult.segments;
  }
  const componentResult = applyComponentsRaw(rule, { baseAmount, quantity }, primary.numerator);
  const amount = roundRationalToStep(componentResult.numerator, BigInt(RATE_SCALE), rule.moneyStep);
  return {
    amount,
    baseAmount,
    quantity,
    currencyCode: rule.currencyCode,
    moneyStep: rule.moneyStep,
    ...(rule.amountFormatVersion === 2 ? { amountFormatVersion: 2, minorDigits: rule.minorDigits, roundingPolicy: rule.roundingPolicy } : {}),
    ruleVersionId: rule.id,
    ruleType: rule.type,
    tier: tier ? { ...tier, rate: rateDecimal(tier.rateScale) } : null,
    segments: segments.map((segment) => ({ ...segment, rate: rateDecimal(segment.rateScale) })),
    lineDetails: primary.details,
    componentDetails: componentResult.details,
    rawNumerator: componentResult.numerator.toString(),
    rawDenominator: String(RATE_SCALE)
  };
}

function calculateMonthlyDelta(inputRule = {}, context = {}) {
  const rule = calculationRule(inputRule, context);
  if (rule.type !== "monthly_tier") throw commissionError("COMMISSION_RULE_INVALID", "月累计差额只能使用月累计阶梯规则。");
  const previousBase = nonNegativeInteger(context.previousBase ?? 0, 0, "变更前月累计金额");
  const nextBase = nonNegativeInteger(context.nextBase ?? previousBase, previousBase, "变更后月累计金额");
  const previous = calculateCommission(rule, { baseAmount: previousBase, quantity: context.previousQuantity ?? 0, lines: [] });
  const next = calculateCommission(rule, { baseAmount: nextBase, quantity: context.nextQuantity ?? context.previousQuantity ?? 0, lines: [] });
  return {
    amount: addSafeIntegers(next.amount, -previous.amount, "月累计佣金差额"),
    previous,
    next,
    previousBase,
    nextBase,
    downgraded: nextBase < previousBase,
    upgraded: next.amount > previous.amount
  };
}

function simulateRuleBoundaries(inputRule = {}) {
  const rule = calculationRule(inputRule);
  if (!["order_tier", "monthly_tier"].includes(rule.type)) return [];
  const points = new Set([0]);
  for (const tier of rule.tiers) {
    if (tier.minAmount <= 0) continue;
    points.add(Math.max(0, tier.minAmount - rule.moneyStep));
    points.add(tier.minAmount);
    points.add(tier.minAmount + rule.moneyStep);
  }
  return [...points].sort((left, right) => left - right).map((baseAmount) => {
    const result = calculateCommission(rule, { baseAmount, quantity: 0, lines: [] });
    if (!Number.isSafeInteger(result.amount) || result.amount < 0 || result.amount % rule.moneyStep !== 0) {
      throw commissionError("COMMISSION_BOUNDARY_SIMULATION_FAILED", "佣金规则临界值模拟失败。", {
        baseAmount,
        amount: result.amount,
        currencyCode: rule.currencyCode,
        moneyStep: rule.moneyStep
      });
    }
    return {
      baseAmount,
      amount: result.amount,
      tierMinAmount: result.tier?.minAmount ?? null,
      tierMaxAmount: result.tier?.maxAmount ?? null
    };
  });
}

function allocateFulfillment(total, inputRule = {}, context = {}) {
  const rule = calculationRule(inputRule, context);
  const amount = nonNegativeInteger(total, 0, "待兑现佣金");
  const remainingReceivable = nonNegativeInteger(context.remainingReceivable ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, "订单剩余应收");
  if (rule.fulfillmentType === "monthly") return { total: amount, deduction: 0, wallet: 0, deferred: amount };
  if (rule.fulfillmentType === "wallet") return { total: amount, deduction: 0, wallet: amount, deferred: 0 };
  const desiredDeduction = rule.fulfillmentType === "instant_deduction"
    ? amount
    : roundRationalToStep(BigInt(amount) * BigInt(rule.deductionRateScale), BigInt(RATE_SCALE), rule.moneyStep);
  let deduction = Math.min(amount, desiredDeduction, remainingReceivable);
  if (rule.amountFormatVersion === 2) {
    // Recovery can leave a whole-naira commission remainder smaller than the
    // ordinary settlement step. Keep that remainder in the wallet, never round
    // a posted entitlement up. Only a trusted migrated original can settle its
    // exact historical tail.
    const step = moneyContext(rule.currencyCode).businessStep;
    if (!(context.allowHistoricalTail === true && deduction === remainingReceivable)) deduction -= deduction % step;
  }
  const wallet = amount - deduction;
  return { total: amount, deduction, wallet, deferred: 0 };
}

function assignmentPriority(scopeType) {
  return ({ company: 1, group: 2, customer: 3 })[scopeType] || 0;
}

function assignmentMatches(assignment, context) {
  const scopeType = enumValue(assignment.scopeType, COMMISSION_SCOPE_TYPES, "company", "规则适用范围");
  if (scopeType === "customer" && safeInteger(assignment.customerId, 0, "客户编号") !== safeInteger(context.customerId, 0, "客户编号")) return false;
  if (scopeType === "group" && safeInteger(assignment.groupId, 0, "客户分组编号") !== safeInteger(context.groupId, 0, "客户分组编号")) return false;
  const at = text(context.at || new Date().toISOString());
  if (assignment.effectiveFrom && at < text(assignment.effectiveFrom)) return false;
  if (assignment.effectiveTo && at >= text(assignment.effectiveTo)) return false;
  return true;
}

function resolveRuleVersion(assignments = [], versions = [], context = {}) {
  const versionById = new Map((versions || []).map((version) => [safeInteger(version.id, 0, "规则版本编号"), version]));
  const matches = (assignments || [])
    .filter((assignment) => assignmentMatches(assignment, context))
    .map((assignment) => ({
      assignment,
      version: versionById.get(safeInteger(assignment.ruleVersionId, 0, "规则版本编号"))
    }))
    .filter((row) => row.version)
    .filter((row) => normalizeCurrencyCode(row.version.currencyCode) === normalizeCurrencyCode(context.currencyCode || row.version.currencyCode))
    .sort((left, right) => assignmentPriority(right.assignment.scopeType) - assignmentPriority(left.assignment.scopeType)
      || text(right.assignment.effectiveFrom).localeCompare(text(left.assignment.effectiveFrom))
      || safeInteger(right.assignment.id, 0, "规则分配编号") - safeInteger(left.assignment.id, 0, "规则分配编号"));
  if (!matches.length) return null;
  return {
    assignment: { ...matches[0].assignment },
    version: normalizeRuleVersion(matches[0].version)
  };
}

function snapshotRuleVersion(inputRule = {}) {
  const rule = calculationRule(inputRule);
  return JSON.parse(JSON.stringify(rule));
}

function businessPeriod(value, timeZone = "Africa/Lagos") {
  const date = value instanceof Date ? value : new Date(value || Date.now());
  if (Number.isNaN(date.getTime())) throw commissionError("COMMISSION_PERIOD_INVALID", "业务时间无效。");
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit"
  }).formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  return `${year}-${month}`;
}

function businessDate(value, timeZone = "Africa/Lagos") {
  const date = value instanceof Date ? value : new Date(value || Date.now());
  if (Number.isNaN(date.getTime())) throw commissionError("COMMISSION_PERIOD_INVALID", "业务时间无效。");
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  return `${year}-${month}-${day}`;
}

function nextNaturalMonth(period) {
  if (!/^\d{4}-\d{2}$/.test(text(period))) throw commissionError("COMMISSION_PERIOD_INVALID", "佣金周期无效。");
  const [year, month] = text(period).split("-").map(Number);
  const date = new Date(Date.UTC(year, month, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

module.exports = {
  commissionSettlementPaymentChannel,
  assertCommissionFinanceSettlementAccess,
  RATE_SCALE,
  BPS_SCALE,
  COMMISSION_RULE_TYPES,
  COMMISSION_BASE_TYPES,
  COMMISSION_TIER_ALGORITHMS,
  COMMISSION_FULFILLMENT_TYPES,
  COMMISSION_COMPONENT_TYPES,
  COMMISSION_COMPONENT_ORDER,
  COMMISSION_SCOPE_TYPES,
  commissionError,
  normalizeRuleVersion,
  normalizeCommissionLines: normalizedLines,
  validateTiers,
  calculateCommission,
  calculateMonthlyDelta,
  simulateRuleBoundaries,
  allocateFulfillment,
  resolveRuleVersion,
  snapshotRuleVersion,
  businessPeriod,
  businessDate,
  nextNaturalMonth,
  multiplyRate,
  roundCommission,
  rateDecimal
};
