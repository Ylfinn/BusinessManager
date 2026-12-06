const fs = require("fs");
const path = require("path");
const Module = require("module");
const { uniqueTestDir, removeDir } = require("./test-paths");

const cwd = path.resolve(__dirname, "..");
const testUserData = uniqueTestDir("test-save-boundary-store");
removeDir(testUserData);
fs.mkdirSync(testUserData, { recursive: true });
process.env.BUSINESS_MANAGER_USER_DATA = testUserData;
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "";
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = "1";

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: {
        getPath() {
          return testUserData;
        }
      }
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

function assert(condition, message, detail = null) {
  if (condition) return;
  const suffix = detail ? ` ${JSON.stringify(detail)}` : "";
  throw new Error(`${message}${suffix}`);
}

function read(file) {
  return fs.readFileSync(path.join(cwd, file), "utf8");
}

function indexOfOrThrow(source, needle) {
  const index = source.indexOf(needle);
  assert(index >= 0, `Missing source marker: ${needle}`);
  return index;
}

function text(value) {
  return String(value ?? "").trim();
}

function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function findByName(rows, name) {
  return (rows || []).find((row) => text(row.name) === text(name));
}

(async () => {
  try {
    const mainJs = read("src/main.js");
    const storeJs = read("src/store.js");
    const mutationScopeJs = read("src/store/mutations/action-scope.js");
    assert(mainJs.includes("const FULL_STATE_SAVE_ACTIONS = new Set([]);"), "Production full-state save allow-list should be empty.");
    assert(mainJs.includes("throw new Error(`动作 ${action} 不允许全量保存应用数据，请使用 db:mutate。`);"), "Full-state saves should be rejected by default.");
    assert(mainJs.includes('const { mutationDescriptor } = require("./mutation-descriptors")'), "Main process should use the shared mutation descriptor table.");
    assert(mainJs.includes("mutateActionInDatabase(action, trustedPayload)"), "Main process should route trusted generic actions through SQL mutations.");
    assert(indexOfOrThrow(mainJs, 'if (mutationDescriptor(action)?.execution === "sql")') >= 0, "Generic SQL mutation branch should be driven by shared descriptors.");
    assert(!mainJs.includes("const result = applyDesktopOrderSaveMutation(currentState"), "Unreachable legacy currentState mutation branches should be removed.");
    assert(storeJs.includes("async function mutateActionInDatabase(actionValue, payload = {})"), "Store should expose a generic SQL transaction mutation runner.");
    assert(storeJs.includes("BEGIN IMMEDIATE TRANSACTION"), "SQL mutation runner should use an immediate transaction.");
    assert(storeJs.includes("syncScopedRelationalState(") && storeJs.includes("historyHighWaterMarks"), "SQL mutation runner should sync relational tables and append-only history inside the transaction.");
    assert(storeJs.includes('require("./store/mutations/action-scope")') && mutationScopeJs.includes("function actionMutationScope(action, payload = {})"), "Generic SQL mutation runner should load per-action mutation scopes from the mutation module.");
    assert(storeJs.includes("readScopedStateFromRelationalDb(sqlite.db, scope)"), "Generic SQL mutation runner should load scoped relational state instead of always loading every table.");
    assert(storeJs.includes("syncScopedRelationalState(") && storeJs.includes("appendOnlyHistoryHighWaterMarks(sqlite.db)"), "Generic SQL mutation runner should sync only the touched relational groups before rebuilding the compatibility snapshot.");
    assert(!mainJs.includes("scheduleCompatibilitySnapshotRefresh") && !mainJs.includes("saveCompatibilitySnapshot(currentState)"), "Ordinary mutations must not schedule a full compatibility snapshot rewrite on the main process.");

    const {
      loadState,
      saveState,
      mutateActionInDatabase,
      mutateDesktopOrderCreateInDatabase,
      mutateDesktopOrderSaveInDatabase,
      mutateOrderPaymentInDatabase,
      mutateDesktopOrderDeleteInDatabase,
      mutateDesktopOrderRestoreInDatabase,
      queryDatabaseList,
      previewBusinessNo
    } = require("../src/store");

    const initial = await loadState(true); // Legacy compatibility save contract; V2 full saves remain forbidden.
    await saveState(initial);
    let state = await loadState();
    const initialRevisionlessOrderCount = state.orders.length;

    const invalidDate = "2098-12-30 10:00:00";
    const invalidBefore = {
      orderCount: state.orders.length,
      auditCount: state.auditLog.length,
      stockHistoryCount: state.stockHistory.length,
      stock: state.goods[0].stock,
      nextBusinessNo: (await previewBusinessNo({ prefix: "SO", date: invalidDate })).businessNo
    };
    let invalidNumericError = null;
    try {
      await mutateDesktopOrderCreateInDatabase({
        customer: state.customers[0].name,
        date: invalidDate,
        items: [{ goodsId: state.goods[0].id, quantity: 1, unitPrice: NaN }]
      });
    } catch (error) { invalidNumericError = error; }
    assert(invalidNumericError?.code === "NUMERIC_VALUE_INVALID", "Explicit NaN must be rejected at the transaction boundary.", invalidNumericError);
    state = await loadState();
    assert(state.orders.length === invalidBefore.orderCount
      && state.auditLog.length === invalidBefore.auditCount
      && state.stockHistory.length === invalidBefore.stockHistoryCount
      && state.goods[0].stock === invalidBefore.stock
      && (await previewBusinessNo({ prefix: "SO", date: invalidDate })).businessNo === invalidBefore.nextBusinessNo,
    "Rejected numeric mutations must leave orders, stock, audit rows, and business numbers unchanged.");

    const exhaustedDate = "2098-12-31 10:00:00";
    state.settings.businessNoCounters ||= {};
    state.settings.businessNoCounters.SO ||= {};
    state.settings.businessNoCounters.SO["2098-12-31"] = 99999;
    state.settings.businessNoCounters["SO:20981231"] = 99999;
    await saveState(state);
    const exhaustedBefore = await loadState();
    let exhaustedError = null;
    try {
      await mutateDesktopOrderCreateInDatabase({
        customer: exhaustedBefore.customers[0].name,
        date: exhaustedDate,
        items: [{ goodsId: exhaustedBefore.goods[0].id, quantity: 1 }]
      });
    } catch (error) { exhaustedError = error; }
    assert(exhaustedError?.code === "BUSINESS_NUMBER_SEQUENCE_EXHAUSTED", "The 99,999 daily limit must reject the entire transaction.", exhaustedError);
    const exhaustedAfter = await loadState();
    assert(exhaustedAfter.orders.length === exhaustedBefore.orders.length
      && exhaustedAfter.auditLog.length === exhaustedBefore.auditLog.length
      && exhaustedAfter.stockHistory.length === exhaustedBefore.stockHistory.length
      && exhaustedAfter.goods[0].stock === exhaustedBefore.goods[0].stock,
    "Business-number exhaustion must roll back every order side effect.");

    const columnResult = await mutateActionInDatabase("desktop-column-visibility", {
      moduleId: "orderManage",
      columns: ["id"],
      actor: "boundary_user"
    });
    assert(columnResult.source === "sqlite", "Column visibility mutation should use SQLite.", columnResult);
    state = await loadState();
    assert((state.settings.columnVisibility?.orderManage || []).includes("id"), "Column visibility mutation should persist settings.");
    assert(state.orders.length === initialRevisionlessOrderCount, "Settings mutation should not drop or duplicate orders.");

    const salesRepName = state.salesReps?.[0]?.name || "";
    const customerResult = await mutateActionInDatabase("desktop-customer-save", {
      name: "Boundary Customer",
      phone: "0800",
      address: "Boundary",
      salesRep: salesRepName,
      mobileEnabled: true,
      mobilePasswordHash: "pbkdf2:sha256:100000:business-manager-mobile-default-v1:bb62af64a9f2b9ec70282bff9c883d140ba31718d592dee090298fffe6c6c255",
      actor: "boundary_user",
      moduleId: "customerManage"
    });
    assert(customerResult.source === "sqlite", "Customer mutation should use SQLite.", customerResult);
    state = await loadState();
    assert(Boolean(findByName(state.customers, "Boundary Customer")), "Customer SQL mutation should insert the customer.");
    assert((state.auditLog || []).some((row) => row.entityType === "customers" && row.entityNo === "Boundary Customer"), "Customer mutation should write audit log.");

    const balanceBeforeRetiredSettlement = number(findByName(state.customers, "Boundary Customer")?.commissionBalance);
    let retiredSettlementError = null;
    try {
      await mutateActionInDatabase("desktop-commission-settle", {
        customerName: "Boundary Customer",
        period: "2099-12",
        targetType: "account",
        amount: 100,
        actor: "boundary_user"
      });
    } catch (error) { retiredSettlementError = error; }
    assert(retiredSettlementError && /不支持的数据库写入动作/.test(retiredSettlementError.message),
      "Legacy one-step commission settlement must not remain a second authoritative write path.", retiredSettlementError);
    state = await loadState();
    assert(number(findByName(state.customers, "Boundary Customer")?.commissionBalance) === balanceBeforeRetiredSettlement,
      "Rejected legacy commission settlement must not change the customer balance.");

    const sourceGoods = state.goods?.[0] || {};
    const nextOriginalPrice = number(sourceGoods.originalPrice || sourceGoods.price || 100) + 1000;
    const goodsResult = await mutateActionInDatabase("desktop-goods-save", {
      ...sourceGoods,
      originalPrice: nextOriginalPrice,
      price: nextOriginalPrice,
      actor: "boundary_user",
      moduleId: "goodsManage"
    });
    assert(goodsResult.source === "sqlite", "Goods mutation should use SQLite.", goodsResult);
    assert((goodsResult.goodsIds || goodsResult.ids || []).includes(number(sourceGoods.id)), "Goods mutation should return changed goods id.", goodsResult);
    assert((goodsResult.priceHistoryIds || []).length >= 1, "Goods price update should return price history ids.", goodsResult);
    state = await loadState();
    const changedGoods = state.goods.find((row) => number(row.id) === number(sourceGoods.id));
    assert(number(changedGoods?.originalPrice || changedGoods?.price) === nextOriginalPrice, "Goods mutation should persist updated price.");

    const mutationFingerprint = (snapshot = {}) => JSON.stringify({
      orders: snapshot.orders || [],
      returns: snapshot.returns || [],
      sampleRecords: snapshot.sampleRecords || [],
      inventoryMoves: snapshot.inventoryMoves || [],
      goods: (snapshot.goods || []).map((row) => ({ id: row.id, stock: row.stock })),
      customers: (snapshot.customers || []).map((row) => ({ id: row.id, returnBalance: row.returnBalance, commissionBalance: row.commissionBalance })),
      financialAdjustments: snapshot.financialAdjustments || [],
      stockHistory: snapshot.stockHistory || [],
      auditLog: snapshot.auditLog || []
    });
    const expectAtomicRejection = async (operation, label, matcher = /BUSINESS_RECORD_IDENTITY_CONFLICT|不一致|拒绝/) => {
      const before = mutationFingerprint(await loadState());
      let error = null;
      try { await operation(); } catch (caught) { error = caught; }
      const errorText = error ? `${error.code || ""} ${error.message || error}`.trim() : "";
      assert(error && matcher.test(errorText), `${label} should return an explicit business error.`, errorText);
      const after = mutationFingerprint(await loadState());
      assert(after === before, `${label} must roll back business rows, stock, funds, summaries and audit history.`);
      return error;
    };

    const identityOrderA = (await mutateDesktopOrderCreateInDatabase({
      customer: "Boundary Customer",
      salesRep: salesRepName,
      date: "2098-10-01 10:00:00",
      items: [{ goodsId: changedGoods.id, quantity: 1 }],
      actor: "boundary_user"
    })).order;
    const identityOrderB = (await mutateDesktopOrderCreateInDatabase({
      customer: "Boundary Customer",
      salesRep: salesRepName,
      date: "2098-10-01 10:01:00",
      items: [{ goodsId: changedGoods.id, quantity: 1 }],
      actor: "boundary_user"
    })).order;
    const identityConflict = { id: identityOrderA.id, orderNo: identityOrderB.orderNo };
    const orderIdentityError = await expectAtomicRejection(
      () => mutateDesktopOrderSaveInDatabase({
        ...identityConflict,
        customer: identityOrderA.customer,
        salesRep: identityOrderA.salesRep,
        items: identityOrderA.items,
        remark: "must not save"
      }),
      "Conflicting order save"
    );
    assert(orderIdentityError.code === "BUSINESS_RECORD_IDENTITY_CONFLICT" && orderIdentityError.status === 409,
      "Direct SQLite order saves should identify conflicting record identities.", orderIdentityError);
    await expectAtomicRejection(
      () => mutateDesktopOrderDeleteInDatabase({ ...identityConflict, reason: "must not delete", actor: "boundary_user" }),
      "Conflicting order delete"
    );
    await mutateDesktopOrderDeleteInDatabase({ id: identityOrderA.id, orderNo: identityOrderA.orderNo, reason: "identity restore setup", actor: "boundary_user" });
    await mutateDesktopOrderDeleteInDatabase({ id: identityOrderB.id, orderNo: identityOrderB.orderNo, reason: "identity restore setup", actor: "boundary_user" });
    await expectAtomicRejection(
      () => mutateDesktopOrderRestoreInDatabase({ ...identityConflict, reason: "must not restore", actor: "boundary_user" }),
      "Conflicting order restore"
    );
    await mutateDesktopOrderRestoreInDatabase({ id: identityOrderA.id, orderNo: identityOrderA.orderNo, reason: "identity restore", actor: "boundary_user" });
    await mutateDesktopOrderRestoreInDatabase({ id: identityOrderB.id, orderNo: identityOrderB.orderNo, reason: "identity restore", actor: "boundary_user" });

    const unpaidRemark = await mutateDesktopOrderSaveInDatabase({
      id: identityOrderA.id,
      orderNo: identityOrderA.orderNo,
      customer: identityOrderA.customer,
      salesRep: identityOrderA.salesRep,
      items: identityOrderA.items,
      remark: "unpaid remark edited",
      actor: "boundary_user"
    });
    assert(unpaidRemark.order.remark === "unpaid remark edited", "Unpaid orders must persist remark edits.", unpaidRemark);
    const paymentWindowStart = Date.now();
    await mutateOrderPaymentInDatabase({
      orderNo: identityOrderA.orderNo,
      time: "1900-01-01 00:00:00",
      source: "trusted-time-past",
      method: "转账",
      parts: { cashAmount: 100 }
    });
    await mutateOrderPaymentInDatabase({
      orderNo: identityOrderA.orderNo,
      time: "2099-12-31 23:59:59",
      source: "trusted-time-future",
      method: "转账",
      parts: { cashAmount: 100 }
    });
    const paymentWindowEnd = Date.now();
    state = await loadState();
    const timeCheckedOrder = state.orders.find((row) => text(row.orderNo) === text(identityOrderA.orderNo));
    const trustedRecords = (timeCheckedOrder.paymentRecords || []).filter((row) => ["trusted-time-past", "trusted-time-future"].includes(row.source));
    assert(trustedRecords.length === 2, "Both forged-time payment attempts should create one trusted payment record.", trustedRecords);
    assert(trustedRecords.every((row) => {
      const timestamp = new Date(String(row.time).replace(" ", "T")).getTime();
      return timestamp >= paymentWindowStart - 2000 && timestamp <= paymentWindowEnd + 2000;
    }), "Past and future renderer payment times must be replaced by the transaction's trusted current time.", trustedRecords);
    const paidRemark = await mutateDesktopOrderSaveInDatabase({
      id: timeCheckedOrder.id,
      orderNo: timeCheckedOrder.orderNo,
      customer: timeCheckedOrder.customer,
      salesRep: timeCheckedOrder.salesRep,
      items: timeCheckedOrder.items,
      remark: "paid remark edited",
      actor: "boundary_user"
    });
    assert(paidRemark.order.remark === "paid remark edited", "Paid orders must allow remark-only edits.", paidRemark);
    await expectAtomicRejection(
      () => mutateDesktopOrderSaveInDatabase({
        id: timeCheckedOrder.id,
        orderNo: timeCheckedOrder.orderNo,
        customer: timeCheckedOrder.customer,
        salesRep: timeCheckedOrder.salesRep,
        items: timeCheckedOrder.items.map((item, index) => index === 0 ? { ...item, quantity: number(item.quantity) + 1 } : item),
        remark: "paid remark plus forbidden quantity change",
        actor: "boundary_user"
      }),
      "Paid order non-remark edit",
      /不能修改|拒绝/
    );
    const returnPayload = {
      customer: "Boundary Customer",
      salesRep: salesRepName,
      items: [{ goodsId: changedGoods.id, quantity: 1, currentUnitPrice: nextOriginalPrice, manualUnitPrice: nextOriginalPrice }],
      priceOverrideReason: "无原单退货身份一致性对照",
      actor: "boundary_user"
    };
    const identityReturnA = (await mutateActionInDatabase("desktop-return-save", returnPayload)).row;
    const identityReturnB = (await mutateActionInDatabase("desktop-return-save", returnPayload)).row;
    await expectAtomicRejection(
      () => mutateActionInDatabase("desktop-return-save", { ...returnPayload, id: identityReturnA.id, returnNo: identityReturnB.returnNo }),
      "Conflicting return save"
    );
    await expectAtomicRejection(
      () => mutateActionInDatabase("desktop-return-delete", { id: identityReturnA.id, returnNo: identityReturnB.returnNo, actor: "boundary_user" }),
      "Conflicting return delete"
    );
    await expectAtomicRejection(
      () => mutateActionInDatabase("desktop-return-association-confirm", {
        confirmations: [{ returnId: identityReturnA.id, returnNo: identityReturnB.returnNo, items: [] }],
        actor: "boundary_user"
      }),
      "Conflicting return association confirmation"
    );

    const samplePayload = {
      customer: "Boundary Customer",
      salesRep: salesRepName,
      owner: "boundary_user",
      items: [{ goodsId: changedGoods.id, quantity: 1 }],
      actor: "boundary_user"
    };
    const identitySampleA = (await mutateActionInDatabase("desktop-sample-save", samplePayload)).row;
    const identitySampleB = (await mutateActionInDatabase("desktop-sample-save", samplePayload)).row;
    await expectAtomicRejection(
      () => mutateActionInDatabase("desktop-sample-save", { ...samplePayload, id: identitySampleA.id, sampleNo: identitySampleB.sampleNo }),
      "Conflicting sample save"
    );
    await expectAtomicRejection(
      () => mutateActionInDatabase("desktop-sample-delete", { id: identitySampleA.id, sampleNo: identitySampleB.sampleNo, actor: "boundary_user" }),
      "Conflicting sample delete"
    );

    const inventoryDraftPayload = {
      owner: "boundary_user",
      isRestock: true,
      asDraft: true,
      items: [{ goodsId: changedGoods.id, quantity: 1 }],
      actor: "boundary_user"
    };
    const identityInventoryA = (await mutateActionInDatabase("desktop-inventory-save", inventoryDraftPayload)).row;
    const identityInventoryB = (await mutateActionInDatabase("desktop-inventory-save", inventoryDraftPayload)).row;
    const inventoryConflict = { id: identityInventoryA.id, orderNo: identityInventoryB.orderNo };
    await expectAtomicRejection(
      () => mutateActionInDatabase("desktop-inventory-save", { ...inventoryDraftPayload, ...inventoryConflict }),
      "Conflicting inventory save"
    );
    await expectAtomicRejection(
      () => mutateActionInDatabase("desktop-inventory-submit", { ...inventoryConflict, owner: "boundary_user", actor: "boundary_user" }),
      "Conflicting inventory submit"
    );
    await expectAtomicRejection(
      () => mutateActionInDatabase("desktop-inventory-delete", { ...inventoryConflict, actor: "boundary_user" }),
      "Conflicting inventory delete"
    );

    await expectAtomicRejection(
      () => mutateActionInDatabase("desktop-inventory-save", {
        owner: "boundary_user",
        isRestock: true,
        asDraft: false,
        items: [{ goodsId: changedGoods.id, quantity: -1 }],
        actor: "boundary_user"
      }),
      "Negative restock",
      /补货数量必须是正整数|NUMERIC_VALUE_INVALID/
    );
    const adjustmentStockBefore = number((await loadState()).goods.find((row) => number(row.id) === number(changedGoods.id))?.stock);
    const negativeAdjustment = await mutateActionInDatabase("desktop-inventory-save", {
      owner: "boundary_user",
      isRestock: false,
      asDraft: false,
      items: [{ goodsId: changedGoods.id, quantity: -1 }],
      actor: "boundary_user",
      remark: "negative inventory adjustment acceptance"
    });
    state = await loadState();
    const adjustmentStockAfter = number(state.goods.find((row) => number(row.id) === number(changedGoods.id))?.stock);
    assert(negativeAdjustment.submitted === true && adjustmentStockAfter === adjustmentStockBefore - 1,
      "Explicit inventory adjustments must retain valid negative quantities and decrement stock exactly once.", negativeAdjustment);

    const linkedOrderResult = await mutateDesktopOrderCreateInDatabase({
      customer: "Boundary Customer",
      salesRep: salesRepName,
      date: "2098-11-30 10:00:00",
      items: [{ goodsId: changedGoods.id, quantity: 2 }],
      actor: "boundary_user"
    });
    const linkedOrder = linkedOrderResult.order;
    const linkedLine = linkedOrder.items[0];
    const linkedState = await loadState();
    const linkedReturn = {
      id: Math.max(0, ...(linkedState.returns || []).map((row) => number(row.id))) + 1,
      returnNo: `RT-LINKED-${Date.now()}`,
      date: "2098-11-30",
      customer: linkedOrder.customer,
      salesRep: linkedOrder.salesRep,
      sourceOrderNo: linkedOrder.orderNo,
      quantity: 1,
      deductionAmount: number(linkedLine.unitPrice),
      stockReturned: false,
      items: [{
        goodsId: linkedLine.goodsId,
        sourceOrderLineId: linkedLine.lineId,
        size: linkedLine.size,
        color: linkedLine.color,
        quantity: 1,
        unitPrice: linkedLine.unitPrice,
        amount: linkedLine.unitPrice
      }]
    };
    linkedState.returns.unshift(linkedReturn);
    await saveState(linkedState);
    const changedItems = linkedOrder.items.map((item, index) => ({ ...item, quantity: index === 0 ? 3 : item.quantity }));
    let linkedSaveError = null;
    try {
      await mutateDesktopOrderSaveInDatabase({
        id: linkedOrder.id,
        orderNo: linkedOrder.orderNo,
        customer: linkedOrder.customer,
        salesRep: linkedOrder.salesRep,
        items: changedItems,
        actor: "boundary_user"
      });
    } catch (error) { linkedSaveError = error; }
    assert(linkedSaveError?.status === 409, "Direct SQLite order saves must load and enforce active linked returns.", linkedSaveError);
    const blockedOrder = (await loadState()).orders.find((row) => text(row.orderNo) === text(linkedOrder.orderNo));
    assert(number(blockedOrder.items[0].quantity) === 2, "A linked-return rejection must roll back the complete order transaction.");
    const deletedReturnState = await loadState();
    deletedReturnState.returns.find((row) => text(row.returnNo) === linkedReturn.returnNo).deletedAt = "2098-12-01 10:00:00";
    await saveState(deletedReturnState);
    const unblockedSave = await mutateDesktopOrderSaveInDatabase({
      id: linkedOrder.id,
      orderNo: linkedOrder.orderNo,
      customer: linkedOrder.customer,
      salesRep: linkedOrder.salesRep,
      items: changedItems,
      actor: "boundary_user"
    });
    assert(number(unblockedSave.order.items[0].quantity) === 3, "Deleted returns must not remain active order-edit blockers.");

    state = await loadState();
    const sourceOrder = state.orders.find((order) => text(order.orderNo)) || {};
    const paymentResult = await mutateOrderPaymentInDatabase({
      orderNo: sourceOrder.orderNo,
      source: "boundary-payment",
      method: "转账",
      parts: { cashAmount: 100 }
    });
    assert(paymentResult.source === "sqlite", "Order payment should use SQLite.", paymentResult);
    state = await loadState();
    const paidOrder = state.orders.find((order) => text(order.orderNo) === text(sourceOrder.orderNo));
    assert(number(paidOrder?.paidAmount) >= number(sourceOrder.paidAmount) + 100, "Order payment should persist paid amount.", {
      orderNo: sourceOrder.orderNo,
      before: sourceOrder.paidAmount,
      after: paidOrder?.paidAmount,
      paymentResult
    });

    const deleteResult = await mutateDesktopOrderDeleteInDatabase({
      orderNo: paidOrder.orderNo,
      reason: "Boundary trash lifecycle",
      actorId: 9001,
      actor: "trusted_boundary_user",
      actorUsername: "trusted_boundary_user",
      actorNickname: "Trusted Boundary",
      moduleId: "orderManage"
    });
    assert(deleteResult.deleted === true && deleteResult.financialAdjustment?.orderAmount < 0, "Financial order deletion should create a negative trash adjustment.", deleteResult);
    state = await loadState();
    const trashedOrder = state.orders.find((order) => text(order.orderNo) === text(paidOrder.orderNo));
    assert(Boolean(trashedOrder?.deletedAt) && trashedOrder.deleteReason === "Boundary trash lifecycle", "Deleted order should remain permanently in the trash state.", trashedOrder);
    const deleteAudit = (state.auditLog || []).find((row) => row.entityNo === paidOrder.orderNo && row.action === "订单删除");
    assert(deleteAudit?.actorId === 9001 && deleteAudit.actorUsername === "trusted_boundary_user" && deleteAudit.actorNickname === "Trusted Boundary", "Order trash audit identity should use the trusted actor snapshot.", deleteAudit);

    const restoreResult = await mutateDesktopOrderRestoreInDatabase({
      orderNo: paidOrder.orderNo,
      reason: "Boundary restore lifecycle",
      actorId: 9001,
      actor: "trusted_boundary_user",
      actorUsername: "trusted_boundary_user",
      actorNickname: "Trusted Boundary",
      moduleId: "orderTrash"
    });
    assert(restoreResult.restored === true && restoreResult.financialAdjustment?.orderAmount > 0, "Trash restore should create the matching positive adjustment.", restoreResult);
    state = await loadState();
    const restoredOrder = state.orders.find((order) => text(order.orderNo) === text(paidOrder.orderNo));
    assert(!restoredOrder?.deletedAt && Boolean(restoredOrder?.restoredAt), "Restored order should re-enter active state without losing lifecycle history.", restoredOrder);
    const lifecycleAdjustments = (state.financialAdjustments || []).filter((row) => text(row.orderNo) === text(paidOrder.orderNo));
    assert(lifecycleAdjustments.some((row) => number(row.orderAmount) < 0) && lifecycleAdjustments.some((row) => number(row.orderAmount) > 0), "Backup state should retain both negative delete and positive restore adjustments.", lifecycleAdjustments);
    const adjustmentReportRows = await queryDatabaseList({
      module: "financialAdjustments",
      page: 1,
      pageSize: 20,
      filters: { orderNo: paidOrder.orderNo }
    });
    assert(
      adjustmentReportRows.rows.some((row) => number(row.orderAmount) < 0)
        && adjustmentReportRows.rows.some((row) => number(row.orderAmount) > 0),
      "Financial adjustment report queries should expose both delete and restore lifecycle rows.",
      adjustmentReportRows
    );

    const sourceRep = state.salesReps?.[0] || {};
    const renamedSalesRepName = `Boundary Rep ${Date.now()}`;
    const salesRepResult = await mutateActionInDatabase("desktop-sales-rep-save", {
      ...sourceRep,
      name: renamedSalesRepName,
      actor: "boundary_user",
      moduleId: "salesRepManage"
    });
    assert(salesRepResult.source === "sqlite", "Sales representative mutation should use SQLite.", salesRepResult);
    assert(salesRepResult.nameChanged === true, "Sales representative rename should report cascade delta metadata.", salesRepResult);
    state = await loadState();
    assert(Boolean(findByName(state.salesReps, renamedSalesRepName)), "Sales representative rename should persist.");
    assert((state.customers || []).some((customer) => text(customer.salesRep) === renamedSalesRepName), "Sales representative rename should cascade to customers.");

    console.log("SAVE_BOUNDARY_TEST_PASS");
  } finally {
    removeDir(testUserData);
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
