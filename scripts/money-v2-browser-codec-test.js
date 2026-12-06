const assert = require("node:assert/strict"), fs = require("node:fs"), vm = require("node:vm");
const context = vm.createContext({});
vm.runInContext(fs.readFileSync(require.resolve("../src/shared/money"), "utf8"), context);
const browser = context.BusinessMoney, backend = require("../src/shared/money");
assert(browser && !context.require);
for (const currency of Object.keys(backend.CURRENCY_MINOR_DIGITS)) {
  const values = backend.CURRENCY_MINOR_DIGITS[currency] ? ["0", "1", "12.34", "90071992547409.91"] : ["0", "1", "9007199254740991"];
  for (const value of values) {
    const left = backend.decimalToMinor(value, currency, { posting: false }), right = browser.decimalToMinor(value, currency, { posting: false });
    assert.equal(right, left);
    assert.equal(browser.minorToDecimal(right, currency), backend.minorToDecimal(left, currency));
  }
}
assert.equal(browser.parseMoneyAmount("12050", "NGN", "cash"), 1205000);
assert.throws(() => browser.parseMoneyAmount("12050.25", "NGN", "cash"), /整奈拉/);
assert.throws(() => browser.decimalToMinor("12.345", "USD"), /小数/);
assert.equal(browser.parseMoneyAmount("150", "NGN", "business", { rounding: "half-away-from-zero" }), 20000);
console.log("MONEY_V2_BROWSER_CODEC_PASS (same codec in Node and isolated browser realm; exact boundary input)");
