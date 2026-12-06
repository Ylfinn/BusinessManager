const { mutationDescriptor } = require("./mutation-descriptors");

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function rowsByIds(rows = [], ids = []) {
  const wanted = new Set((ids || []).map((id) => Number(id)).filter(Boolean));
  if (!wanted.size) return [];
  return clone((rows || []).filter((row) => wanted.has(Number(row.id))));
}

function rowsByTextValues(rows = [], field, values = []) {
  const wanted = new Set((values || []).map((value) => String(value || "").trim()).filter(Boolean));
  if (!wanted.size) return [];
  return clone((rows || []).filter((row) => wanted.has(String(row?.[field] || "").trim())));
}

function auditLogIdSet(rows = []) {
  return new Set((rows || []).map((row) => Number(row?.id)).filter(Boolean));
}

function appendAuditLogDelta(state, delta = {}, result = {}, beforeIds = null) {
  const explicitRows = rowsByIds(state?.auditLog || [], result.auditLogIds || []);
  const normalizedBeforeIds = beforeIds instanceof Set ? beforeIds : beforeIds ? new Set(beforeIds) : null;
  const addedRows = normalizedBeforeIds
    ? clone((state?.auditLog || []).filter((row) => Number(row?.id) && !normalizedBeforeIds.has(Number(row.id))))
    : [];
  const auditRows = explicitRows.length ? explicitRows : addedRows;
  if (auditRows.length) delta.auditLog = { prepend: auditRows };
  return delta;
}

function customerRowsFromMutationResult(state, result = {}) {
  return rowsByTextValues(state?.customers || [], "name", [
    result.customer,
    result.customerName,
    result.row?.customer,
    result.order?.customer,
    result.return?.customer,
    result.sample?.customer
  ]);
}

function goodsMutationDelta(state, action, result = {}) {
  const delta = {};
  const goodsRows = rowsByIds(state?.goods || [], result.ids || (result.id ? [result.id] : []));
  if (action === "desktop-goods-save") delta.goods = { upsert: result.row ? [clone(result.row)] : goodsRows };
  else if (action === "desktop-goods-delete") delta.goods = { deleteIds: result.id ? [Number(result.id)] : [] };
  else if (action === "desktop-goods-batch-add") delta.goods = { prepend: goodsRows };
  else if (["desktop-goods-batch-update", "desktop-goods-import", "desktop-goods-category-apply"].includes(action)) delta.goods = { upsert: goodsRows };
  else if (action === "desktop-goods-order-sync") delta.goods = {};
  if (["desktop-goods-import", "desktop-goods-order-sync"].includes(action)) {
    delta.goods ||= {};
    delta.goods.orderedIds = (state?.goods || []).map((row) => Number(row.id)).filter(Boolean);
  }
  const priceHistoryRows = rowsByIds(state?.goodsPriceHistory || [], result.priceHistoryIds || []);
  if (priceHistoryRows.length) delta.goodsPriceHistory = { prepend: priceHistoryRows };
  const stockHistoryRows = rowsByIds(state?.stockHistory || [], result.stockHistoryIds || []);
  if (stockHistoryRows.length) delta.stockHistory = { prepend: stockHistoryRows };
  return delta;
}

function orderMutationDelta(state, action, result = {}) {
  const delta = {};
  if (["mobile-order", "order-payment", "desktop-order-create", "desktop-order-save", "desktop-order-pricing-save", "desktop-order-restore", "desktop-order-void"].includes(action)) {
    delta.orders = { upsert: rowsByTextValues(state?.orders || [], "orderNo", [result.orderNo]) };
  } else if (["mobile-order-delete", "desktop-order-delete"].includes(action)) {
    delta.orders = { deleteOrderNos: result.orderNo ? [String(result.orderNo)] : [] };
  }
  const customerRows = customerRowsFromMutationResult(state, result);
  if (customerRows.length) delta.customers = { upsert: customerRows };
  const goodsRows = rowsByIds(state?.goods || [], result.goodsIds || []);
  if (goodsRows.length) delta.goods = { upsert: goodsRows };
  const stockHistoryRows = rowsByIds(state?.stockHistory || [], result.stockHistoryIds || []);
  if (stockHistoryRows.length) delta.stockHistory = { prepend: stockHistoryRows };
  const orderRow = delta.orders?.upsert?.[0];
  const salesRepNames = [...(result.salesRepNames || []), result.salesRep, orderRow?.salesRep].filter(Boolean);
  const salesRepRows = rowsByTextValues(state?.salesReps || [], "name", salesRepNames);
  if (salesRepRows.length) delta.salesReps = { upsert: salesRepRows };
  const adjustmentNos = [...(result.financialAdjustmentNos || []), result.financialAdjustment?.adjustmentNo].filter(Boolean);
  const adjustmentRows = rowsByTextValues(state?.financialAdjustments || [], "adjustmentNo", adjustmentNos);
  if (adjustmentRows.length) delta.financialAdjustments = { prepend: adjustmentRows };
  return delta;
}

