(function (factory) {
  // Exact codecs also run in Workers. Load Node's request scope only when a
  // legacy scoped operation actually needs it, not when importing pure codecs.
  if (typeof module !== "undefined" && module.exports) module.exports = factory(() => require("./money-scope").currentMoneyScope());
  else globalThis.BusinessMoney = factory(() => null);
})(function (currentMoneyScope) {
const MAX_SAFE_MONEY = Number.MAX_SAFE_INTEGER;
const DEFAULT_CURRENCY_CODE = "NGN";
const DEFAULT_CURRENCY_SYMBOL = "₦";
const MONEY_FORMAT_VERSION = 2;
// MONEY-V2-INTEGRATION (2026-10-04): 已获准恢复实施；现有账本仍为格式1。
// V2 运行时与迁移须在所有业务边界验收后一起启用，不能仅放开格式检查。
// 商品/佣金百元规则与真实资金整奈拉精度分别由 moneyPolicy 表达。
// 详细验收边界：docs/remediation/MONEY_RUNTIME_GATES.md。
const CURRENCY_MINOR_DIGITS = Object.freeze({
  NGN: 2, USD: 2, CNY: 2, EUR: 2, GBP: 2, XOF: 0, GHS: 2, ZAR: 2,
  KES: 2, AED: 2, SAR: 2, INR: 2, KRW: 0, TRY: 2, THB: 2, PHP: 2,
  IDR: 2, MYR: 2, VND: 0, BRL: 2, AUD: 2, CAD: 2
});

// V2 codecs require a document/account currency explicitly. They do not read
// activeCurrencyCode. Legacy major-unit helpers below remain version-1 only
// until all persistence and API adapters are upgraded together.
function moneyContext(currencyCode) {
  const code = String(currencyCode || "").trim().toUpperCase();
  if (!Object.hasOwn(CURRENCY_MINOR_DIGITS, code)) throw numericError("币种", "缺失或不受支持，不能猜测历史金额单位。");
  const digits = CURRENCY_MINOR_DIGITS[code];
  return Object.freeze({ currencyCode: code, minorDigits: digits, amountFormatVersion: MONEY_FORMAT_VERSION,
    factor: 10 ** digits, storageStep: 1, cashStep: code === "NGN" ? 10 ** digits : 1,
    businessStep: code === "NGN" ? 100 * 10 ** digits : 1,
    postingStep: code === "NGN" ? 100 * 10 ** digits : 1 });
}

// Purpose is selected by the owning action, never copied from request data.
// 'storage' is for posted history/migration, not a user-input bypass.
function moneyPolicy(currencyCode, purpose) {
  const context = moneyContext(currencyCode);
  const steps = { storage: context.storageStep, cash: context.cashStep, business: context.businessStep,
    allocation: context.businessStep, commission: context.businessStep };
  if (!Object.hasOwn(steps, purpose)) throw numericError("金额用途", "缺失或无效。");
  return Object.freeze({ ...context, purpose, step: steps[purpose], amountEncoding: "decimal" });
}

function parseMoneyAmount(value, currencyCode, purpose, options = {}) {
  const policy = moneyPolicy(currencyCode, purpose);
  const amount = decimalToMinor(value, policy.currencyCode, { posting: false });
  if (!options.allowNegative && amount < 0) throw numericError("金额", "不能为负数。");
  if (amount % policy.step !== 0) {
    // Rounding is explicit and limited to business calculation/price preview.
    // Actual cash is never rounded, even if a caller supplies this option.
    if (["business", "commission"].includes(purpose) && options.rounding === "half-away-from-zero") {
      return roundMinorRatio(BigInt(amount), 1n, policy.step);
    }
    const unit = minorToDecimal(policy.step, policy.currencyCode);
    throw numericError("金额", policy.currencyCode === "NGN" && purpose === "cash"
      ? "必须是整奈拉，实际收退款不能自动取整。" : `必须是 ${policy.currencyCode} ${unit} 的整数倍。`);
  }
  return amount;
}

function formatMoneyAmount(value, currencyCode, purpose = "storage") {
  const policy = moneyPolicy(currencyCode, purpose);
  const amount = checkedMinor(value);
  if (amount % policy.step !== 0) throw numericError("金额", "不符合已声明的用途精度。");
  const formatted = minorToDecimal(amount, policy.currencyCode);
  return policy.currencyCode === "NGN" && purpose !== "storage" ? formatted.replace(/\.00$/, "") : formatted;
}

// A safe row does not imply a safe SUM. Read SQL aggregates as integer text.
function minorIntegerFromSql(value, label = "金额汇总") {
  if (typeof value === "number") return checkedMinor(value, label);
  if (typeof value !== "string" || !/^-?\d{1,128}$/.test(value)) throw numericError(label, "必须是精确整数。");
  return checkedMinor(BigInt(value), label);
}

function checkedMinor(value, label = "金额") {
  const integer = typeof value === "bigint" ? value : (Number.isSafeInteger(value) ? BigInt(value) : null);
  if (integer === null || integer > BigInt(MAX_SAFE_MONEY) || integer < -BigInt(MAX_SAFE_MONEY)) throw numericError(label, "超出可无损表示的最小单位整数范围。");
  return Number(integer);
}

function roundMinorRatio(numerator, denominator, step = 1) {
  if (typeof numerator !== "bigint" || typeof denominator !== "bigint" || denominator <= 0n || !Number.isSafeInteger(step) || step < 1) throw numericError("金额计算", "分子、分母或步长无效。");
  const sign = numerator < 0n ? -1n : 1n, absolute = numerator < 0n ? -numerator : numerator;
  const divisor = denominator * BigInt(step);
  return checkedMinor(sign * ((absolute * 2n + divisor) / (divisor * 2n)) * BigInt(step));
}

function decimalToMinor(value, currencyCode, options = {}) {
  const context = moneyContext(currencyCode);
  // Number inputs are accepted only for exact integers from version-1 adapters.
  if (typeof value !== "string" && !(options.allowLegacyInteger && Number.isSafeInteger(value))) throw numericError("金额", "必须使用十进制字符串传输。");
  const source = String(value).trim();
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(source);
  if (!match || source.length > 128) throw numericError("金额", "必须是规范十进制数字。");
  const fraction = match[3] || "";
  if (options.manual !== false && fraction.length > context.minorDigits) throw numericError("金额", `最多允许 ${context.minorDigits} 位小数，请修改输入后重试。`);
  const coefficient = BigInt(match[2] + fraction) * (match[1] === "-" ? -1n : 1n);
  return roundMinorRatio(coefficient * BigInt(context.factor), 10n ** BigInt(fraction.length), options.posting === false ? 1 : context.postingStep);
}

function minorToDecimal(value, currencyCode) {
  const context = moneyContext(currencyCode);
  const integer = BigInt(checkedMinor(value));
  const absolute = integer < 0n ? -integer : integer;
  const digits = absolute.toString().padStart(context.minorDigits + 1, "0");
  return (integer < 0n ? "-" : "") + (context.minorDigits ? `${digits.slice(0, -context.minorDigits)}.${digits.slice(-context.minorDigits)}` : digits);
}

function addMinorAmounts(values) {
  return checkedMinor(values.reduce((total, value) => total + BigInt(checkedMinor(value)), 0n));
}

function multiplyMinorAmount(unitPrice, quantity) {
  return checkedMinor(BigInt(checkedMinor(unitPrice)) * BigInt(strictSafeInteger(quantity, { label: "数量" })));
}

function scaleMinorAmount(amount, decimalFactor, step = 1) {
  const value=String(decimalFactor);
  const match=/^([+-]?)(\d+)(?:\.(\d+))?$/.exec(value);
  if(!match || value.length>128) throw numericError('比例','必须是规范十进制数字。');
  const fraction=match[3] || '';
  const numerator=BigInt(match[2]+fraction)*(match[1]==='-'?-1n:1n);
  return roundMinorRatio(BigInt(checkedMinor(amount))*numerator,10n**BigInt(fraction.length),step);
}

function convertMoneyAmount(amount, exchangeRate, sourceCurrency, targetCurrency, { amountFormatVersion = 2 } = {}) {
  const source = moneyContext(sourceCurrency), target = moneyContext(targetCurrency);
  const value = String(exchangeRate ?? '').trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value);
  if (!match || value.length > 128) throw numericError('汇率', '必须是正的十进制数字。');
  const fraction = match[2] || '', numerator = BigInt(match[1] + fraction);
  if (numerator <= 0n) throw numericError('汇率', '必须大于零。');
  if (![1, 2].includes(amountFormatVersion)) throw numericError('金额格式', '不受支持。');
  const fromFactor = amountFormatVersion === 2 ? source.factor : 1;
  const toFactor = amountFormatVersion === 2 ? target.factor : 1;
  const step = amountFormatVersion === 2 ? target.cashStep : 1;
  return roundMinorRatio(BigInt(checkedMinor(amount)) * numerator * BigInt(toFactor),
    10n ** BigInt(fraction.length) * BigInt(fromFactor), step);
}

function allocateMinorAmount(total, weights) {
  const amount = BigInt(checkedMinor(total));
  const sign = amount < 0n ? -1n : 1n, absolute = amount < 0n ? -amount : amount;
  const integers = weights.map((weight) => BigInt(strictSafeInteger(weight, { min: 0, label: "分摊权重" })));
  const denominator = integers.reduce((sum, value) => sum + value, 0n);
  if (!denominator) {
    if (absolute) throw numericError("金额分摊", "缺少有效权重。");
    return weights.map(() => 0);
  }
  const shares = integers.map((weight, index) => ({ index, value: absolute * weight / denominator, remainder: absolute * weight % denominator }));
  let left = absolute - shares.reduce((sum, row) => sum + row.value, 0n);
  shares.sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1);
  for (const share of shares) if (left > 0n) { share.value++; left--; }
  return shares.sort((a, b) => a.index - b.index).map((share) => checkedMinor(sign * share.value));
}

