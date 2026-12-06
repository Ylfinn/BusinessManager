const assert = require("node:assert/strict");
const m = require("../src/shared/money");
const c = require("../src/shared/money-contract");
const parse = (value, purpose, options) => m.parseMoneyAmount(value, "NGN", purpose, options);

for (const value of ["0", "1", "49", "50", "149", "150", "2050", "12050"]) {
  const expected = Number(BigInt(value) * 100n);
  assert.equal(parse(value, "cash"), expected);
  assert.equal(m.formatMoneyAmount(expected, "NGN", "cash"), value);
}
// Original counterexample: the old default V2 posting policy changed actual
// cash 12,050 into 12,100. It is still valid for a price preview, never cash.
assert.equal(m.decimalToMinor("12050", "NGN"), 1210000);
assert.equal(parse("12050", "cash"), 1205000);
for (const [value, expected] of [["49", 0], ["50", 10000], ["149", 10000], ["150", 20000], ["-150", -20000]]) {
  assert.equal(parse(value, "business", { rounding: "half-away-from-zero", allowNegative: true }), expected);
}
for (const purpose of ["cash", "allocation"]) {
  assert.throws(() => parse("50.25", purpose, { rounding: "half-away-from-zero" }), { code: "NUMERIC_VALUE_INVALID" });
}
assert.throws(() => parse("50", "allocation"), /整数倍/);
assert.equal(parse("100", "allocation"), m.addMinorAmounts([parse("50", "cash"), parse("50", "cash")]));
assert.equal(parse("149", "storage"), 14900, "history is preserved without new rounding");
assert.equal(parse("-50", "cash", { allowNegative: true }), -5000);
assert.throws(() => parse("-50", "cash"), /负数/);
assert.throws(() => parse(50, "cash"), /字符串/);
assert.throws(() => parse("50", undefined), /用途/);
assert.throws(() => m.formatMoneyAmount(5025, "NGN", "cash"), /精度/);
for (const currency of Object.keys(m.CURRENCY_MINOR_DIGITS)) {
  const digits = m.CURRENCY_MINOR_DIGITS[currency];
  const input = currency === "NGN" ? "12" : digits ? "12.34" : "12";
  const value = m.parseMoneyAmount(input, currency, "cash");
  assert.equal(m.formatMoneyAmount(value, currency, "cash"), input);
  if (!digits) assert.throws(() => m.parseMoneyAmount("12.1", currency, "cash"), /小数/);
}
assert.equal(m.minorIntegerFromSql("9007199254740991"), Number.MAX_SAFE_INTEGER);
const usdContext = m.moneyPolicy("USD", "business"), ngnContext = m.moneyPolicy("NGN", "business");
assert.equal(m.moneyStepFor(usdContext), 1);
assert.equal(m.moneyStepFor(ngnContext), 10000);
assert.equal(m.moneyStepFor(m.moneyPolicy("NGN", "cash")), 100);
assert.equal(m.currencyDescriptor(ngnContext).moneyStep, 10000);
const legacyUsdRule = { currencyCode: "USD", amountFormatVersion: 2, roundingPolicy: "legacy-major", moneyStep: 100 };
assert.equal(m.moneyStepFor(legacyUsdRule), 100);
assert.equal(m.currencyDescriptor(legacyUsdRule).moneyStep, 100);
assert.equal(m.roundMoney(150, 0, legacyUsdRule), 200, "migration must retain the original whole-dollar commission rounding");
assert.throws(() => m.moneyStepFor({ ...legacyUsdRule, moneyStep: 1 }), /版本/);
assert.equal(m.roundMoney(14900, 0, ngnContext), 10000);
assert.equal(m.roundMoney(-15000, 0, ngnContext), -20000);
assert.equal(m.multiplyMoney(1234, 3, { currency: usdContext }), 3702);
assert.equal(m.sumMoney([1234, 2468], usdContext), 3702);
assert.equal(m.sumMoney([5000, 5000], ngnContext), 10000, "adding sources cannot re-round each source");
assert.throws(() => m.roundMoney(12.34, 0, usdContext), /整数范围/);
assert.throws(() => m.multiplyMoney(12.34, 3, { currency: usdContext }), /整数范围/);
assert.throws(() => m.minorIntegerFromSql("9007199254740992"), /范围/);
assert.throws(() => m.minorIntegerFromSql("1e3"), /精确整数/);
assert.throws(() => m.addMinorAmounts([Number.MAX_SAFE_INTEGER, 1]), /范围/);
assert.equal(c.describeMoneyContracts().length, Object.values(require("../src/shared/money-fields.json").sql).flat().length);
assert.equal(c.isRawCalculationField("order_payment_item_allocation", "commission_amount"), true);
assert.equal(c.isRawCalculationField("order_payment", "commission_earned"), false);
assert.throws(() => c.sqlMoneyContract("unknown"), { code: "MONEY_CONTRACT_INVALID" });
assert.throws(() => c.encodeSqlMoneyRow("finance_transaction", { amount: 1205000 }, { currencyCode: "NGN", amountFormatVersion: 1 }), /可信/);
const encoded = c.encodeSqlMoneyRow("finance_transaction", { amount: 1205000, id: 50, account_id: 7 }, {
  currencyCode: "NGN", amountFormatVersion: 2, amountEncoding: "minor-integer"
});
assert.equal(encoded.amount, "12050.00"); assert.equal(encoded.id, 50); assert.equal(encoded.account_id, 7);
assert.equal(encoded.amountEncoding, "decimal");
for (const contradictory of [{ currency: "XOF" }, { currency_code: "XOF" }, { money_currency_code: "XOF" },
  { amount_format_version: 1 }, { amountFormatVersion: 1 }]) {
  assert.throws(() => c.encodeSqlMoneyRow("finance_account", { opening_balance: 1234, ...contradictory }, {
    currencyCode: "USD", amountFormatVersion: 2, amountEncoding: "minor-integer"
  }), { code: "MONEY_CONTRACT_INVALID" });
}
console.log("MONEY_V2_POLICY_PASS (cash vs pricing, explicit purpose, integer NGN, all currencies, aggregates, typed fields)");
