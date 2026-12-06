const { AsyncLocalStorage } = require("node:async_hooks");

// Only backend code constructs these scopes from an opened ledger, a stored
// document or an account. They are not deserialized from request metadata.
const storage = new AsyncLocalStorage();
function currentMoneyScope() { return storage.getStore() || null; }
function withMoneyScope(context, callback) {
  if (!context || ![1, 2].includes(context.amountFormatVersion) || typeof callback !== "function") {
    throw Object.assign(new Error("缺少可信金额格式上下文。"), { code: "MONEY_CONTEXT_INVALID" });
  }
  const currencyCode = String(context.currencyCode || "").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currencyCode)) throw Object.assign(new Error("金额上下文缺少币种。"), { code: "MONEY_CONTEXT_INVALID" });
  return storage.run(Object.freeze({ amountFormatVersion: context.amountFormatVersion,
    currencyCode, purpose: context.purpose || "business", businessTimeZone: context.businessTimeZone || "Africa/Lagos" }), callback);
}

module.exports = { currentMoneyScope, withMoneyScope };
