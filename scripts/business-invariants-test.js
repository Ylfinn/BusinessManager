const assert = require("assert");
const { localDateStamp, localMonthStamp, localFileTimestamp } = require("../src/shared/local-time");
const {
  addSafeIntegers,
  isMoneyStep,
  multiplyMoney,
  normalizeMoneyState,
  roundMoney,
  strictFiniteNumber,
  strictSafeInteger,
  sumMoney
} = require("../src/shared/money");
const { formatBusinessNo, parseBusinessNo } = require("../src/shared/business-number");

const seed = require("../src/shared/seed-data");
const {
  applyMobileDefaults,
  applyDesktopOrderCreateMutation,
  applyDesktopOrderSaveMutation,
  applyOrderPaymentMutation,
  applyDesktopOrderDeleteMutation,
  applyDesktopOrderRestoreMutation,
  applyDesktopCommissionSettleMutation,
  applyDesktopReturnSaveMutation,
  applyDesktopReturnAssociationConfirmMutation,
  applyDesktopSampleSaveMutation,
  applyDesktopInventorySaveMutation,
  applyDesktopCustomerSaveMutation,
  applyDesktopSalesRepSaveMutation,
  applyDesktopGoodsSaveMutation,
  applyDesktopGoodsBatchUpdateMutation,
  applyDesktopGoodsCategoryApplyMutation,
  applyDesktopRateSettingMutation,
  applyDesktopSystemRecordSaveMutation,
  applyDesktopUserResetPasswordMutation,
  applyDesktopUserChangePasswordMutation,
  createMobileOrder,
  customersForActor,
  loginMobileUser,
  orderDetail,
  ordersForActor,
  returnsForActor,
  verifyPassword
} = require("../src/shared/mobile-order");

function fresh() {
  const state = JSON.parse(JSON.stringify(seed));
  applyMobileDefaults(state);
  return state;
}

{
  const localMidnight = new Date(2026, 8, 1, 0, 30, 5);
  assert.equal(localMonthStamp(localMidnight), "2026-09", "Monthly automation must use the computer's local calendar month.");
  assert.equal(localDateStamp(localMidnight), "2026-09-01", "Generated file dates must use the local calendar date.");
  assert.equal(localFileTimestamp(localMidnight), "2026-09-01-00-30-05", "Generated file timestamps must preserve local wall-clock time.");
}

function createdOrder(state, overrides = {}) {
  const goods = state.goods[0];
  const customer = state.customers[0];
  const result = applyDesktopOrderCreateMutation(state, {
    customer: customer.name,
    date: "2025-01-10 10:00:00",
    items: [{ goodsId: goods.id, quantity: 1, ...overrides }]
  });
  return state.orders.find((order) => order.orderNo === result.orderNo);
}

{
  const state = fresh();
  const categoryId = Number(state.goods[0].categoryId);
  state.goods.forEach((goods) => {
    goods.customerCommissionRate = 0.01;
  });
  const untouched = {
    ...state.goods[0],
    id: Math.max(...state.goods.map((goods) => Number(goods.id || 0))) + 1,
    categoryId: 999,
    size: "category-commission-untouched",
    customerCommissionRate: 0.07
  };
  state.goods.push(untouched);
  const result = applyDesktopGoodsCategoryApplyMutation(state, {
    categoryId,
    applied: { warn: null, discount: null, customerCommissionRate: 0.03, status: "保持不变" },
    actor: "category-commission-tester",
    moduleId: "goodsMaintain"
  });
  const targets = state.goods.filter((goods) => Number(goods.categoryId) === categoryId);
  assert.equal(result.updated, targets.length, "Category settings must report every affected goods row.");
  assert(targets.every((goods) => goods.customerCommissionRate === 0.03), "Category settings must apply the customer commission rate to every goods row in the category.");
  assert.equal(untouched.customerCommissionRate, 0.07, "Category commission settings must not affect goods outside the category.");
  const audit = state.auditLog.find((row) => row.action === "商品类别设置应用");
  assert.equal(audit?.actor, "category-commission-tester", "Category commission audit logs must retain the operator.");
  assert.equal(audit?.detail?.applied?.customerCommissionRate, 0.03, "Category commission audit logs must retain the applied rate.");
  assert(audit?.after?.every((row) => row.customerCommissionRate === 0.03), "Category commission audit snapshots must retain the updated rates.");
}

