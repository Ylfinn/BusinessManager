/* eslint-disable no-undef */
(function initGoodsSize(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.BusinessGoodsSize = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createGoodsSizeApi() {
  const UNKNOWN_SIZE = "-";
  const MIN_GOODS_SIZE = 2;
  const MAX_GOODS_SIZE = 100;

  function text(value) {
    return value === undefined || value === null ? "" : String(value).trim();
  }

  function goodsSizeOptions() {
    return [UNKNOWN_SIZE, ...Array.from({ length: MAX_GOODS_SIZE / 2 }, (_, index) => String((index + 1) * 2))];
  }

  function normalizeGoodsSize(value, options = {}) {
    const raw = text(value);
    if (!raw || raw === UNKNOWN_SIZE) return UNKNOWN_SIZE;
    const numeric = Number(raw);
    if (Number.isInteger(numeric) && numeric >= MIN_GOODS_SIZE && numeric <= MAX_GOODS_SIZE && numeric % 2 === 0) return String(numeric);
    return options.preserveInvalid ? raw : UNKNOWN_SIZE;
  }

  function isValidGoodsSize(value) {
    const raw = text(value);
    return raw === UNKNOWN_SIZE || normalizeGoodsSize(raw) !== UNKNOWN_SIZE;
  }

  function isHistoricalInvalidGoodsSize(value) {
    const raw = text(value);
    return Boolean(raw && raw !== UNKNOWN_SIZE && !isValidGoodsSize(raw));
  }

  function goodsSizeSortValue(value) {
    const normalized = normalizeGoodsSize(value);
    return normalized === UNKNOWN_SIZE ? Number.MAX_SAFE_INTEGER : Number(normalized);
  }

  function goodsSizeIdentityValue(value) {
    const raw = text(value);
    const normalized = normalizeGoodsSize(raw);
    if (raw === UNKNOWN_SIZE || normalized !== UNKNOWN_SIZE) return normalized;
    return `!invalid:${raw.toLowerCase()}`;
  }

  return {
    UNKNOWN_SIZE,
    MIN_GOODS_SIZE,
    MAX_GOODS_SIZE,
    goodsSizeOptions,
    normalizeGoodsSize,
    isValidGoodsSize,
    isHistoricalInvalidGoodsSize,
    goodsSizeSortValue,
    goodsSizeIdentityValue
  };
});