// Amounts are stored as safe integers.  The step is a business rule of the
// selected currency, rather than a property of every caller or input widget.
const CURRENCY_DEFINITIONS = Object.freeze({
  NGN: { code: "NGN", symbol: "₦", name: "奈拉", moneyStep: 100 },
  USD: { code: "USD", symbol: "$", name: "美元", moneyStep: 1 },
  CNY: { code: "CNY", symbol: "¥", name: "人民币", moneyStep: 1 },
  EUR: { code: "EUR", symbol: "€", name: "欧元", moneyStep: 1 },
  GBP: { code: "GBP", symbol: "£", name: "英镑", moneyStep: 1 },
  XOF: { code: "XOF", symbol: "CFA", name: "西非法郎", moneyStep: 1 },
  GHS: { code: "GHS", symbol: "₵", name: "加纳塞地", moneyStep: 1 },
  ZAR: { code: "ZAR", symbol: "R", name: "南非兰特", moneyStep: 1 },
  KES: { code: "KES", symbol: "KSh", name: "肯尼亚先令", moneyStep: 1 },
  AED: { code: "AED", symbol: "د.إ", name: "阿联酋迪拉姆", moneyStep: 1 },
  SAR: { code: "SAR", symbol: "﷼", name: "沙特里亚尔", moneyStep: 1 },
  INR: { code: "INR", symbol: "₹", name: "印度卢比", moneyStep: 1 },
  KRW: { code: "KRW", symbol: "₩", name: "韩元", moneyStep: 1 },
  TRY: { code: "TRY", symbol: "₺", name: "土耳其里拉", moneyStep: 1 },
  THB: { code: "THB", symbol: "฿", name: "泰铢", moneyStep: 1 },
  PHP: { code: "PHP", symbol: "₱", name: "菲律宾比索", moneyStep: 1 },
  IDR: { code: "IDR", symbol: "Rp", name: "印尼盾", moneyStep: 1 },
  MYR: { code: "MYR", symbol: "RM", name: "马来西亚林吉特", moneyStep: 1 },
  VND: { code: "VND", symbol: "₫", name: "越南盾", moneyStep: 1 },
  BRL: { code: "BRL", symbol: "R$", name: "巴西雷亚尔", moneyStep: 1 },
  AUD: { code: "AUD", symbol: "A$", name: "澳元", moneyStep: 1 },
  CAD: { code: "CAD", symbol: "C$", name: "加元", moneyStep: 1 }
});
const SYMBOL_TO_CODE = Object.freeze(Object.values(CURRENCY_DEFINITIONS).reduce((map, item) => {
  map[item.symbol] = item.code;
  return map;
}, { "₦": "NGN", "Naira": "NGN", "NGN": "NGN" }));
let activeCurrencyCode = DEFAULT_CURRENCY_CODE;