{
  const state = fresh();
  const selected = state.goods.slice(0, 2);
  const untouched = {
    ...state.goods[0],
    id: Math.max(...state.goods.map((goods) => Number(goods.id || 0))) + 1,
    size: "batch-status-untouched"
  };
  state.goods.push(untouched);
  const untouchedStatus = untouched.status;
  const selectedIds = selected.map((goods) => goods.id);
  const selectedStatuses = selected.map((goods) => goods.status);
  const disabled = applyDesktopGoodsBatchUpdateMutation(state, {
    goodsIds: selectedIds,
    field: "status",
    adjustment: { status: "disabled" },
    actor: "batch-status-tester",
    source: "商品批量维护",
    moduleId: "goodsMaintain"
  });
  assert.equal(disabled.updated, selected.length, "Batch status updates must report the affected goods count.");
  assert(selected.every((goods) => goods.status === "禁用"), "Batch status updates must disable every selected goods row.");
  assert.equal(untouched.status, untouchedStatus, "Batch status updates must not change unselected goods.");
  const audit = state.auditLog.find((row) => row.action === "商品批量设置" && row.detail?.field === "status");
  assert.equal(audit?.actor, "batch-status-tester", "Batch status audit logs must retain the operator.");
  assert.equal(audit?.detail?.count, selected.length, "Batch status audit logs must retain the affected count.");
  assert.equal(audit?.detail?.adjustment?.status, "disabled", "Batch status audit logs must retain the normalized target status.");
  assert.deepEqual(audit?.before?.map((row) => row.status), selectedStatuses, "Batch status audit logs must snapshot the previous status.");
  assert(audit?.after?.every((row) => row.status === "禁用"), "Batch status audit logs must snapshot the new status.");

  applyDesktopGoodsBatchUpdateMutation(state, {
    goodsIds: selectedIds,
    field: "status",
    adjustment: { status: "enabled" },
    actor: "batch-status-tester"
  });
  assert(selected.every((goods) => goods.status === "启用"), "Batch status updates must restore selected goods to enabled storage values.");
  assert.throws(
    () => applyDesktopGoodsBatchUpdateMutation(state, { goodsIds: selectedIds, field: "status", adjustment: { status: "unknown" } }),
    /有效的商品状态/,
    "Batch status updates must reject unknown status values."
  );
}

{
  const state = fresh();
  const template = state.goods[0];
  const customer = state.customers[0];
  const goods = [
    { ...template, id: 9101, size: "20", originalPrice: 10000, price: 10000, discount: 1, stock: 10, customerCommissionRate: 0.05 },
    { ...template, id: 9102, size: "22", originalPrice: 10000, price: 10000, discount: 1, stock: 10, customerCommissionRate: 0.03 },
    { ...template, id: 9103, size: "24", originalPrice: 10000, price: 10000, discount: 1, stock: 10, customerCommissionRate: 0 }
  ];
  state.goods.push(...goods);
  const result = applyDesktopOrderCreateMutation(state, {
    customer: customer.name,
    date: "2025-01-10 10:00:00",
    items: goods.map((item) => ({ goodsId: item.id, quantity: 1 }))
  });
  const order = state.orders.find((row) => row.orderNo === result.orderNo);
  assert.deepEqual(
    Object.fromEntries(order.items.map((item) => [item.goodsId, item.customerCommissionRate])),
    { 9101: 0.05, 9102: 0.03, 9103: 0 },
    "Order lines must snapshot each goods commission rate."
  );

  applyOrderPaymentMutation(state, { orderNo: order.orderNo, cashAmount: 15000, time: "2025-01-10 10:05:00" });
  const first = order.paymentRecords[0];
  assert.equal(first.allocations.reduce((sum, row) => sum + row.paymentAmount, 0), 15000, "Partial-payment allocations must equal the payment total.");
  assert.deepEqual(first.allocations.map((row) => row.commissionBase), [5000, 5000, 5000], "Partial payments must be allocated by remaining line amount.");
  assert.equal(first.allocations.reduce((sum, row) => sum + row.commissionAmount, 0), 500, "5%, 3%, and 0% goods must earn commission independently using the active currency step.");

  goods[0].customerCommissionRate = 0.03;
  applyOrderPaymentMutation(state, { orderNo: order.orderNo, cashAmount: 15000, time: "2025-01-11 10:05:00" });
  const second = order.paymentRecords[1];
  assert.equal(second.allocations.reduce((sum, row) => sum + row.commissionAmount, 0), 500, "Later goods-rate edits must not rewrite the order-line snapshot.");

  const sourceItem = order.items.find((item) => item.goodsId === 9101);
  const returnResult = applyDesktopReturnSaveMutation(state, {
    customer: customer.name,
    sourceOrderNo: order.orderNo,
    items: [{ goodsId: sourceItem.goodsId, sourceOrderLineId: sourceItem.lineId, size: sourceItem.size, color: sourceItem.color, quantity: 1, unitPrice: sourceItem.unitPrice }]
  });
  const returned = state.returns.find((row) => row.returnNo === returnResult.returnNo) || state.returns[0];
  assert.equal(returned.items[0].customerCommissionRate, 0.05, "Returns must reverse commission using the original order-line rate.");
}