function returnMutationDelta(state, action, result = {}) {
  const delta = {};
  if (["desktop-return-save", "desktop-return-association-confirm"].includes(action)) {
    const returnNos = [result.returnNo, ...(result.rows || []).map((row) => row?.returnNo)].filter(Boolean);
    delta.returns = { upsert: rowsByTextValues(state?.returns || [], "returnNo", returnNos) };
  } else if (action === "desktop-return-delete") {
    delta.returns = { deleteReturnNos: result.returnNo ? [String(result.returnNo)] : [] };
  }
  const customerRows = customerRowsFromMutationResult(state, result);
  if (customerRows.length) delta.customers = { upsert: customerRows };
  const goodsRows = rowsByIds(state?.goods || [], result.goodsIds || []);
  if (goodsRows.length) delta.goods = { upsert: goodsRows };
  const stockHistoryRows = rowsByIds(state?.stockHistory || [], result.stockHistoryIds || []);
  if (stockHistoryRows.length) delta.stockHistory = { prepend: stockHistoryRows };
  return delta;
}

function sampleMutationDelta(state, action, result = {}) {
  const delta = {};
  if (action === "desktop-sample-save") delta.sampleRecords = { upsert: rowsByTextValues(state?.sampleRecords || [], "sampleNo", [result.sampleNo]) };
  else if (action === "desktop-sample-delete") delta.sampleRecords = { deleteSampleNos: result.sampleNo ? [String(result.sampleNo)] : [] };
  const goodsRows = rowsByIds(state?.goods || [], result.goodsIds || []);
  if (goodsRows.length) delta.goods = { upsert: goodsRows };
  const stockHistoryRows = rowsByIds(state?.stockHistory || [], result.stockHistoryIds || []);
  if (stockHistoryRows.length) delta.stockHistory = { prepend: stockHistoryRows };
  return delta;
}

function inventoryMutationDelta(state, action, result = {}) {
  const delta = {};
  if (["desktop-inventory-save", "desktop-inventory-submit"].includes(action)) {
    delta.inventoryMoves = { upsert: rowsByTextValues(state?.inventoryMoves || [], "orderNo", [result.orderNo]) };
  } else if (action === "desktop-inventory-delete") {
    delta.inventoryMoves = { deleteIds: result.id ? [Number(result.id)] : [], deleteOrderNos: result.orderNo ? [String(result.orderNo)] : [] };
  }
  const goodsRows = rowsByIds(state?.goods || [], result.goodsIds || []);
  if (goodsRows.length) delta.goods = { upsert: goodsRows };
  const stockHistoryRows = rowsByIds(state?.stockHistory || [], result.stockHistoryIds || []);
  if (stockHistoryRows.length) delta.stockHistory = { prepend: stockHistoryRows };
  return delta;
}

// Finance records are queried from their dedicated SQLite tables. The mutation
// response still needs a delta family so callers receive revision and
// invalidation metadata without copying ledger rows into the renderer state.
function financeMutationDelta() {
  return {};
}

// Commission records are authoritative in dedicated SQLite tables and are
// refreshed through paged queries; only compatibility customer/audit rows are
// merged into the lightweight renderer cache.
function commissionMutationDelta(state, action, result = {}) {
  const delta = {};
  if (action === "desktop-commission-group-save") return delta;
  const customerRows = rowsByIds(state?.customers || [], [result.customerId, result.row?.id]);
  if (result.row && !customerRows.some((row) => Number(row.id) === Number(result.row.id))) {
    customerRows.push(clone(result.row));
  } else if (result.row) {
    const index = customerRows.findIndex((row) => Number(row.id) === Number(result.row.id));
    customerRows[index] = clone(result.row);
  }
  if (customerRows.length) delta.customers = { upsert: customerRows };
  const auditRows = Array.isArray(result.auditRows) && result.auditRows.length
    ? clone(result.auditRows)
    : rowsByIds(state?.auditLog || [], result.auditLogIds || []);
  if (auditRows.length) delta.auditLog = { prepend: auditRows };
  return delta;
}

function salesRepMutationDelta(state, result = {}) {
  const delta = {};
  const salesRepRows = result.row
    ? [clone(result.row)]
    : rowsByIds(state?.salesReps || [], [result.id]);
  if (salesRepRows.length) delta.salesReps = { upsert: salesRepRows };
  if (!result.nameChanged || !result.name) return delta;
  delta.roles = { upsert: clone(state.roles || []) };
  delta.orders = { upsert: rowsByTextValues(state?.orders || [], "salesRep", [result.name]) };
  delta.returns = { upsert: rowsByTextValues(state?.returns || [], "salesRep", [result.name]) };
  delta.sampleRecords = { upsert: rowsByTextValues(state?.sampleRecords || [], "salesRep", [result.name]) };
  const customerRows = rowsByTextValues(state?.customers || [], "salesRep", [result.name]);
  if (customerRows.length) delta.customers = { upsert: customerRows };
  return delta;
}

function createMutationDelta({ state = {}, action = "", result = {}, auditLogBeforeIds = null } = {}) {
  const family = mutationDescriptor(action)?.deltaFamily;
  let delta;
  if (family === "order") delta = orderMutationDelta(state, action, result);
  else if (family === "sales-rep") delta = salesRepMutationDelta(state, result);
  else if (family === "return") delta = returnMutationDelta(state, action, result);
  else if (family === "sample") delta = sampleMutationDelta(state, action, result);
  else if (family === "inventory") delta = inventoryMutationDelta(state, action, result);
  else if (family === "goods") delta = goodsMutationDelta(state, action, result);
  else if (family === "finance") delta = financeMutationDelta(state, action, result);
  else if (family === "commission") delta = commissionMutationDelta(state, action, result);
  else throw new Error(`Mutation action is missing a delta builder: ${action}`);
  return appendAuditLogDelta(state, delta, result, auditLogBeforeIds);
}

module.exports = {
  auditLogIdSet,
  createMutationDelta
};