function text(value) {
  return value === undefined || value === null ? "" : String(value);
}

function normalizeCurrencyCode(value, fallback = DEFAULT_CURRENCY_CODE) {
  const raw = text(value).trim();
  if (!raw) return normalizeCurrencyCode(fallback, DEFAULT_CURRENCY_CODE);
  const upper = raw.toUpperCase();
  if (CURRENCY_DEFINITIONS[upper]) return upper;
  const symbolCode = SYMBOL_TO_CODE[raw] || SYMBOL_TO_CODE[upper];
  return symbolCode && CURRENCY_DEFINITIONS[symbolCode]
    ? symbolCode
    : (CURRENCY_DEFINITIONS[DEFAULT_CURRENCY_CODE] ? DEFAULT_CURRENCY_CODE : fallback);
}

function currencyDescriptor(value = {}) {
  const raw = value && typeof value === "object"
    ? (value.code || value.currencyCode || value.currency_code || value.symbol || value.currencySymbol)
    : value;
  const code = normalizeCurrencyCode(raw);
  if (value && typeof value === "object" && value.amountFormatVersion === 2) {
    const policy = moneyPolicy(value.currencyCode || value.code, value.purpose || "business");
    return { ...CURRENCY_DEFINITIONS[policy.currencyCode], moneyStep: moneyStepFor(value),
      amountFormatVersion: 2, minorDigits: policy.minorDigits, purpose: policy.purpose };
  }
  return { ...CURRENCY_DEFINITIONS[code] };
}

