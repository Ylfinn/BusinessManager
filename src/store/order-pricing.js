const crypto = require('node:crypto');
const { calculateOrderPricing, assertOrderPricing, incrementalNetReturn } = require('../shared/order-pricing');
const { moneyFormatVersion } = require('./money-format');

const PRICING_SCHEMA_VERSION = 19;
const ORDER_PRICING_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS order_pricing_operation (
  operation_id TEXT PRIMARY KEY,
  ledger_generation TEXT NOT NULL,
  actor_id INTEGER NOT NULL,
  request_fingerprint TEXT NOT NULL,
  order_id INTEGER NOT NULL REFERENCES sales_order(id) ON DELETE CASCADE,
  order_no TEXT NOT NULL,
  pricing_revision INTEGER NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_pricing_operation_order ON order_pricing_operation(order_id,created_at);
CREATE TABLE IF NOT EXISTS order_pricing_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES sales_order(id) ON DELETE CASCADE,
  order_no TEXT NOT NULL,
  pricing_revision INTEGER NOT NULL,
  operation_id TEXT NOT NULL UNIQUE REFERENCES order_pricing_operation(operation_id) ON DELETE CASCADE,
  actor_id INTEGER NOT NULL,
  actor_name TEXT NOT NULL,
  reason TEXT NOT NULL,
  source_revision INTEGER NOT NULL,
  source_generation TEXT NOT NULL,
  request_json TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(order_id,pricing_revision)
);
CREATE INDEX IF NOT EXISTS idx_order_pricing_history_order ON order_pricing_history(order_id,pricing_revision);
`;
const ORDER_COLUMNS = {
  pricing_version: 'INTEGER NOT NULL DEFAULT 1', pricing_revision: 'INTEGER NOT NULL DEFAULT 0',
  original_amount: 'INTEGER', line_price_amount: 'INTEGER', item_discount_amount: 'INTEGER NOT NULL DEFAULT 0',
  order_discount_amount: 'INTEGER NOT NULL DEFAULT 0', pricing_instructions_json: 'TEXT'
};
const ITEM_COLUMNS = {
  pricing_version: 'INTEGER NOT NULL DEFAULT 1', pricing_key: 'TEXT', base_unit_price: 'INTEGER',
  original_amount: 'INTEGER', line_price_amount: 'INTEGER', item_discount_amount: 'INTEGER NOT NULL DEFAULT 0',
  order_discount_allocated: 'INTEGER NOT NULL DEFAULT 0'
};
function fail(code, message) { throw Object.assign(new Error(code + ': ' + message), { code, status: 409 }); }
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  return JSON.stringify(value);
}
function fingerprint(value) { return crypto.createHash('sha256').update(canonical(value)).digest('hex'); }
function prepareOrderPricingSchema(db, rows) {
  for (const [table, additions] of [['sales_order', ORDER_COLUMNS], ['sales_order_item', ITEM_COLUMNS]]) {
    const columns = new Set(rows(db, 'PRAGMA table_info(' + table + ')').map(row => row.name));
    for (const [column, definition] of Object.entries(additions)) if (!columns.has(column)) db.run('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + definition);
  }
  db.run(ORDER_PRICING_SCHEMA_SQL);
}
function pricingAvailable(db, { scalar }) {
  return moneyFormatVersion(db, scalar) === 2
    && Number(scalar(db, 'SELECT MAX(version) FROM schema_migrations', {}, 0)) === PRICING_SCHEMA_VERSION
    && Number(scalar(db, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='order_pricing_history'", {}, 0)) === 1;
}
function assertAvailable(db, helpers) {
  if (!pricingAvailable(db, helpers)) fail('ORDER_PRICING_UPGRADE_REQUIRED', '请先由管理员完成新版订单定价结构升级，再办理本单优惠。');
}
function pricingActor(db, { rows, scalar }, payload) {
  const actorId = Number(payload.actorId);
  if (!Number.isSafeInteger(actorId) || actorId <= 0) fail('FORBIDDEN', '本单优惠需要已验证的管理员身份。');
  const actor = rows(db, 'SELECT id,username,role_id,status FROM app_user WHERE id=$id', { $id: actorId })[0];
  const adminRole = Number(scalar(db, "SELECT value FROM app_meta WHERE key='system_admin_role_id'", {}, 0));
  if (!actor || actor.role_id !== adminRole || ['disabled','inactive','off','0','停用','禁用'].includes(String(actor.status).toLowerCase())) fail('FORBIDDEN', '只有当前系统管理员可以确认本单优惠。');
  return actor;
}
function assertUnpaid(db, { rows, scalar }, order) {
  if (!order) return;
  if (order.deletedAt || order.voidedAt || ['已删除','已作废'].includes(order.status)) fail('ORDER_PRICING_INACTIVE', '已删除或作废的订单不能改价。');
  const params = { $id: order.id, $no: order.orderNo };
  const financial = scalar(db, `SELECT 1 FROM sales_order WHERE id=$id AND
    (financial_effective=1 OR collection_processed=1 OR paid_amount<>0 OR return_receivable_reduction<>0)`, params, 0);
  const payments = scalar(db, 'SELECT 1 FROM order_payment WHERE order_id=$id OR order_no=$no LIMIT 1', params, 0);
  const returns = scalar(db, 'SELECT 1 FROM return_order WHERE source_order_no=$no LIMIT 1', params, 0);
  const adjustments = scalar(db, 'SELECT 1 FROM financial_adjustment WHERE order_no=$no LIMIT 1', params, 0);
  if (financial || payments || returns || adjustments || order.collectionProcessed || order.collectionProcessedAt || Number(order.paidAmount || 0)
      || (order.paymentRecords || []).length) fail('ORDER_PRICING_FINANCIAL_LOCKED', '订单曾发生收款、抵扣、退货或财务处理，不能修改成交价格；0 元收款也会锁定。');
  const ledgerColumns = new Set(rows(db, 'PRAGMA table_info(customer_commission_ledger)').map(row => row.name));
  const key = ledgerColumns.has('order_id') ? 'order_id=$id' : ledgerColumns.has('order_no') ? 'order_no=$no' : null;
  if (key && scalar(db, 'SELECT 1 FROM customer_commission_ledger WHERE ' + key + ' LIMIT 1', params, 0)) fail('ORDER_PRICING_FINANCIAL_LOCKED', '订单已有佣金记录，不能修改成交价格。');
}
function prepareProposal(db, helpers, payload, source) {
  assertAvailable(db, helpers);
  const actor = pricingActor(db, helpers, payload);
  assertUnpaid(db, helpers, source.order);
  const generation = String(helpers.scalar(db, "SELECT value FROM app_meta WHERE key='ledger_generation'", {}, ''));
  const databaseRevision = Number(helpers.scalar(db, 'SELECT revision FROM dashboard_revision WHERE id=1', {}, 0));
  if (!generation) fail('ORDER_PRICING_CONTEXT_INVALID', '账本代次无效，不能确认价格。');
  const instructions = payload.pricing === undefined ? source.order?.pricingInstructions || {} : payload.pricing;
  const calculation = calculateOrderPricing(source.items, source.currencyCode, instructions);
  const basis = {
    generation, databaseRevision, orderId: Number(source.order?.id || 0), orderNo: source.order?.orderNo || '',
    customerId: Number(source.customerId), salesRep: String(source.salesRep || ''), currencyCode: source.currencyCode,
    pricingRevision: Number(source.order?.pricingRevision || 0),
    lines: calculation.items.map(item => ({ key: item.pricingKey, goodsId: item.goodsId, quantity: item.quantity,
      baseUnitPrice: item.baseUnitPrice, customerCommissionRate: item.customerCommissionRate,
      size: item.size || '', color: item.color || '', commissionSnapshot: item.commissionSnapshot || null })),
    instructions: calculation.pricingInstructions
  };
  return { actor, source, calculation, databaseRevision, generation, fingerprint: fingerprint(basis), basis };
}
function requireConfirmation(proposal, payload) {
  const reason = typeof payload.reason === 'string' ? payload.reason.trim() : '';
  if (!reason || reason.length > 500) fail('ORDER_PRICING_REASON_REQUIRED', '请填写 1-500 字的本单改价原因。');
  if (payload.previewFingerprint !== proposal.fingerprint || Number(payload.expectedDatabaseRevision) !== proposal.databaseRevision) fail('ORDER_PRICING_PREVIEW_STALE', '订单或账本已变化，请重新预览并确认本单优惠。');
  if (typeof payload.operationId !== 'string' || !/^[A-Za-z0-9:_-]{16,160}$/.test(payload.operationId)) fail('ORDER_PRICING_OPERATION_INVALID', '缺少有效的本单优惠操作编号。');
  return reason;
}
function requestFingerprint(action, payload) {
  const clean = { action, ...payload };
  for (const key of ['operationId','actor','actorUsername','actorNickname','currentUser','actorId','actorRoleId','actorAccess','__meta','expectedDatabaseRevision']) delete clean[key];
  // New-order numbers and timestamps are previews generated again on retries.
  // A successful receipt owns the actual date/number; all editable content,
  // pricing evidence, customer, quantity and reason remain fingerprinted.
  if(action==='desktop-order-create') {delete clean.date;delete clean.orderNo;}
  return fingerprint(clean);
}
function replayOperation(db, helpers, action, payload) {
  assertAvailable(db, helpers);
  const actor = pricingActor(db, helpers, payload);
  if (!payload.operationId) return null;
  const operation = helpers.rows(db, 'SELECT * FROM order_pricing_operation WHERE operation_id=$id', { $id: payload.operationId })[0];
  if (!operation) return null;
  if (operation.actor_id !== actor.id || operation.request_fingerprint !== requestFingerprint(action, payload)) fail('ORDER_PRICING_IDEMPOTENCY_CONFLICT', '该操作编号已经用于另一份改价内容。');
  const generation = helpers.scalar(db, "SELECT value FROM app_meta WHERE key='ledger_generation'", {}, '');
  if (operation.ledger_generation !== generation) fail('ORDER_PRICING_CONTEXT_INVALID', '原改价请求属于其它账本代次，请刷新后办理。');
  return { ...JSON.parse(operation.result_json), replayed: true };
}
function recordOperation(db, proposal, action, payload, before, after, result) {
  assertOrderPricing(after);
  const now = new Date().toISOString();
  db.run(`INSERT INTO order_pricing_operation(operation_id,ledger_generation,actor_id,request_fingerprint,order_id,order_no,pricing_revision,result_json,created_at)
    VALUES($op,$generation,$actor,$fingerprint,$id,$no,$revision,$result,$now)`, {
    $op: payload.operationId, $generation: proposal.generation, $actor: proposal.actor.id,
    $fingerprint: requestFingerprint(action, payload), $id: after.id, $no: after.orderNo,
    $revision: after.pricingRevision, $result: JSON.stringify(result), $now: now
  });
  db.run(`INSERT INTO order_pricing_history(order_id,order_no,pricing_revision,operation_id,actor_id,actor_name,reason,source_revision,source_generation,request_json,before_json,after_json,created_at)
    VALUES($id,$no,$revision,$op,$actor,$name,$reason,$sourceRevision,$generation,$request,$before,$after,$now)`, {
    $id: after.id, $no: after.orderNo, $revision: after.pricingRevision, $op: payload.operationId,
    $actor: proposal.actor.id, $name: proposal.actor.username, $reason: payload.reason.trim(),
    $sourceRevision: proposal.databaseRevision, $generation: proposal.generation,
    $request: JSON.stringify(proposal.calculation.pricingInstructions), $before: before ? JSON.stringify(before) : null,
    $after: JSON.stringify(after), $now: now
  });
}
function validatePricingSnapshot(snapshot, tables) {
  const validation = require('./backup-validation-store');
  const lines = validation.groupRows(tables, 'sales_order_item', 'order_id', {stringKeys:false});
  const operations = validation.rowIndex(tables, 'order_pricing_operation', 'operation_id');
  const histories = validation.compositeIndex(tables, 'order_pricing_history', ['order_id','pricing_revision'],
    row => row.order_id+':'+row.pricing_revision, value => String(value).split(':').map(Number));
  const historiesByOrder = validation.groupRows(tables, 'order_pricing_history', 'order_id', {stringKeys:false});
  if (operations.size !== (tables.order_pricing_operation || []).length || histories.size !== (tables.order_pricing_history || []).length) {
    fail('ORDER_PRICING_HISTORY_INVALID', '订单优惠确认记录存在重复标识。');
  }
  const pricingEvidence = order => ({
    ...Object.fromEntries(['pricingVersion','pricingRevision','originalAmount','linePriceAmount','itemDiscountAmount',
      'orderDiscountAmount','orderAmount','payableAmount','pricingInstructions'].map(field => [field, order[field]])),
    items: (order.items || []).map(item => Object.fromEntries(['lineId','goodsId','pricingVersion','pricingKey','quantity',
      'baseUnitPrice','unitPrice','originalAmount','linePriceAmount','itemDiscountAmount','orderDiscountAllocated','amount']
      .map(field => [field, item[field]]))).sort((a,b) => String(a.lineId).localeCompare(String(b.lineId)))
  });
  for (const row of tables.sales_order || []) {
    const order = JSON.parse(row.payload_json);
    if (order.pricingVersion !== 2 && Number(row.pricing_version || 1) !== 2) {
      if ((historiesByOrder.get(row.id) || []).length) fail('ORDER_PRICING_HISTORY_INVALID', '已有确认定价历史的订单不能降级为旧定价版本。');
      continue;
    }
    if (snapshot.version !== 4) fail('ORDER_PRICING_BACKUP_VERSION', '含本单优惠的订单必须使用新版完整备份，不能降级定价格式。');
    assertOrderPricing(order);
    const mappings = { pricing_version: 'pricingVersion', pricing_revision: 'pricingRevision', original_amount: 'originalAmount',
      line_price_amount: 'linePriceAmount', item_discount_amount: 'itemDiscountAmount', order_discount_amount: 'orderDiscountAmount',
      order_amount: 'orderAmount', payable_amount: 'payableAmount' };
    for (const [column, field] of Object.entries(mappings)) if (row[column] !== order[field]) fail('ORDER_PRICING_CONSERVATION', '订单定价关系表与快照不一致。');
    if (canonical(JSON.parse(row.pricing_instructions_json)) !== canonical(order.pricingInstructions)) fail('ORDER_PRICING_CONSERVATION', '订单优惠指令与快照不一致。');
    const stored = lines.get(row.id) || [];
    if (stored.length !== order.items.length) fail('ORDER_PRICING_CONSERVATION', '订单优惠商品行数量不一致。');
    for (const item of order.items) {
      const line = stored.find(value => value.line_id === item.lineId);
      if (!line) fail('ORDER_PRICING_CONSERVATION', '订单优惠商品行丢失。');
      for (const [column, field] of Object.entries({ pricing_version: 'pricingVersion', pricing_key: 'pricingKey', base_unit_price: 'baseUnitPrice',
        original_amount: 'originalAmount', line_price_amount: 'linePriceAmount', item_discount_amount: 'itemDiscountAmount', order_discount_allocated: 'orderDiscountAllocated', amount: 'amount' })) {
        if (line[column] !== item[field]) fail('ORDER_PRICING_CONSERVATION', '商品优惠关系表与快照不一致。');
      }
    }
    const chain = historiesByOrder.get(row.id) || [];
    if (!Number.isSafeInteger(row.pricing_revision) || row.pricing_revision < 1 || chain.length !== row.pricing_revision) {
      fail('ORDER_PRICING_HISTORY_MISSING', '订单优惠缺少完整且连续的确认记录。');
    }
    let priorEvidence = null;
    for (let revision = 1; revision <= row.pricing_revision; revision++) {
      const history = histories.get(row.id+':'+revision), operation = operations.get(history?.operation_id);
      if (!history || !operation) fail('ORDER_PRICING_HISTORY_MISSING', '订单优惠缺少不可变更的确认记录。');
      const after = JSON.parse(history.after_json), receipt = JSON.parse(operation.result_json);
      if (history.order_no !== row.order_no || operation.order_id !== row.id || operation.order_no !== row.order_no
          || operation.pricing_revision !== revision || operation.actor_id !== history.actor_id
          || operation.ledger_generation !== history.source_generation
          || after.id !== row.id || after.orderNo !== row.order_no || after.pricingVersion !== 2 || after.pricingRevision !== revision
          || receipt.orderId !== row.id || receipt.orderNo !== row.order_no || receipt.pricingRevision !== revision
          || canonical(JSON.parse(history.request_json)) !== canonical(after.pricingInstructions)) {
        fail('ORDER_PRICING_HISTORY_INVALID', '订单优惠历史与原操作、身份或定价依据不一致。');
      }
      assertOrderPricing(after);
      if (priorEvidence && (!history.before_json || canonical(pricingEvidence(JSON.parse(history.before_json))) !== priorEvidence)) {
        fail('ORDER_PRICING_HISTORY_INVALID', '订单优惠历史的前后定价依据不连续。');
      }
      priorEvidence = canonical(pricingEvidence(after));
    }
    if (priorEvidence !== canonical(pricingEvidence(order))) fail('ORDER_PRICING_HISTORY_INVALID', '订单当前定价与最后一次确认记录不一致。');
  }
  const context = tables[validation.CONTEXT];
  const hasPricingColumn = !context || require('./backup-native').sqlRows(context.db,'PRAGMA table_info(sales_order)').some(column=>column.name==='pricing_version');
  const pricedOrderRows = validation.rowIndex(tables,'sales_order','order_no',{ filter:row=>Number(row.pricing_version)===2,where:hasPricingColumn?'pricing_version=2':'0' });
  const pricedOrders = { get(orderNo) { const row=pricedOrderRows.get(orderNo); return row?JSON.parse(row.payload_json):undefined; } };
  const returnLines=validation.groupRows(tables,'return_order_item','return_id',{stringKeys:false});
  const returned=validation.accumulatorMap(tables);
  for(const row of validation.orderedRows(tables,'return_order','id',{deduplicate:false})) {
    const order=pricedOrders.get(row.source_order_no);
    if(!order || row.deleted_at)continue;
    const record=JSON.parse(row.payload_json),seen=new Set();
    if(record.sourcePricingVersion!==2 || record.sourcePricingRevision!==order.pricingRevision)fail('ORDER_PRICING_RETURN_REVIEW','退货缺少原单定价版本依据。');
    for(const item of returnLines.get(row.id) || []) {
      const line=order.items.find(value=>value.lineId===item.source_order_line_id);
      if(!line || seen.has(line.lineId))fail('ORDER_PRICING_RETURN_REVIEW','退货商品行重复或缺少原单定价关联。');
      seen.add(line.lineId);
      const key=order.orderNo+':'+line.lineId,prior=returned.get(key) || {quantity:0,amount:0};
      const expected=incrementalNetReturn(line,prior.quantity,prior.amount,item.quantity,order.currencyCode);
      const embedded=(record.items || []).find(value=>value.sourceOrderLineId===line.lineId);
      if(item.amount!==expected || embedded?.amount!==expected || embedded?.quantity!==item.quantity)fail('ORDER_PRICING_RETURN_REVIEW','退货净额与原单累计分摊不一致。');
      returned.set(key,{quantity:prior.quantity+item.quantity,amount:prior.amount+expected});
    }
  }
}

function syncOrderPricing(db, order) {
  if (order.pricingVersion !== 2) return;
  assertOrderPricing(order);
  db.run(`UPDATE sales_order SET pricing_version=2,pricing_revision=$revision,original_amount=$original,line_price_amount=$subtotal,
    item_discount_amount=$itemDiscount,order_discount_amount=$orderDiscount,pricing_instructions_json=$instructions WHERE id=$id`, {
    $id: order.id, $revision: order.pricingRevision || 1, $original: order.originalAmount, $subtotal: order.linePriceAmount,
    $itemDiscount: order.itemDiscountAmount, $orderDiscount: order.orderDiscountAmount, $instructions: JSON.stringify(order.pricingInstructions)
  });
  for (const item of order.items) db.run(`UPDATE sales_order_item SET pricing_version=2,pricing_key=$key,base_unit_price=$base,
    original_amount=$original,line_price_amount=$subtotal,item_discount_amount=$discount,order_discount_allocated=$allocated
    WHERE order_id=$order AND line_id=$line`, {
    $order: order.id, $line: item.lineId, $key: item.pricingKey, $base: item.baseUnitPrice, $original: item.originalAmount,
    $subtotal: item.linePriceAmount, $discount: item.itemDiscountAmount, $allocated: item.orderDiscountAllocated
  });
}

module.exports = { PRICING_SCHEMA_VERSION, ORDER_PRICING_SCHEMA_SQL, ORDER_COLUMNS, ITEM_COLUMNS, prepareOrderPricingSchema,
  pricingAvailable, assertAvailable, pricingActor, assertUnpaid, prepareProposal, requireConfirmation,
  replayOperation, recordOperation, syncOrderPricing, validatePricingSnapshot, fingerprint, requestFingerprint };
