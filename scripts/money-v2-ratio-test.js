const assert = require("node:assert/strict");
const r = require("../src/shared/exact-ratio");
const a = r.decimalRatio("0.0149"), b = r.decimalRatio("0.0001");
assert.deepEqual(r.serializeRatio(a), { encoding: "exact-ratio", numerator: "149", denominator: "10000" });
assert.equal(r.postRatio(r.scaleRatio(a, 100n)), 1);
assert.equal(r.postRatio(r.scaleRatio(r.addRatio(a, b), 100n)), 2, "accumulate raw values before posting");
assert.equal(r.postRatio(r.decimalRatio("-1.5")), -2);
assert.equal(r.postRatio(r.decimalRatio("150"), 100), 200);
assert.equal(r.postRatio(r.decimalRatio("-150"), 100), -200);
assert.equal(r.ratioEqual(r.decimalRatio("1.00"), r.decimalRatio("1")), true);
assert.equal(r.ratioEqual(r.decimalRatio("1e-7", { exponent: true }), r.decimalRatio("0.0000001")), true);
assert.equal(r.ratioEqual(r.decimalRatio(0.0000001, { exponent: true, legacyNumber: true }), r.decimalRatio("0.0000001")), true);
assert.throws(() => r.decimalRatio(0.1), /字符串/);
assert.throws(() => r.decimalRatio("1e-7"), /格式/);
assert.throws(() => r.decimalRatio("1e999", { exponent: true }), /精度/);
for (const value of ["1,5", "NaN", "Infinity", "", null]) assert.throws(() => r.decimalRatio(value));
for (const value of [null, {}, { encoding: "exact-ratio", numerator: "1", denominator: "0" },
  { encoding: "exact-ratio", numerator: "1", denominator: "-2" },
  { encoding: "exact-ratio", numerator: "1.5", denominator: "2" }]) assert.throws(() => r.parseRatio(value));
assert.deepEqual(r.parseRatio(r.serializeRatio(a)), a);
let sum = r.ratio(0n);
for (let i = 0; i < 1000; i++) sum = r.addRatio(sum, r.ratio(1n, 3n));
assert.equal(r.ratioEqual(sum, r.ratio(1000n, 3n)), true);
assert.equal(r.postRatio(sum), 333);
assert.throws(() => r.postRatio(r.decimalRatio("9007199254740992")), /范围/);
console.log("MONEY_V2_RATIO_PASS (raw commission precision, cumulative rounding, legacy REAL evidence, signed posting, bounds)");