{
  assert.equal(roundMoney(-150), -200, "Negative half-step money must round away from zero.");
  assert.equal(roundMoney(-250), -300, "Negative money rounding must stay symmetric across multiple steps.");
  assert.equal(roundMoney(150), 200, "Positive half-step money must keep the existing round-away-from-zero rule.");
  assert.equal(isMoneyStep(100), true, "Money-step validation must accept ₦100 increments.");
  assert.equal(isMoneyStep(50), false, "Money-step validation must reject values below the ₦100 step.");
  assert.equal(roundMoney(150, 0, "USD"), 150, "USD integer amounts must not be rounded to the NGN step.");
  assert.equal(isMoneyStep(150, "USD"), true, "USD must accept a safe-integer amount of 150.");
  assert.equal(isMoneyStep(150, "CNY"), true, "CNY must accept a safe-integer amount of 150.");
  assert.equal(strictFiniteNumber(undefined, { fallback: 0 }), 0, "Missing legacy money fields may use an explicit compatibility default.");
  for (const value of [NaN, Infinity, -Infinity, "1e309"]) {
    assert.throws(() => strictFiniteNumber(value), (error) => error?.code === "NUMERIC_VALUE_INVALID", `Explicit non-finite value ${value} must be rejected.`);
  }
  assert.throws(() => strictSafeInteger(Number.MAX_SAFE_INTEGER + 1), (error) => error?.code === "NUMERIC_VALUE_INVALID");
  assert.throws(() => addSafeIntegers(Number.MAX_SAFE_INTEGER, 1), (error) => error?.code === "NUMERIC_VALUE_INVALID");
  assert.throws(() => multiplyMoney(Number.MAX_SAFE_INTEGER, 2), (error) => error?.code === "NUMERIC_VALUE_INVALID");
  assert.throws(() => sumMoney([Number.MAX_SAFE_INTEGER, 100]), (error) => error?.code === "NUMERIC_VALUE_INVALID");
}

{
  const switched = {
    configs: [{ code: "currency_code", value: "NGN" }],
    goods: [{ price: 150 }],
    orders: [{
      orderAmount: 150,
      payableAmount: 150,
      paidAmount: 150,
      arrearsAmount: 0,
      items: [{ unitPrice: 150, amount: 150, quantity: 1 }],
      paymentRecords: [{ amount: 150, cashAmount: 150, remaining: 0 }]
    }],
    returns: [{ deductionAmount: 150, items: [{ unitPrice: 150, amount: 150, quantity: 1 }] }]
  };
  normalizeMoneyState(switched, { preserveExistingIntegers: true });
  assert.equal(switched.goods[0].price, 150, "Changing the active currency must not rewrite an existing integer goods price.");
  assert.equal(switched.orders[0].payableAmount, 150, "Changing the active currency must not rewrite an existing integer order amount.");
  assert.equal(switched.returns[0].deductionAmount, 150, "Changing the active currency must not rewrite an existing integer return amount.");
}

{
  assert.equal(formatBusinessNo("SO", "2026-07-29", 9999), "SO-20260729-09999", "New business numbers must always use five digits.");
  assert.equal(formatBusinessNo("SO", "2026-07-29", 10000), "SO-20260729-10000", "The 9999 to 10000 boundary must not truncate.");
  assert.deepEqual(parseBusinessNo("SO-20260729-9999"), {
    prefix: "SO", compactDay: "20260729", day: "2026-07-29", sequence: 9999
  }, "Historical four-digit numbers must remain parseable.");
  assert.equal(parseBusinessNo("SO-20260729-10000")?.sequence, 10000);
  assert.throws(() => formatBusinessNo("SO", "2026-07-29", 100000), (error) => error?.code === "BUSINESS_NUMBER_SEQUENCE_EXHAUSTED");
}

{
  const state = fresh();
  const order = createdOrder(state);
  assert.throws(
    () => applyOrderPaymentMutation(state, { orderNo: order.orderNo, cashAmount: 50 }),
    /₦100/,
    "Payment writes must reject amounts that are not multiples of ₦100."
  );
  assert.throws(
    () => applyDesktopGoodsSaveMutation(state, { id: state.goods[0].id, originalPrice: 150 }),
    /₦100/,
    "Goods writes must reject prices that are not multiples of ₦100."
  );
  assert.throws(
    () => applyDesktopReturnSaveMutation(state, {
      customer: state.customers[0].name,
      priceOverrideReason: "money-step-test",
      items: [{ goodsId: state.goods[0].id, quantity: 1, manualUnitPrice: 150, currentUnitPrice: state.goods[0].price }]
    }),
    /₦100/,
    "Return writes must reject manual prices that are not multiples of ₦100."
  );
}

