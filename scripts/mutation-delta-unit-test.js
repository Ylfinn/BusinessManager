const assert = require("assert");
const {
  auditLogIdSet,
  createMutationDelta
} = require("../src/mutation-delta");
const { MUTATION_DESCRIPTORS, mutationDescriptor } = require("../src/mutation-descriptors");

const state = {
  customers: [{ id: 1, name: "Customer A", salesRep: "Rep A" }],
  salesReps: [{ id: 2, name: "Rep A" }, { id: 3, name: "Rep B" }],
  goods: [{ id: 10, name: "Goods 10" }, { id: 11, name: "Goods 11" }],
  goodsPriceHistory: [{ id: 20, goodsId: 10 }],
  stockHistory: [{ id: 30, goodsId: 10 }],
  orders: [{ id: 40, orderNo: "SO-40", customer: "Customer A", salesRep: "Rep A" }],
  returns: [{ id: 50, returnNo: "RT-50", customer: "Customer A", salesRep: "Rep A", associationPending: false }],
  sampleRecords: [{ id: 60, sampleNo: "SP-60", customer: "Customer A", salesRep: "Rep A" }],
  inventoryMoves: [{ id: 70, orderNo: "IM-70" }],
  financialAdjustments: [{ id: 80, adjustmentNo: "FA-80", salesRep: "Rep A" }],
  auditLog: [{ id: 1, action: "old" }, { id: 2, action: "new" }]
};
const beforeAuditIds = auditLogIdSet([state.auditLog[0]]);

assert.strictEqual(mutationDescriptor("desktop-order-restore").deltaFamily, "order");
assert.strictEqual(mutationDescriptor("desktop-return-association-confirm").deltaFamily, "return");
assert.deepStrictEqual(mutationDescriptor("desktop-order-restore").permissionsAll, ["orderManage", "orderMoney"]);
assert.strictEqual(mutationDescriptor("desktop-customer-save").response, "bootstrap");
assert.strictEqual(mutationDescriptor("desktop-customer-save").execution, "sql");
assert.strictEqual(mutationDescriptor("desktop-onboarding-start").onboardingAction, true);
assert.strictEqual(mutationDescriptor("desktop-system-record-save").onboardingSetupAllowed, true);
for (const [action, descriptor] of Object.entries(MUTATION_DESCRIPTORS)) {
  if (descriptor.response === "delta") {
    assert(descriptor.deltaFamily, `${action} must declare its delta family in the shared descriptor table.`);
    assert.doesNotThrow(() => createMutationDelta({ state: {}, action, result: {} }), `${action} must have a working delta builder.`);
  }
}

const orderDelta = createMutationDelta({
  state,
  action: "desktop-order-restore",
  result: {
    orderNo: "SO-40",
    customer: "Customer A",
    goodsIds: [10],
    stockHistoryIds: [30],
    salesRepNames: ["Rep A"],
    financialAdjustmentNos: ["FA-80"]
  },
  auditLogBeforeIds: beforeAuditIds
});
assert.strictEqual(orderDelta.orders.upsert[0].orderNo, "SO-40");
assert.strictEqual(orderDelta.customers.upsert[0].name, "Customer A");
assert.strictEqual(orderDelta.salesReps.upsert[0].name, "Rep A");
assert.strictEqual(orderDelta.financialAdjustments.prepend[0].adjustmentNo, "FA-80");
assert.strictEqual(orderDelta.auditLog.prepend[0].id, 2);

const returnDelta = createMutationDelta({
  state,
  action: "desktop-return-association-confirm",
  result: { returnNo: "RT-50", customerName: "Customer A", goodsIds: [10] }
});
assert.strictEqual(returnDelta.returns.upsert[0].associationPending, false);

const sampleDelta = createMutationDelta({ state, action: "desktop-sample-save", result: { sampleNo: "SP-60", goodsIds: [10] } });
assert.strictEqual(sampleDelta.sampleRecords.upsert[0].sampleNo, "SP-60");

const inventoryDelta = createMutationDelta({ state, action: "desktop-inventory-submit", result: { orderNo: "IM-70", goodsIds: [11] } });
assert.strictEqual(inventoryDelta.inventoryMoves.upsert[0].orderNo, "IM-70");

const goodsDelta = createMutationDelta({
  state,
  action: "desktop-goods-import",
  result: { ids: [10], priceHistoryIds: [20], stockHistoryIds: [30], auditLogIds: [2] }
});
assert.deepStrictEqual(goodsDelta.goods.orderedIds, [10, 11]);
assert.strictEqual(goodsDelta.goodsPriceHistory.prepend[0].id, 20);

const repDelta = createMutationDelta({ state, action: "desktop-sales-rep-save", result: { nameChanged: true, name: "Rep A" } });
assert.strictEqual(repDelta.orders.upsert[0].orderNo, "SO-40");
assert.strictEqual(repDelta.returns.upsert[0].returnNo, "RT-50");
assert.strictEqual(repDelta.customers.upsert[0].name, "Customer A");

orderDelta.orders.upsert[0].orderNo = "MUTATED";
assert.strictEqual(state.orders[0].orderNo, "SO-40", "delta rows must be detached from authoritative state");
assert.throws(() => createMutationDelta({ state, action: "unknown-action" }), /missing a delta builder/);

console.log("MUTATION_DELTA_UNIT_TEST_PASS");
