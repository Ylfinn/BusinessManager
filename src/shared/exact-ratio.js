// Exact unposted calculations. These ratios are not spendable balances and do
// not cross a posting boundary until the caller supplies an explicit step.
const { checkedMinor, roundMinorRatio } = require("./money");

function invalid(message) {
  return Object.assign(new Error(message), { code: "EXACT_RATIO_INVALID", status: 400 });
}
function gcd(a, b) {
  a = a < 0n ? -a : a;
  while (b) [a, b] = [b, a % b];
  return a || 1n;
}
function ratio(numerator, denominator = 1n) {
  if (typeof numerator !== "bigint" || typeof denominator !== "bigint" || denominator <= 0n) {
    throw invalid("原始计算值的分子或分母无效。");
  }
  const divisor = gcd(numerator, denominator);
  return Object.freeze({ numerator: numerator / divisor, denominator: denominator / divisor });
}
function exactInteger(value, options = {}) {
  if (typeof value === "number") {
    if (!options.legacyNumber || !Number.isSafeInteger(value)) throw invalid("原始计算整数的数值类型或精度无效。");
    value = String(value);
  }
  if (typeof value !== "string" || !/^-?\d{1,128}$/.test(value)) throw invalid("原始计算整数必须是规范整数字符串。");
  const result = BigInt(value);
  if (options.positive && result <= 0n) throw invalid("原始计算分母必须为正整数。");
  return result;
}
function decimalRatio(value, options = {}) {
  if (typeof value === "number") {
    if (!options.legacyNumber || !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) {
      throw invalid("原始计算值必须使用精确十进制字符串。");
    }
    // A legacy REAL cannot reveal more precision than was saved. Preserve its
    // canonical saved value; never pretend to recover an intended decimal.
    value = String(value);
  }
  if (typeof value !== "string" || value.length > 256) throw invalid("原始计算值不是有效十进制数字。");
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d{1,3}))?$/.exec(value);
  if (!match || (match[4] !== undefined && !options.exponent)) throw invalid("原始计算值格式无效。");
  const exponent = Number(match[4] || 0) - (match[3] || "").length;
  if (Math.abs(exponent) > 400) throw invalid("原始计算值精度超出支持范围。");
  let numerator = BigInt(match[2] + (match[3] || "")) * (match[1] === "-" ? -1n : 1n);
  if (exponent >= 0) return ratio(numerator * 10n ** BigInt(exponent));
  return ratio(numerator, 10n ** BigInt(-exponent));
}
function addRatio(left, right) {
  const divisor = gcd(left.denominator, right.denominator);
  return ratio(left.numerator * (right.denominator / divisor) + right.numerator * (left.denominator / divisor),
    left.denominator * (right.denominator / divisor));
}
function scaleRatio(value, multiplier, divisor = 1n) {
  if (typeof multiplier !== "bigint" || typeof divisor !== "bigint" || divisor <= 0n) throw invalid("原始计算值的倍率无效。");
  return ratio(value.numerator * multiplier, value.denominator * divisor);
}
function ratioEqual(left, right) { return left.numerator * right.denominator === right.numerator * left.denominator; }
function serializeRatio(value) {
  const normalized = ratio(value.numerator, value.denominator);
  return Object.freeze({ encoding: "exact-ratio", numerator: normalized.numerator.toString(), denominator: normalized.denominator.toString() });
}
function parseRatio(value) {
  if (!value || value.encoding !== "exact-ratio" || typeof value.numerator !== "string" || typeof value.denominator !== "string"
      || !/^-?\d{1,1024}$/.test(value.numerator) || !/^\d{1,1024}$/.test(value.denominator)) {
    throw invalid("原始计算值的持久化格式无效。");
  }
  return ratio(BigInt(value.numerator), BigInt(value.denominator));
}
function postRatio(value, step = 1) {
  return checkedMinor(roundMinorRatio(value.numerator, value.denominator, step));
}

module.exports = { ratio, exactInteger, decimalRatio, addRatio, scaleRatio, ratioEqual, serializeRatio, parseRatio, postRatio };
