const seed = require("../src/shared/seed-data");
const {
  MAX_GOODS_SIZE,
  MIN_GOODS_SIZE,
  goodsSizeIdentityValue,
  goodsSizeOptions,
  goodsSizeSortValue,
  isHistoricalInvalidGoodsSize,
  isValidGoodsSize,
  normalizeGoodsSize
} = require("../src/shared/goods-size");
const {
  applyDesktopGoodsBatchUpdateMutation,
  applyDesktopGoodsDeleteMutation,
  applyDesktopGoodsSaveMutation,
  applyDesktopInventorySaveMutation,
  applyDesktopOrderCreateMutation,
  applyDesktopOrderSaveMutation,
  applyDesktopSampleSaveMutation,
  applyMobileDefaults
} = require("../src/shared/mobile-order");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertThrows(run, expected, message) {
  let error = null;
  try { run(); } catch (caught) { error = caught; }
  assert(error && String(error.message || error).includes(expected), `${message} Got: ${error?.message || error || "no error"}`);
}

(() => {
  const options = goodsSizeOptions();
  assert(MIN_GOODS_SIZE === 2, "Minimum numeric goods size should be 2.");
  assert(MAX_GOODS_SIZE === 100, "Maximum goods size should be 100.");
  assert(options[0] === "-" && options.at(-1) === "100" && options.includes("50") && options.length === 51, "Preset sizes should be -, then even values through 100.");
  assert(normalizeGoodsSize("37") === "-" && normalizeGoodsSize(100) === "100" && normalizeGoodsSize("8") === "8", "Only even custom integer sizes through 100 should be accepted.");
  assert(normalizeGoodsSize("37", { preserveInvalid: true }) === "37", "Historical odd sizes should remain visible when explicitly preserved.");
  assert(!isValidGoodsSize("") && !isValidGoodsSize("3.5") && !isValidGoodsSize("37") && !isValidGoodsSize("101") && !isValidGoodsSize("-2"), "Blank, odd, fractional, negative, and over-limit sizes must be rejected.");
  assert(isHistoricalInvalidGoodsSize("37") && isHistoricalInvalidGoodsSize("120") && !isHistoricalInvalidGoodsSize("-") && !isHistoricalInvalidGoodsSize("8"), "Historical invalid-size detection should distinguish legacy values from valid values.");
  assert(normalizeGoodsSize("120", { preserveInvalid: true }) === "120", "Historical invalid sizes should remain visible without becoming valid.");
  assert(goodsSizeIdentityValue("120") !== goodsSizeIdentityValue("130"), "Different historical invalid sizes must not collapse to one SKU identity.");
  assert(goodsSizeSortValue("8") < goodsSizeSortValue("10") && goodsSizeSortValue("9") === Number.MAX_SAFE_INTEGER && goodsSizeSortValue("invalid") === Number.MAX_SAFE_INTEGER, "Goods sizes should sort valid numeric values and keep invalid historical values last.");

  const data = structuredClone(seed);
  applyMobileDefaults(data);
  const created = applyDesktopGoodsSaveMutation(data, {
    categoryId: 2,
    name: "Even Size",
    color: "1B",
    size: "38",
    originalPrice: 1000,
    discount: 1,
    customerCommissionRate: 0
  });
  assert(data.goods.find((row) => row.id === created.id)?.size === "38", "Desktop goods save should persist an even custom size.");
  assertThrows(() => applyDesktopGoodsSaveMutation(data, {
    categoryId: 2,
    name: "Odd Size",
    color: "1B",
    size: "37",
    originalPrice: 1000,
    discount: 1,
    customerCommissionRate: 0
  }), "2–100 的偶数", "Desktop goods save should reject odd sizes.");
  assertThrows(() => applyDesktopGoodsSaveMutation(data, {
    categoryId: 2,
    name: "Too Large",
    color: "2",
    size: "101",
    originalPrice: 1000,
    discount: 1,
    customerCommissionRate: 0
  }), "2–100 的偶数", "Desktop goods save should reject sizes above 100.");

  const historical = {
    id: 999,
    categoryId: 2,
    name: "Historical Size",
    color: "4",
    size: "120",
    originalPrice: 1000,
    price: 1000,
    discount: 1,
    stock: 0,
    warn: 0,
    status: "启用",
    customerCommissionRate: 0
  };
  data.goods.push(historical);
  data.orders.push({
    id: 999,
    orderNo: "SO-HISTORICAL-SIZE",
    customer: data.customers[0].name,
    salesRep: data.salesReps[0].name,
    items: [{ goodsId: historical.id, itemName: historical.name, size: historical.size, color: historical.color, unitPrice: 1000, quantity: 1, amount: 1000 }]
  });
  assertThrows(() => applyDesktopGoodsSaveMutation(data, { ...historical, price: 1200 }), "历史非法尺寸", "Historical invalid-size records must be read-only.");
  assertThrows(() => applyDesktopGoodsSaveMutation(data, { ...historical, size: "98", originalPrice: 1200, price: 1200 }), "历史非法尺寸", "Historical invalid-size records must not be corrected in place.");
  assert(data.goods.find((row) => row.id === historical.id)?.size === "120", "Historical invalid size must remain unchanged.");
  assert(data.orders.find((row) => row.orderNo === "SO-HISTORICAL-SIZE").items[0].size === "120", "Correcting catalog size must preserve the historical order snapshot.");

  const historicalFlowData = () => {
    const next = structuredClone(seed);
    applyMobileDefaults(next);
    const goods = {
      ...historical,
      stock: 8
    };
    next.goods.push(goods);
    return { next, goods };
  };

  {
    const { next, goods } = historicalFlowData();
    assertThrows(() => applyDesktopOrderCreateMutation(next, {
      customer: next.customers[0].name,
      salesRep: next.salesReps[0].name,
      items: [{ goodsId: goods.id, itemName: goods.name, size: goods.size, color: goods.color, quantity: 1 }]
    }), "历史非法尺寸", "New orders must not add a historical invalid-size product.");
    assert(next.goods.find((row) => row.id === goods.id).stock === 8, "Rejected orders must not change historical invalid-size stock.");
  }

  {
    const { next, goods } = historicalFlowData();
    const oldSnapshotName = "旧分类 历史尺寸商品";
    next.orders.unshift({
      id: 990,
      orderNo: "SO-HISTORICAL-EDIT",
      date: "2026-08-01 10:00:00",
      customer: next.customers[0].name,
      customerId: next.customers[0].id,
      salesRep: next.salesReps[0].name,
      paidAmount: 0,
      payableAmount: 2000,
      orderAmount: 2000,
      arrearsAmount: 2000,
      status: "待付款",
      collectionProcessed: false,
      paymentRecords: [],
      stockDeducted: true,
      items: [{ lineId: "SO-HISTORICAL-EDIT:1", goodsId: goods.id, itemName: oldSnapshotName, size: goods.size, color: goods.color, unitPrice: 1000, quantity: 2, amount: 2000 }]
    });
    const result = applyDesktopOrderSaveMutation(next, {
      id: 990,
      orderNo: "SO-HISTORICAL-EDIT",
      customer: next.customers[0].name,
      salesRep: next.salesReps[0].name,
      items: [{ lineId: "SO-HISTORICAL-EDIT:1", goodsId: goods.id, itemName: oldSnapshotName, size: goods.size, color: goods.color, quantity: 1 }]
    });
    assert(result.order.items[0].quantity === 1, "Editing a historical order should allow reducing an existing invalid-size line.");
    assert(result.order.items[0].itemName === oldSnapshotName, "Editing a historical order must preserve its original product-name snapshot.");
    assert(next.goods.find((row) => row.id === goods.id).stock === 9, "Reducing a historical order line should return only the removed quantity to stock.");
  }

  {
    const { next, goods } = historicalFlowData();
    next.orders.unshift({
      id: 991,
      orderNo: "SO-HISTORICAL-INCREASE",
      date: "2026-08-01 10:00:00",
      customer: next.customers[0].name,
      customerId: next.customers[0].id,
      salesRep: next.salesReps[0].name,
      paidAmount: 0,
      payableAmount: 2000,
      orderAmount: 2000,
      arrearsAmount: 2000,
      status: "待付款",
      collectionProcessed: false,
      paymentRecords: [],
      stockDeducted: true,
      items: [{ lineId: "SO-HISTORICAL-INCREASE:1", goodsId: goods.id, itemName: goods.name, size: goods.size, color: goods.color, unitPrice: 1000, quantity: 2, amount: 2000 }]
    });
    assertThrows(() => applyDesktopOrderSaveMutation(next, {
      id: 991,
      orderNo: "SO-HISTORICAL-INCREASE",
      customer: next.customers[0].name,
      salesRep: next.salesReps[0].name,
      items: [{ lineId: "SO-HISTORICAL-INCREASE:1", goodsId: goods.id, itemName: goods.name, size: goods.size, color: goods.color, quantity: 3 }]
    }), "历史非法尺寸", "Editing a historical order must not increase an invalid-size line.");
  }

  {
    const { next, goods } = historicalFlowData();
    next.sampleRecords.unshift({
      id: 992,
      sampleNo: "SP-HISTORICAL",
      date: "2026-08-01 10:00:00",
      customer: next.customers[0].name,
      salesRep: next.salesReps[0].name,
      owner: "tester",
      stockDeducted: true,
      items: [{ goodsId: goods.id, itemName: "旧分类 样品商品", size: goods.size, color: goods.color, unitPrice: 1000, quantity: 2, amount: 2000 }]
    });
    const result = applyDesktopSampleSaveMutation(next, {
      id: 992,
      sampleNo: "SP-HISTORICAL",
      customer: next.customers[0].name,
      salesRep: next.salesReps[0].name,
      owner: "tester",
      items: [{ goodsId: goods.id, itemName: "旧分类 样品商品", size: goods.size, color: goods.color, quantity: 1 }]
    });
    assert(result.row.items[0].quantity === 1, "Editing a historical sample should allow reducing an existing invalid-size line.");
    assert(result.row.items[0].itemName === "旧分类 样品商品", "Editing a historical sample must preserve its product-name snapshot.");
  }

  {
    const { next, goods } = historicalFlowData();
    assertThrows(() => applyDesktopSampleSaveMutation(next, {
      customer: next.customers[0].name,
      salesRep: next.salesReps[0].name,
      owner: "tester",
      items: [{ goodsId: goods.id, itemName: goods.name, size: goods.size, color: goods.color, quantity: 1 }]
    }), "历史非法尺寸", "New sample records must not add a historical invalid-size product.");
    assertThrows(() => applyDesktopInventorySaveMutation(next, {
      owner: "tester",
      asDraft: true,
      isRestock: true,
      items: [{ goodsId: goods.id, itemName: goods.name, size: goods.size, color: goods.color, quantity: 1 }]
    }), "历史非法尺寸", "New inventory drafts must not add a historical invalid-size product.");
    assertThrows(() => applyDesktopGoodsBatchUpdateMutation(next, {
      goodsIds: [goods.id],
      field: "status",
      adjustment: { status: "disabled" }
    }), "历史非法尺寸", "Batch maintenance must not mutate a historical invalid-size product.");
    assertThrows(() => applyDesktopGoodsDeleteMutation(next, { id: goods.id }), "历史非法尺寸", "Historical invalid-size products must not be deleted.");
  }

  console.log("GOODS_SIZE_TEST_PASS");
})();