{
  const state = fresh();
  const secret = "pbkdf2:sha256:210000:c2FsdA:abcdef0123456789";
  state.goods[0].imageUrl = "data:image/png;base64,legacy";
  state.goods[0].image = "legacy-image";
  state.goods[0].picture = "legacy-picture";
  state.auditLog.push({
    id: 999999,
    action: "legacy-secret-test",
    summary: `password=${secret}`,
    detail: { password: secret, nested: { token: secret, note: secret } }
  });
  applyMobileDefaults(state);
  assert.equal(Object.hasOwn(state.goods[0], "imageUrl"), false, "Legacy product imageUrl fields must be removed during normalization.");
  assert.equal(Object.hasOwn(state.goods[0], "image"), false, "Legacy product image fields must be removed during normalization.");
  assert.equal(Object.hasOwn(state.goods[0], "picture"), false, "Legacy product picture fields must be removed during normalization.");
  const auditText = JSON.stringify(state.auditLog.find((row) => row.id === 999999));
  assert(!auditText.includes("pbkdf2:"), "Audit normalization must redact serialized password hashes.");
  assert(!auditText.includes('"password"') && !auditText.includes('"token"'), "Audit normalization must remove secret-bearing keys recursively.");
}

{
  const state = fresh();
  const actor = { type: "user", username: state.users[0].username, name: state.users[0].username };
  const goods = state.goods[0];
  const customer = state.customers[0];
  assert.throws(
    () => createMobileOrder(state, actor, { clientOrderId: "x".repeat(129), customerName: customer.name, items: [{ goodsId: goods.id, quantity: 1 }] }),
    /编号过长/,
    "Mobile orders must reject oversized client order identifiers."
  );
  assert.throws(
    () => createMobileOrder(state, actor, { clientOrderId: "too-many-lines", customerName: customer.name, items: Array.from({ length: 201 }, () => ({ goodsId: goods.id, quantity: 1 })) }),
    /最多包含 200 行/,
    "Mobile orders must reject more than 200 input rows."
  );
  assert.throws(
    () => createMobileOrder(state, actor, { clientOrderId: "too-many-units", customerName: customer.name, items: [{ goodsId: goods.id, quantity: 100001 }] }),
    (error) => error?.code === "NUMERIC_VALUE_INVALID" && /100000/.test(String(error.message || "")),
    "Mobile orders must reject per-item quantities above the business limit."
  );
  assert.throws(
    () => createMobileOrder(state, actor, { clientOrderId: "remark-too-long", customerName: customer.name, items: [{ goodsId: goods.id, quantity: 1 }], remark: "r".repeat(501) }),
    /不能超过 500/,
    "Mobile orders must reject oversized remarks."
  );
}

{
  const state = fresh();
  const currencyConfig = state.configs.find((row) => row.code === "currency_code");
  for (const key of ['orders', 'returns', 'sampleRecords', 'inventoryMoves', 'financialAdjustments']) state[key] = [];
  applyDesktopSystemRecordSaveMutation(state, {
    entity: "configs",
    id: currencyConfig.id,
    code: "currency_code",
    name: currencyConfig.name,
    value: "USD"
  });
  assert.equal(state.settings.currencyHistoryPreserved, true, "Changing currency must mark historical integer amounts for no-conversion preservation.");
  const goods = state.goods[0];
  applyDesktopGoodsSaveMutation(state, { id: goods.id, originalPrice: 150, discount: 1 });
  const updatedGoods = state.goods.find((row) => row.id === goods.id);
  assert.equal(updatedGoods.price, 150, "USD goods prices must preserve an integer amount of 150.");
  const order = createdOrder(state);
  assert.equal(order.payableAmount, 150, "USD order totals must preserve 150 end to end.");
  applyOrderPaymentMutation(state, { orderNo: order.orderNo, cashAmount: 150, time: "2025-01-10 10:05:00" });
  assert.equal(order.paymentRecords[0].cashAmount, 150, "USD collections must preserve 150.");
  assert.equal(order.paymentRecords[0].allocations.reduce((sum, row) => sum + row.paymentAmount, 0), 150,
    "USD payment allocations must sum to 150 instead of using the NGN 100-step allocator.");
  const returned = applyDesktopReturnSaveMutation(state, {
    customer: order.customer,
    sourceOrderNo: order.orderNo,
    items: [{
      goodsId: goods.id,
      sourceOrderLineId: order.items[0].lineId,
      quantity: 1,
      manualUnitPrice: 150,
      currentUnitPrice: 150
    }]
  });
  const returnRow = state.returns.find((row) => row.returnNo === returned.returnNo);
  assert.equal(returnRow.deductionAmount, 150, "USD returns must preserve 150.");
  assert.throws(() => applyDesktopSystemRecordSaveMutation(state, {
    entity: "configs",
    id: currencyConfig.id,
    code: "currency_code",
    name: currencyConfig.name,
    value: "NGN"
  }), { code: 'BUSINESS_CURRENCY_LOCKED' });
  // Explicit old-policy compatibility input, not a supported runtime change.
  state.configs.find(row => row.code === 'currency_code').value = 'NGN';
  normalizeMoneyState(state, { preserveExistingIntegers: state.settings.currencyHistoryPreserved === true });
  assert.equal(order.payableAmount, 150, "Switching from USD back to NGN must not convert or round the historical USD order.");
  fresh();
}

