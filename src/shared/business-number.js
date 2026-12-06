(function exposeBusinessNumber(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.BusinessNumber = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createBusinessNumberApi() {
  const MAX_BUSINESS_SEQUENCE = 99999;

  function normalizeDay(value) {
    const compact = String(value ?? "").trim().replaceAll("-", "");
    if (!/^\d{8}$/.test(compact)) throw new Error("业务编号日期必须是 YYYYMMDD。 ".trim());
    return compact;
  }

  function normalizePrefix(value) {
    const prefix = String(value ?? "").trim().toUpperCase();
    if (!/^[A-Z]+$/.test(prefix)) throw new Error("业务编号前缀无效。");
    return prefix;
  }

  function formatBusinessNo(prefixValue, dayValue, sequenceValue) {
    const prefix = normalizePrefix(prefixValue);
    const day = normalizeDay(dayValue);
    const sequence = Number(sequenceValue);
    if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > MAX_BUSINESS_SEQUENCE) {
      const error = new Error(`业务编号序列号超出范围：${sequenceValue}，单日最大 ${MAX_BUSINESS_SEQUENCE}。`);
      error.code = "BUSINESS_NUMBER_SEQUENCE_EXHAUSTED";
      error.status = 409;
      throw error;
    }
    return `${prefix}-${day}-${String(sequence).padStart(5, "0")}`;
  }

  function parseBusinessNo(value) {
    const match = String(value ?? "").trim().match(/^([A-Z]+)-(\d{8})-(\d{4,})$/);
    if (!match) return null;
    const sequence = Number(match[3]);
    if (!Number.isSafeInteger(sequence) || sequence < 0) return null;
    return {
      prefix: match[1],
      compactDay: match[2],
      day: `${match[2].slice(0, 4)}-${match[2].slice(4, 6)}-${match[2].slice(6, 8)}`,
      sequence
    };
  }

  function counterKey(prefix, day) {
    return `${normalizePrefix(prefix)}:${normalizeDay(day)}`;
  }

  return { MAX_BUSINESS_SEQUENCE, normalizeDay, formatBusinessNo, parseBusinessNo, counterKey };
});
