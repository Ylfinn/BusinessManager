const {
  canonicalGoodsDisplayName,
  createGoodsNameResolver,
  fullGoodsDisplayName
} = require("../src/shared/goods-name");

function assert(condition, message, detail) {
  if (!condition) throw new Error(`${message}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
}

(() => {
  const data = {
    goodsCategories: [
      { id: 1, parentId: 0, name: "假发" },
      { id: 2, parentId: 1, name: "巴西发" },
      { id: 3, parentId: 2, name: "Natural Wave" }
    ],
    goods: [
      { id: 10, categoryId: 3, name: "Natural Wave", size: "8", color: "1B" },
      { id: 11, categoryId: 3, name: "Silky", size: "10", color: "2" }
    ]
  };

  assert(fullGoodsDisplayName(data, data.goods[0]) === "假发 巴西发 Natural Wave", "Current goods should include the complete category path without repeating the leaf name.");
  assert(canonicalGoodsDisplayName({ categoryName: "假发 巴西发", goodsName: "巴西发 Natural Wave" }) === "假发 巴西发 Natural Wave", "Overlapping category and product names should be merged once.");
  assert(canonicalGoodsDisplayName({ categoryName: "假发 巴西发", goodsName: "Natural Wave", itemName: "旧分类 Natural Wave" }) === "旧分类 Natural Wave", "A historical snapshot name must remain unchanged when it differs from the current catalog name.");

  const resolve = createGoodsNameResolver(data);
  assert(resolve({ goodsId: 10 }) === "假发 巴西发 Natural Wave", "Resolver should use the current catalog for a current goods row.");
  assert(resolve({ goodsId: 10, itemName: "旧分类 Natural Wave" }) === "旧分类 Natural Wave", "Resolver should preserve a historical item snapshot.");
  assert(resolve({ goodsId: 10, itemName: "Natural Wave" }) === "Natural Wave", "A saved name equal to the catalog name is still a snapshot after a category change.");
  assert(resolve({ name: "Silky", size: "10", color: "2" }) === "假发 巴西发 Natural Wave Silky", "Resolver should match a goods row by stable SKU fields when no ID is present.");

  console.log("GOODS_NAME_TEST_PASS");
})();