{
  const state = fresh();
  const repA = state.salesReps[0];
  const customerA = state.customers[0];
  const repB = { ...repA, id: 902, name: "Scoped Rep B", phone: "" };
  const customerB = { ...customerA, id: 902, name: "Scoped Customer B", salesRep: repB.name, phone: "" };
  state.salesReps.push(repB);
  state.customers.push(customerB);
  const orderA = applyDesktopOrderCreateMutation(state, {
    customer: customerA.name,
    items: [{ goodsId: state.goods[0].id, quantity: 1 }]
  });
  const orderB = applyDesktopOrderCreateMutation(state, {
    customer: customerB.name,
    items: [{ goodsId: state.goods[0].id, quantity: 1 }]
  });
  state.returns.push(
    { id: 901, returnNo: "RT-SCOPE-A", customer: customerA.name, salesRep: repA.name, date: "2026-08-01 10:00:00", items: [] },
    { id: 902, returnNo: "RT-SCOPE-B", customer: customerB.name, salesRep: repB.name, date: "2026-08-01 10:00:00", items: [] }
  );

  const permissions = ["mobileOrder", "createOrder", "orderManage", "customerManage"];
  state.roles.push(
    { id: 901, name: "Scoped User", code: "scoped_user", scope: "全部", dataScopeSalesReps: [repA.name], permissions },
    { id: 902, name: "Denied User", code: "denied_user", scope: "全部", dataScopeSalesReps: [], permissions },
    { id: 903, name: "Legacy Full User", code: "legacy_full_user", scope: "全部", permissions }
  );
  state.users.push(
    { id: 901, username: "scoped-user", password: "scope-pass", roleId: 901, status: "启用" },
    { id: 902, username: "denied-user", password: "scope-pass", roleId: 902, status: "启用" },
    { id: 903, username: "legacy-full-user", password: "scope-pass", roleId: 903, status: "启用" }
  );

  const scopedActor = loginMobileUser(state, { loginType: "user", account: "scoped-user", password: "scope-pass" });
  assert.deepEqual(scopedActor.salesRepScope, [repA.name.toLowerCase()], "An explicit representative array must override a legacy full-data scope label.");
  assert.deepEqual(customersForActor(state, scopedActor).map((row) => row.name), [customerA.name], "Scoped mobile customer lists must exclude unauthorized representatives.");
  const scopedOrders = ordersForActor(state, scopedActor);
  assert(scopedOrders.some((row) => row.orderNo === orderA.orderNo), "Scoped mobile order lists must include authorized records.");
  assert(!scopedOrders.some((row) => row.orderNo === orderB.orderNo), "Scoped mobile order lists must exclude unauthorized representatives.");
  const scopedReturns = returnsForActor(state, scopedActor);
  assert(scopedReturns.some((row) => row.returnNo === "RT-SCOPE-A"), "Scoped mobile return lists must include authorized records.");
  assert(!scopedReturns.some((row) => row.returnNo === "RT-SCOPE-B"), "Scoped mobile return lists must exclude unauthorized representatives.");
  assert.throws(
    () => createMobileOrder(state, scopedActor, { clientOrderId: "scope-create-denied", customerName: customerB.name, items: [{ goodsId: state.goods[0].id, quantity: 1 }] }),
    /没有给该客户下单的权限/,
    "Scoped mobile users must not create orders for an unauthorized representative."
  );

  const deniedActor = loginMobileUser(state, { loginType: "user", account: "denied-user", password: "scope-pass" });
  assert.deepEqual(deniedActor.salesRepScope, [], "An explicit empty representative scope must deny all representatives.");
  assert.equal(customersForActor(state, deniedActor).length, 0, "An empty mobile scope must return no customers.");
  assert.equal(ordersForActor(state, deniedActor).length, 0, "An empty mobile scope must return no orders.");
  assert.equal(returnsForActor(state, deniedActor).length, 0, "An empty mobile scope must return no returns.");

  const legacyFullActor = loginMobileUser(state, { loginType: "user", account: "legacy-full-user", password: "scope-pass" });
  assert.equal(legacyFullActor.salesRepScope, null, "A legacy full-data role without an explicit representative array must remain unrestricted.");
  assert.equal(customersForActor(state, legacyFullActor).length, 2, "A legacy full-data role must retain all customer access.");
  assert.equal(loginMobileUser(state, { loginType: "user", account: "admin", password: "admin123" }).salesRepScope, null, "The protected administrator must remain unrestricted.");
  assert(orderB.orderNo, "The out-of-scope order fixture must be created.");
}

