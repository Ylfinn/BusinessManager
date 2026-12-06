/* eslint-disable no-undef */
(function initGoodsName(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.BusinessGoodsName = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createGoodsNameApi() {
  function text(value) {
    return String(value ?? "").trim();
  }

  function number(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function compactGoodsName(value) {
    return text(value).replace(/[\/,]+/g, " ").replace(/\s+/g, " ").trim();
  }

  function normalizedGoodsName(value) {
    return compactGoodsName(value).toLowerCase();
  }

  function categoryTrail(data = {}, categoryId) {
    const categories = Array.isArray(data.goodsCategories) ? data.goodsCategories : [];
    const byId = new Map(categories.map((row) => [number(row.id), row]));
    const trail = [];
    const visited = new Set();
    let current = byId.get(number(categoryId));
    while (current && !visited.has(number(current.id))) {
      visited.add(number(current.id));
      trail.unshift(current);
      current = byId.get(number(current.parentId ?? current.parent_id));
    }
    return trail;
  }

  function categoryGoodsName(data = {}, categoryId) {
    return categoryTrail(data, categoryId).map((row) => compactGoodsName(row.name)).filter(Boolean).join(" ");
  }

  function mergeCategoryAndBase(categoryName, baseName) {
    const category = compactGoodsName(categoryName);
    const base = compactGoodsName(baseName);
    if (!category) return base;
    if (!base) return category;
    const categoryKey = normalizedGoodsName(category);
    const baseKey = normalizedGoodsName(base);
    if (categoryKey === baseKey) return category;
    if (baseKey.startsWith(`${categoryKey} `) || baseKey.endsWith(` ${categoryKey}`)) return base;
    if (categoryKey.startsWith(`${baseKey} `) || categoryKey.endsWith(` ${baseKey}`)) return category;

    const categoryTokens = category.split(" ");
    const baseTokens = base.split(" ");
    const maxOverlap = Math.min(categoryTokens.length, baseTokens.length);
    for (let count = maxOverlap; count > 0; count -= 1) {
      const categorySuffix = categoryTokens.slice(-count).join(" ").toLowerCase();
      const basePrefix = baseTokens.slice(0, count).join(" ").toLowerCase();
      if (categorySuffix === basePrefix) return [...categoryTokens, ...baseTokens.slice(count)].join(" ");
    }
    return `${category} ${base}`;
  }

  function canonicalGoodsDisplayName(parts = {}) {
    if (text(parts.snapshotName)) return compactGoodsName(parts.snapshotName);
    const categoryName = compactGoodsName(parts.categoryName || parts.categoryPath || parts.categoryFullName);
    const itemName = compactGoodsName(parts.itemName);
    const goodsName = compactGoodsName(parts.goodsName || parts.name);

    // A differing item name is an immutable business snapshot. Do not prepend
    // a renamed or moved current category to historical orders and documents.
    if (itemName && goodsName && normalizedGoodsName(itemName) !== normalizedGoodsName(goodsName)) return itemName;

    const baseName = [parts.displayName, goodsName, itemName, parts.fallback]
      .map(compactGoodsName)
      .filter(Boolean)
      .sort((left, right) => right.length - left.length)[0] || "";
    return mergeCategoryAndBase(categoryName, baseName);
  }

  function fullGoodsDisplayName(data = {}, goods = {}) {
    return canonicalGoodsDisplayName({
      ...goods,
      goodsName: goods.goodsName || goods.name,
      categoryName: goods.categoryName || goods.categoryPath || categoryGoodsName(data, goods.categoryId)
    });
  }

  function createGoodsNameResolver(data = {}) {
    const goodsRows = Array.isArray(data.goods) ? data.goods : [];
    const byId = new Map(goodsRows.map((row) => [number(row.id || row.goodsId), row]).filter(([id]) => id));
    const bySku = new Map();
    const addSku = (key, goods) => {
      if (!key) return;
      if (!bySku.has(key)) bySku.set(key, goods);
      else if (bySku.get(key) !== goods) bySku.set(key, null);
    };
    for (const goods of goodsRows) {
      const fullName = fullGoodsDisplayName(data, goods);
      const size = normalizedGoodsName(goods.size);
      const color = normalizedGoodsName(goods.color);
      for (const name of [goods.name, goods.itemName, goods.goodsName, goods.displayName, fullName]) {
        const normalizedName = normalizedGoodsName(name);
        if (normalizedName) addSku(`${normalizedName}|${size}|${color}`, goods);
      }
    }
    return (row = {}) => {
      const goodsId = number(row.goodsId || row.sourceGoodsId);
      let goods = goodsId ? byId.get(goodsId) : null;
      if (!goods) {
        const size = normalizedGoodsName(row.size);
        const color = normalizedGoodsName(row.color);
        for (const name of [row.displayName, row.goodsName, row.name, row.itemName]) {
          const match = bySku.get(`${normalizedGoodsName(name)}|${size}|${color}`);
          if (match) {
            goods = match;
            break;
          }
        }
      }
      if (!goods) return canonicalGoodsDisplayName(row);
      return canonicalGoodsDisplayName({
        ...goods,
        snapshotName: row.itemName,
        itemName: row.itemName || row.name,
        goodsName: goods.goodsName || goods.name,
        categoryName: goods.categoryName || goods.categoryPath || categoryGoodsName(data, goods.categoryId)
      });
    };
  }

  return {
    compactGoodsName,
    canonicalGoodsDisplayName,
    categoryGoodsName,
    fullGoodsDisplayName,
    createGoodsNameResolver
  };
});