function currencyFromConfig(configsOrState = {}) {
  const configs = Array.isArray(configsOrState)
    ? configsOrState
    : (configsOrState?.configs || []);
  const codeRow = configs.find((item) => text(item?.code).trim() === "currency_code");
  const symbolRow = configs.find((item) => text(item?.code).trim() === "currency_symbol");
  return currencyDescriptor(codeRow?.value || symbolRow?.value || DEFAULT_CURRENCY_CODE);
}

function setActiveCurrency(value) {
  if (currentMoneyScope()?.amountFormatVersion === 2) return currencyDescriptor(value);
  activeCurrencyCode = currencyDescriptor(value).code;
  return currencyDescriptor(activeCurrencyCode);
}

function activeCurrency() {
  if (currentMoneyScope()?.amountFormatVersion === 2) return currencyDescriptor(currentMoneyScope().currencyCode);
  return currencyDescriptor(activeCurrencyCode);
}

// Kept for compatibility with callers that imported MONEY_STEP.  New code
// should use descriptor.moneyStep or moneyStepFor().
const MONEY_STEP = CURRENCY_DEFINITIONS[DEFAULT_CURRENCY_CODE].moneyStep;

function moneyStepFor(value) {
  value = scopedMoneyCurrency(value);
  if (value && typeof value === "object" && value.amountFormatVersion === 2) {
    const policy = moneyPolicy(value.currencyCode || value.code, value.purpose || "business");
    if (value.roundingPolicy && !["legacy-major", "currency-minor"].includes(value.roundingPolicy)) {
      throw numericError("金额", "舍入规则版本无效。");
    }
    const step = value.roundingPolicy === "legacy-major"
      ? CURRENCY_DEFINITIONS[policy.currencyCode].moneyStep * policy.factor : policy.step;
    if (value.moneyStep !== undefined && value.moneyStep !== step) throw numericError("金额", "步长与规则版本不一致。");
    return step;
  }
  const raw = value && typeof value === "object"
    ? (value.code || value.currencyCode || value.currency_code || value.symbol || value.currencySymbol)
    : value;
  const normalized = text(raw).trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(normalized) && !CURRENCY_DEFINITIONS[normalized]) return 1;
  return currencyDescriptor(raw || activeCurrency()).moneyStep;
}

function scopedMoneyCurrency(value) {
  const scope = currentMoneyScope();
  if (scope?.amountFormatVersion !== 2 || value?.amountFormatVersion !== undefined) return value;
  if (value === undefined || value === null || value === "") {
    throw Object.assign(new Error("金额 V2 计算缺少原单或账户币种上下文。"), { code: "MONEY_CONTEXT_REQUIRED" });
  }
  const code = typeof value === "object" && value !== null
    ? value.currencyCode || value.code || value.currency_code : value;
  return moneyPolicy(code, scope.purpose);
}

// Historical rules use this pure major-unit step when being rescaled. It must
// not inherit an active V2 action and multiply an already scaled step again.
function legacyMoneyStepFor(currencyCode) {
  return CURRENCY_DEFINITIONS[moneyContext(currencyCode).currencyCode].moneyStep;
}

function isMissing(value) {
  return value === undefined || value === null || value === "";
}