{
  const state = fresh();
  assert.throws(
    () => applyDesktopSalesRepSaveMutation(state, { name: "Missing Rate Rep" }),
    /提成比例/,
    "Sales representative saves must explicitly provide a commission rate."
  );
  const zeroRate = applyDesktopSalesRepSaveMutation(state, { name: "Zero Rate Rep", commissionRate: 0 });
  assert.equal(zeroRate.row.commissionRate, 0, "An explicit 0% sales commission must remain valid.");
  assert.throws(
    () => applyDesktopSalesRepSaveMutation(state, { name: "Negative Rate Rep", commissionRate: -0.01 }),
    /0% 到 100%/,
    "Negative sales commission rates must be rejected."
  );
  assert.throws(
    () => applyDesktopSalesRepSaveMutation(state, { name: "Excess Rate Rep", commissionRate: 1.01 }),
    /0% 到 100%/,
    "Sales commission rates above 100% must be rejected."
  );
  const repResult = applyDesktopSalesRepSaveMutation(state, { name: "Default Mobile Rep", commissionRate: 0.05 });
  assert.equal(repResult.row.mobileEnabled, true, "New sales representatives should default to mobile login enabled.");
  assert(verifyPassword("123456", repResult.row.mobilePasswordHash), "New sales representatives should receive mobile password 123456.");

  const customerResult = applyDesktopCustomerSaveMutation(state, {
    name: "Default Mobile Customer",
    salesRep: repResult.row.name
  });
  assert.equal(customerResult.row.mobileEnabled, true, "New customers should default to mobile login enabled.");
  assert(verifyPassword("123456", customerResult.row.mobilePasswordHash), "New customers should receive mobile password 123456.");
}

{
  const state = fresh();
  const before = structuredClone(state);
  assert.throws(
    () => createdOrder(state, { unitPrice: -100 }),
    { code: "ORDER_PRICE_OVERRIDE_FORBIDDEN" },
    "Renderer-supplied prices must be rejected without an administrator pricing preview."
  );
  assert.deepEqual(state, before, "Rejected price overrides must not change orders, stock, counters or audit rows.");
  const order = createdOrder(state);
  assert.equal(order.items[0].unitPrice, state.goods[0].price, "New order price must come from the trusted goods snapshot.");
}

{
  const state = fresh();
  const order = createdOrder(state);
  assert.throws(
    () => applyOrderPaymentMutation(state, { orderNo: order.orderNo, cashAmount: order.payableAmount + 100 }),
    /不能超过/,
    "Overpayment must be rejected instead of silently truncated."
  );
}

{
  const state = fresh();
  const order = createdOrder(state);
  const customerRate = Number(order.customerCommissionRate);
  const salesRate = Number(order.salesCommissionRate);
  state.settings.customerCommissionRate = customerRate + 0.01;
  const rep = state.salesReps.find((row) => String(row.name || "").trim().toLowerCase() === String(order.salesRep || "").trim().toLowerCase());
  if (rep) rep.commissionRate = salesRate + 0.02;
  const firstAmount = roundMoney(order.payableAmount / 2);
  applyOrderPaymentMutation(state, { orderNo: order.orderNo, cashAmount: firstAmount, time: "2025-01-10 10:05:00" });
  state.settings.customerCommissionRate = customerRate + 0.03;
  if (rep) rep.commissionRate = salesRate + 0.04;
  applyOrderPaymentMutation(state, { orderNo: order.orderNo, cashAmount: order.arrearsAmount, time: "2025-01-11 10:05:00" });
  assert(order.paymentRecords.every((record) => Number(record.customerCommissionRate) === customerRate), "同一订单的分次付款必须沿用订单创建时的客户佣金比例。");
  assert(order.paymentRecords.every((record) => Number(record.salesCommissionRate) === salesRate), "同一订单的分次付款必须沿用订单创建时的业务员提成比例。");
}

{
  const state = fresh();
  const order = createdOrder(state);
  applyOrderPaymentMutation(state, { orderNo: order.orderNo, cashAmount: 100, time: "2025-01-10 10:05:00" });
  assert.throws(
    () => applyDesktopOrderSaveMutation(state, {
      id: order.id,
      customer: order.customer,
      salesRep: order.salesRep,
      items: [{ ...order.items[0], quantity: 2, amount: order.items[0].unitPrice * 2 }]
    }),
    /不能修改/,
    "Posted orders must not allow item or amount changes."
  );
}

{
  const state = fresh();
  const goods = state.goods[0];
  const customer = state.customers[0];
  assert.throws(
    () => applyDesktopReturnSaveMutation(state, {
      customer: customer.name,
      priceOverrideReason: "invalid test",
      items: [{ goodsId: goods.id, quantity: 1, manualUnitPrice: -100, currentUnitPrice: goods.price, priceOverrideReason: "invalid test" }]
    }),
    /大于或等于 0/,
    "Unlinked returns must reject negative manual prices."
  );
}

