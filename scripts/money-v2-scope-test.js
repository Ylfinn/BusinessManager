const assert = require("node:assert/strict");
const { withMoneyScope, currentMoneyScope } = require("../src/shared/money-scope");
const money = require("../src/shared/money");
const turn = () => new Promise(resolve => setTimeout(resolve, 1));
(async () => {
  money.setActiveCurrency("NGN");
  assert.equal(money.moneyStepFor("NGN"), 100);
  await Promise.all(["USD", "NGN", "XOF"].map(currencyCode => withMoneyScope({ amountFormatVersion: 2, currencyCode }, async () => {
    for (let i = 0; i < 10; i++) {
      await turn(); money.setActiveCurrency(currencyCode === "NGN" ? "USD" : "NGN");
      assert.equal(currentMoneyScope().currencyCode, currencyCode);
      assert.throws(() => money.moneyStepFor(), { code: "MONEY_CONTEXT_REQUIRED" });
      assert.equal(money.moneyStepFor(currencyCode), currencyCode === "NGN" ? 10000 : 1);
      assert.equal(money.moneyStepFor("NGN"), 10000);
      assert.equal(money.legacyMoneyStepFor("NGN"), 100);
      assert.equal(money.legacyMoneyStepFor("USD"), 1);
      assert.equal(money.multiplyMoney(1234, 3, { currency: currencyCode }), 3702);
      assert.equal(money.sumMoney([5000, 5000], currencyCode), 10000);
      assert.deepEqual(require("../src/shared/commission-allocation").splitMoneyAmount(10000, [1, 1], "NGN"), [5000, 5000]);
    }
    await withMoneyScope({ amountFormatVersion: 2, currencyCode: "NGN", purpose: "cash" }, async () => {
      await turn(); assert.equal(money.moneyStepFor("NGN"), 100); assert.equal(money.roundMoney(1205000, 0, "NGN"), 1205000);
    });
    assert.equal(currentMoneyScope().currencyCode, currencyCode);
  })));
  assert.equal(currentMoneyScope(), null); assert.equal(money.activeCurrency().code, "NGN");
  assert.equal(money.roundMoney(150), 200);
  assert.throws(() => withMoneyScope({ amountFormatVersion: 2, currencyCode: "USD" }, () => money.roundMoney(1.25, 0, "USD")), /整数范围/);
  await assert.rejects(withMoneyScope({ amountFormatVersion: 2, currencyCode: "USD" }, async () => { await turn(); throw new Error("test"); }), /test/);
  assert.equal(currentMoneyScope(), null);
  console.log("MONEY_V2_SCOPE_PASS (concurrent currencies, nested cash domain, no global currency mutation, legacy steps)");
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
