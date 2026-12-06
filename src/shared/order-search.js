(function initializeOrderSearch(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.OrderSearch = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  function normalizeSearch(value) {
    const text = String(value ?? "").trim();
    // A paste containing only invisible formatting characters is an empty search.
    return text.replace(/[\u200B-\u200D\u2060\uFEFF]/g, "").trim() ? text : "";
  }
  function moneySearchTerm(value) {
    const raw = normalizeSearch(value);
    const text = raw.replace(/^(?:[₦$€£¥]|NGN|USD|EUR|GBP|CNY)\s*/i, "");
    // Preserve plain identifiers such as order-number suffix 00001.
    if (text === raw && !/[,.]/.test(text)) return null;
    if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(text)) return null;
    const number = Number(text.replace(/,/g, ""));
    if (!Number.isFinite(number) || Math.abs(number) > Number.MAX_SAFE_INTEGER) return null;
    const negative = text.startsWith("-");
    const [integer, fraction = ""] = text.replace(/^[+-]/, "").replace(/,/g, "").split(".");
    const whole = integer.replace(/^0+(?=\d)/, ""), decimals = fraction.replace(/0+$/, "");
    const normalized = whole + (decimals ? "." + decimals : "");
    return negative && normalized !== "0" ? "-" + normalized : normalized;
  }
  return Object.freeze({ normalizeSearch, moneySearchTerm });
});