{
  const state = fresh();
  const goods = state.goods[0];
  const customer = state.customers[0];
  state.orders = [{
    id: 1,
    orderNo: "SO-LINK",
    customer: customer.name,
    payableAmount: goods.price * 2,
    paidAmount: goods.price * 2,
    collectionProcessed: true,
    paymentRecords: [{ time: "2025-01-10 10:00:00", amount: goods.price * 2, cashAmount: goods.price * 2, recordedAction: true }],
    items: [{ lineId: "SO-LINK:1", goodsId: goods.id, itemName: goods.name, size: goods.size, color: goods.color, quantity: 2, unitPrice: goods.price, amount: goods.price * 2 }]
  }];
  state.returns = [{
    id: 1,
    returnNo: "RT-LINK",
    sourceOrderNo: "SO-LINK",
    customer: customer.name,
    associationPending: true,
    items: [{ goodsId: goods.id, itemName: goods.name, size: goods.size, color: goods.color, quantity: 5, unitPrice: goods.price, amount: goods.price * 5, associationStatus: "pending-confirmation" }]
  }];
  assert.throws(
    () => applyDesktopReturnAssociationConfirmMutation(state, { returnId: 1, items: [{ itemIndex: 0, sourceOrderLineId: "SO-LINK:1" }] }),
    (error) => error?.status === 409,
    "Historical association confirmation must enforce cumulative source-line quantity."
  );
}

{
  const state = fresh();
  const customer = state.customers[0];
  customer.commissionBalance = 0;
  customer.commissionRecoveryBalance = 0;
  customer.commissionSettlements = [];
  const order = createdOrder(state);
  applyOrderPaymentMutation(state, { orderNo: order.orderNo, cashAmount: order.payableAmount, time: "2025-01-10 10:05:00" });
  const earned = Math.round((order.payableAmount * 0.05) / 100) * 100;
  customer.commissionSettlements = [{ period: "2025-01", settledAt: "2025-02-01 10:00:00", amount: earned }];
  applyDesktopOrderDeleteMutation(state, { orderNo: order.orderNo, reason: "test", deletedAt: "2025-02-02 10:00:00" });
  applyDesktopCommissionSettleMutation(state, { customerId: customer.id, period: "2025-02", targetType: "account", amount: 400, settledAt: "2025-03-01 10:00:00" });
  applyDesktopOrderRestoreMutation(state, { orderNo: order.orderNo, reason: "test restore", restoredAt: "2025-03-02 10:00:00" });
  assert.equal(customer.commissionBalance, 400, "Previously withheld recovery must be re-credited when the deleted order is restored.");
  assert.equal(customer.commissionRecoveryBalance, 0, "Restoring the source order must clear its outstanding recovery debt.");
}

{
  const state = fresh();
  const order = createdOrder(state);
  applyOrderPaymentMutation(state, { orderNo: order.orderNo, cashAmount: order.payableAmount, time: "2025-01-10 10:05:00" });
  applyDesktopOrderDeleteMutation(state, { orderNo: order.orderNo, reason: "test", deletedAt: "2025-02-02 10:00:00" });
  const before = order.paymentRecords.length;
  applyMobileDefaults(state);
  assert.equal(order.paymentRecords.length, before, "Lifecycle reversals must not trigger a duplicate legacy payment record.");
  applyDesktopOrderRestoreMutation(state, { orderNo: order.orderNo, reason: "test restore", restoredAt: "2025-03-02 10:00:00" });
  const afterRestore = order.paymentRecords.length;
  applyMobileDefaults(state);
  assert.equal(order.paymentRecords.length, afterRestore, "Lifecycle restorations must not trigger a duplicate legacy payment record.");
}

{
  const state = fresh();
  const goods = state.goods[0];
  const customer = state.customers[0];
  assert.throws(
    () => applyDesktopOrderCreateMutation(state, { customer: customer.name, items: [{ goodsId: goods.id, quantity: 0.5 }] }),
    /整数/,
    "Desktop orders must reject fractional quantities."
  );
  assert.throws(
    () => applyDesktopReturnSaveMutation(state, {
      customer: customer.name,
      priceOverrideReason: "fractional test",
      items: [{ goodsId: goods.id, quantity: 0.5, manualUnitPrice: goods.price, currentUnitPrice: goods.price }]
    }),
    /整数/,
    "Desktop returns must reject fractional quantities."
  );
  assert.throws(
    () => applyDesktopSampleSaveMutation(state, {
      customer: customer.name,
      salesRep: customer.salesRep,
      owner: "audit",
      items: [{ goodsId: goods.id, quantity: 0.5 }]
    }),
    /整数/,
    "Desktop sample records must reject fractional quantities."
  );
  assert.throws(
    () => applyDesktopInventorySaveMutation(state, {
      owner: "audit",
      isRestock: true,
      asDraft: false,
      items: [{ goodsId: goods.id, quantity: 0.5 }]
    }),
    /整数/,
    "Desktop inventory records must reject fractional quantities."
  );
  assert.throws(
    () => applyDesktopOrderCreateMutation(state, { customer: customer.name, items: [{ goodsId: goods.id, quantity: -1 }] }),
    (error) => error?.code === "NUMERIC_VALUE_INVALID" && /1/.test(String(error.message || "")),
    "Desktop orders must reject negative quantities."
  );
  assert.throws(
    () => applyDesktopOrderCreateMutation(state, { customer: customer.name, items: [{ goodsId: goods.id, quantity: 1000001 }] }),
    (error) => error?.code === "NUMERIC_VALUE_INVALID" && /1000000/.test(String(error.message || "")),
    "Desktop orders must reject quantities above 1,000,000."
  );
}

