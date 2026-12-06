const assert = require("node:assert/strict");
const money = require("../src/shared/money");
const { decimalToMinor: parse, minorToDecimal: format } = money;

for (const [input, expected] of [["49", 0], ["50", 10000], ["149", 10000], ["150", 20000], ["-49", 0], ["-50", -10000], ["-149", -10000], ["-150", -20000]]) assert.equal(parse(input, "NGN"), expected);
assert.equal(parse("12.34", "USD"), 1234);
assert.equal(format(1234, "USD"), "12.34");
assert.equal(parse("12.34", "CNY"), 1234);
assert.equal(parse("149", "NGN", { posting: false }), 14900, "migration must preserve historical amounts, not apply new posting rules");
assert.equal(format(14900, "NGN"), "149.00");
for (const code of ["XOF", "KRW", "VND"]) {
  assert.equal(parse("1234", code), 1234);
  assert.equal(format(1234, code), "1234");
  assert.throws(() => parse("12.3", code), /最多允许 0 位小数/);
}
for (const code of Object.keys(money.CURRENCY_MINOR_DIGITS)) {
  const context = money.moneyContext(code);
  const original = context.minorDigits ? "90071992547409.91" : "9007199254740991";
  assert.equal(parse(original, code, { posting: false }), Number.MAX_SAFE_INTEGER, code);
  assert.equal(format(Number.MAX_SAFE_INTEGER, code), original, code);
}
for (const value of ["1e3", "NaN", "Infinity", "12,34", "12.345", "90071992547409.92"]) assert.throws(() => parse(value, "USD"), { code: "NUMERIC_VALUE_INVALID" });
assert.throws(() => parse(12.34, "USD"), /十进制字符串/);
assert.throws(() => parse("1", ""), /币种/);
assert.throws(() => parse("1", "ZZZ"), /币种/);
assert.equal(money.multiplyMinorAmount(1234, 3), 3702);
assert.equal(money.addMinorAmounts([1234, 2468, -1]), 3701);
assert.throws(() => money.multiplyMinorAmount(Number.MAX_SAFE_INTEGER, 2), /无损/);
assert.throws(() => money.addMinorAmounts([Number.MAX_SAFE_INTEGER, 1]), /无损/);
assert.equal(money.roundMinorRatio(100n, 3n), 33);
assert.equal(money.roundMinorRatio(101n, 2n), 51);
assert.equal(money.roundMinorRatio(-101n, 2n), -51);
assert.deepEqual(money.allocateMinorAmount(100, [1, 1, 1]), [34, 33, 33]);
assert.deepEqual(money.allocateMinorAmount(-100, [1, 1, 1]), [-34, -33, -33]);
for (let total = -150; total <= 150; total++) assert.equal(money.addMinorAmounts(money.allocateMinorAmount(total, [1, 2, 7])), total);
money.setActiveCurrency("NGN"); assert.equal(parse("12.34", "USD"), 1234);
money.setActiveCurrency("USD"); assert.equal(parse("150", "NGN"), 20000);
console.log("MONEY_V2_CODEC_PASS (explicit currency, exact decimal parsing, overflow, symmetric rounding and conservative allocation)");
