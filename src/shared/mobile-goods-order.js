(function (root, factory) {
  const sizes = typeof module === "object" && module.exports ? require("./goods-size") : root.BusinessGoodsSize;
  const api = factory(sizes);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.BusinessMobileGoodsOrder = api;
})(typeof globalThis === "object" ? globalThis : this, function (sizes) {
  const text = (value) => String(value ?? "");
  const number = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
  const priority = (value) => number(value) > 0 ? number(value) : Number.MAX_SAFE_INTEGER;
  const size = sizes.goodsSizeSortValue;
  const compareText = (a, b) => text(a).localeCompare(text(b), "zh-Hans-u-co-pinyin", { sensitivity: "base" });
  function compareMobileGoods(left = {}, right = {}) {
    const a = left.categorySortPath || [], b = right.categorySortPath || [];
    for (let index = 0; index < Math.max(a.length, b.length); index++) {
      const difference = (a[index] ?? Number.MAX_SAFE_INTEGER) - (b[index] ?? Number.MAX_SAFE_INTEGER);
      if (difference) return difference;
    }
    return compareText(left.categoryName, right.categoryName)
      || number(left.colorPriority, Number.MAX_SAFE_INTEGER) - number(right.colorPriority, Number.MAX_SAFE_INTEGER)
      || compareText(left.color, right.color)
      || size(left.size) - size(right.size)
      || priority(left.priority) - priority(right.priority)
      || compareText(left.name || left.itemName || left.displayName, right.name || right.itemName || right.displayName)
      || number(left.id || left.goodsId) - number(right.id || right.goodsId);
  }
  return { compareMobileGoods };
});