{
  const state = JSON.parse(JSON.stringify(seed));
  delete state.customers[0].mobileEnabled;
  delete state.customers[0].mobilePasswordHash;
  delete state.salesReps[0].mobileEnabled;
  delete state.salesReps[0].mobilePasswordHash;
  const changed = applyMobileDefaults(state);
  assert(changed, "Legacy records without mobile fields should receive the business defaults.");
  assert.equal(state.customers[0].mobileEnabled, true, "Customers should be mobile-enabled by default.");
  assert(verifyPassword("123456", state.customers[0].mobilePasswordHash), "The default customer mobile password should be 123456.");
  assert.equal(state.salesReps[0].mobileEnabled, true, "Sales representatives should be mobile-enabled by default.");
  assert(verifyPassword("123456", state.salesReps[0].mobilePasswordHash), "The default sales representative mobile password should be 123456.");

  state.customers[0].mobileEnabled = false;
  state.salesReps[0].mobileEnabled = false;
  applyMobileDefaults(state);
  assert.equal(state.customers[0].mobileEnabled, false, "An explicitly disabled customer account must stay disabled.");
  assert.equal(state.salesReps[0].mobileEnabled, false, "An explicitly disabled sales representative account must stay disabled.");
}

{
  const state = fresh();
  state.goodsCategories = [
    { id: 9201, parentId: 0, name: "Second Category", priority: 2 },
    { id: 9202, parentId: 0, name: "First Category", priority: 1 }
  ];
  state.dictionaries = [{
    id: 9201,
    name: "Colors",
    code: "wig_color",
    items: [
      { id: 1, name: "NATURE", code: "NATURE", priority: 1 },
      { id: 2, name: "1B", code: "1B", priority: 2 }
    ]
  }];
  state.goods = [
    { id: 9301, categoryId: 9201, name: "Second", color: "NATURE", size: "10", price: 100, discount: 1, stock: 10, status: "active" },
    { id: 9302, categoryId: 9202, name: "First", color: "1B", size: "12", price: 100, discount: 1, stock: 10, status: "active" },
    { id: 9303, categoryId: 9202, name: "First", color: "NATURE", size: "12", price: 100, discount: 1, stock: 10, status: "active" },
    { id: 9304, categoryId: 9202, name: "First", color: "NATURE", size: "10", price: 100, discount: 1, stock: 10, status: "active" }
  ];
  const result = applyDesktopOrderCreateMutation(state, {
    customer: state.customers[0].name,
    items: [9301, 9302, 9303, 9304].map((goodsId) => ({ goodsId, quantity: 1 }))
  });
  const order = state.orders.find((row) => row.orderNo === result.orderNo);
  const expectedIds = [9304, 9303, 9302, 9301];
  assert.deepEqual(order.items.map((item) => item.goodsId), expectedIds, "Saved order items must follow category, color-dictionary, and size priority instead of entry order.");
  order.items.reverse();
  assert.deepEqual(orderDetail(order, state).items.map((item) => item.goodsId), expectedIds, "Order detail must normalize historical item order using the goods-maintenance sorting rule.");
}

{
  const state = fresh();
  const result = applyDesktopUserResetPasswordMutation(state, { id: state.users[0].id, actor: "audit" });
  assert.equal(result.temporaryPassword.length, 12, "Password reset should issue a strong random temporary password.");
  assert.notEqual(result.temporaryPassword, "123456", "Password reset must not use the public default password.");
  assert(verifyPassword(result.temporaryPassword, state.users[0].password), "The returned temporary password must match the stored hash.");
  assert.equal(state.users[0].mustChangePassword, true, "A reset password must force a password change on first login.");
  applyDesktopUserChangePasswordMutation(state, {
    actorId: state.users[0].id,
    actorUsername: state.users[0].username,
    currentUser: { id: state.users[0].id, username: state.users[0].username },
    newPassword: "changed-password-2026"
  });
  assert.equal(state.users[0].mustChangePassword, false, "Changing the temporary password must clear the forced-change state.");
  assert(verifyPassword("changed-password-2026", state.users[0].password), "The forced password change must persist the new hash.");
  assert(!verifyPassword(result.temporaryPassword, state.users[0].password), "The temporary password must stop working after the forced change.");
}

{
  const state = fresh();
  state.auditLog = Array.from({ length: 1005 }, (_, index) => ({ id: index + 1, action: `old-${index + 1}` }));
  applyDesktopRateSettingMutation(state, { key: "customerCommissionRate", value: 0.06, actor: "audit" });
  assert.equal(state.auditLog.length, 1006, "Audit history must not be truncated after 1,000 records.");
  assert.equal(state.auditLog.at(-1).id, 1005, "The oldest audit history must remain available.");
}

console.log("BUSINESS_INVARIANTS_TEST_PASS");