function finiteNumber(value, fallback = 0) {
  if (isMissing(value)) return fallback;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function numericError(label, reason) {
  const error = new Error(`${label || "数值"}${reason}`);
  error.code = "NUMERIC_VALUE_INVALID";
  error.status = 400;
  return error;
}

function strictFiniteNumber(value, options = {}) {
  const label = String(options.label || "数值");
  const source = isMissing(value)
    ? (Object.prototype.hasOwnProperty.call(options, "fallback") ? options.fallback : undefined)
    : value;
  if (source === undefined) throw numericError(label, "不能为空。");
  const numeric = Number(source);
  if (!Number.isFinite(numeric)) throw numericError(label, "必须是有限数字。");
  if (options.safe !== false && Math.abs(numeric) > MAX_SAFE_MONEY) {
    throw numericError(label, "超过安全数值范围。");
  }
  return numeric;
}

function strictSafeInteger(value, options = {}) {
  const label = String(options.label || "整数");
  const numeric = strictFiniteNumber(value, { ...options, label });
  if (!Number.isSafeInteger(numeric)) throw numericError(label, "必须是安全整数。");
  if (options.min !== undefined && numeric < options.min) throw numericError(label, `不能小于 ${options.min}。`);
  if (options.max !== undefined && numeric > options.max) throw numericError(label, `不能大于 ${options.max}。`);
  return numeric;
}

function roundMoney(value, fallback = 0, currency = null) {
  if (fallback && typeof fallback === "object") {
    currency = fallback;
    fallback = 0;
  }
  currency = scopedMoneyCurrency(currency);
  if (currency?.amountFormatVersion === 2) {
    const integer = checkedMinor(isMissing(value) ? fallback : value);
    return roundMinorRatio(BigInt(integer), 1n, moneyStepFor(currency));
  }
  const numeric = strictFiniteNumber(value, { fallback, label: "金额" });
  if (!numeric) return 0;
  const step = moneyStepFor(currency || activeCurrency());
  const rounded = Math.sign(numeric) * Math.round(Math.abs(numeric) / step) * step;
  if (!Number.isSafeInteger(rounded)) throw numericError("金额", "取整后超过安全整数范围。");
  return rounded;
}

function isMoneyStep(value, currency = null) {
  if (isMissing(value)) return false;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric % moneyStepFor(currency || activeCurrency()) === 0;
}

function addSafeIntegers(left, right, label = "整数累计") {
  const leftValue = strictSafeInteger(left, { label: `${label}左值` });
  const rightValue = strictSafeInteger(right, { label: `${label}右值` });
  const total = leftValue + rightValue;
  if (!Number.isSafeInteger(total)) throw numericError(label, "超过安全整数范围。");
  return total;
}

function multiplyMoney(unitPrice, quantity, options = {}) {
  options = { ...options, currency: scopedMoneyCurrency(options.currency) };
  const label = String(options.label || "行金额");
  if (options.currency?.amountFormatVersion === 2) {
    // The price has already been confirmed. Do not round a line a second time.
    return multiplyMinorAmount(checkedMinor(unitPrice, `${label}单价`), strictSafeInteger(quantity, { label: `${label}数量` }));
  }
  const price = strictFiniteNumber(unitPrice, { label: `${label}单价` });
  const units = strictSafeInteger(quantity, { label: `${label}数量` });
  const product = price * units;
  if (!Number.isFinite(product) || Math.abs(product) > MAX_SAFE_MONEY) {
    throw numericError(label, "乘法结果超过安全金额范围。");
  }
  return roundMoney(product, 0, options.currency);
}

function sumMoney(values = [], currency = null) {
  currency = scopedMoneyCurrency(currency);
  if (currency?.amountFormatVersion === 2) return addMinorAmounts(values);
  let total = 0;
  for (const value of values) total = addSafeIntegers(total, roundMoney(value, 0, currency), "金额累计");
  return total;
}

function normalizeMoneyState(state = {}, options = {}) {
  const data = state;
  const currency = options.currency || currencyFromConfig(data);
  const preserveExistingIntegers = options.preserveExistingIntegers === true;
  setActiveCurrency(currency);
  const normalizeStoredValue = (value) => {
    const numeric = strictFiniteNumber(value, { label: "金额" });
    return preserveExistingIntegers && Number.isSafeInteger(numeric)
      ? numeric
      : roundMoney(numeric, 0, currency);
  };
  const roundFields = (rows, fields) => {
    for (const row of rows || []) {
      if (!row || typeof row !== "object") continue;
      for (const field of fields) {
        if (!isMissing(row[field])) row[field] = normalizeStoredValue(row[field]);
      }
    }
  };

  roundFields(data.customers, ["returnBalance", "commissionBalance", "commissionRecoveryBalance"]);
  roundFields(data.salesReps, ["baseSalary", "commissionRecoveryBalance"]);
  for (const salesRep of data.salesReps || []) {
    roundFields(salesRep.salaryHistory, ["baseSalary"]);
  }
  roundFields(data.goods, ["price", "originalPrice", "basePrice", "listPrice"]);
  roundFields(data.goodsPriceHistory, ["beforePrice", "afterPrice"]);
  roundFields(data.orders, ["orderAmount", "payableAmount", "paidAmount", "arrearsAmount"]);
  roundFields(data.returns, ["deductionAmount", "currentUnitPrice", "manualUnitPrice", "priceDifference"]);
  roundFields(data.financialAdjustments, [
    "orderAmount", "payableAmount", "cashAmount", "returnDeduction", "commissionDeduction",
    "customerCommission", "salesCommission"
  ]);

  for (const order of data.orders || []) {
    roundFields(order.items, ["unitPrice", "amount", "originalPrice", "discountedPrice"]);
    for (const item of order.items || []) {
      if (isMissing(item.amount)) item.amount = multiplyMoney(item.unitPrice, item.quantity, { label: "订单行金额", currency });
    }
    roundFields(order.paymentRecords, [
      "amount", "cashAmount", "actualAmount", "actualPaidAmount", "returnDeduction",
      "returnDeductionAmount", "refundDeduction", "refundDeductionAmount",
      "commissionDeduction", "commissionDeductionAmount", "remaining"
    ]);
    if (Array.isArray(order.items) && order.items.length) {
      if (!preserveExistingIntegers || isMissing(order.orderAmount)) {
        order.orderAmount = sumMoney(order.items.map((item) => item.amount), currency);
      }
      if (!preserveExistingIntegers || isMissing(order.payableAmount)) order.payableAmount = order.orderAmount;
      order.paidAmount = normalizeStoredValue(order.paidAmount || 0);
      if (order.voidedAt || order.status === "已作废") order.arrearsAmount = 0;
      else if (!preserveExistingIntegers || isMissing(order.arrearsAmount)) {
        order.arrearsAmount = Math.max(0, roundMoney(order.payableAmount - order.paidAmount, 0, currency));
      }
    }
  }
  for (const customer of data.customers || []) {
    roundFields(customer.commissionSettlements, ["paidAmount", "receivedAmount", "amount", "grossAmount", "recoveryApplied", "commissionAmount"]);
  }
  for (const row of data.returns || []) {
    roundFields(row.items, ["unitPrice", "amount", "currentUnitPrice", "manualUnitPrice"]);
    for (const item of row.items || []) {
      if (isMissing(item.amount)) item.amount = multiplyMoney(item.unitPrice, item.quantity, { label: "退货行金额", currency });
    }
    if (Array.isArray(row.items) && row.items.length && (!preserveExistingIntegers || isMissing(row.deductionAmount))) {
      row.deductionAmount = sumMoney(row.items.map((item) => item.amount), currency);
    }
  }
  for (const row of data.sampleRecords || []) roundFields(row.items, ["unitPrice", "amount"]);
  for (const row of data.inventoryMoves || []) roundFields(row.items, ["unitPrice", "amount"]);
  return data;
}

return {
  MONEY_FORMAT_VERSION,
  CURRENCY_MINOR_DIGITS,
  moneyContext,
  moneyPolicy,
  parseMoneyAmount,
  formatMoneyAmount,
  minorIntegerFromSql,
  decimalToMinor,
  minorToDecimal,
  roundMinorRatio,
  checkedMinor,
  addMinorAmounts,
  multiplyMinorAmount,
  scaleMinorAmount,
  convertMoneyAmount,
  allocateMinorAmount,
  MONEY_STEP,
  MAX_SAFE_MONEY,
  DEFAULT_CURRENCY_CODE,
  DEFAULT_CURRENCY_SYMBOL,
  CURRENCY_DEFINITIONS,
  normalizeCurrencyCode,
  currencyDescriptor,
  currencyFromConfig,
  setActiveCurrency,
  activeCurrency,
  moneyStepFor,
  legacyMoneyStepFor,
  scopedMoneyCurrency,
  finiteNumber,
  strictFiniteNumber,
  strictSafeInteger,
  addSafeIntegers,
  multiplyMoney,
  isMoneyStep,
  roundMoney,
  sumMoney,
  normalizeMoneyState
};
});
