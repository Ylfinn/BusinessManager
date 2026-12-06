'use strict';
const validation = require('./backup-validation-store');

// Compatibility readers may omit the relational adjustment ID. A business
// number is usable only when it identifies one row and every supplied identity
// agrees; it must never take precedence over a conflicting explicit ID.
function createPresentationLookup(tables, table, readPayload) {
  const byId = validation.rowIndex(tables, table, 'id', { stringKey:true });
  const byNumber = table === 'financial_adjustment' ? validation.groupRows(tables, table, 'adjustment_no') : null;
  return record => {
    if (!byNumber) return byId.get(String(record.id ?? ''));
    const explicitId = record.id !== undefined && record.id !== null && record.id !== '';
    const number = record.adjustmentNo;
    if (typeof number !== 'string' || !number.trim()) return explicitId ? byId.get(String(record.id)) : undefined;
    let found;
    for (const row of byNumber.get(number) || []) {
      if (found) return undefined;
      found = row;
    }
    if (!found || explicitId && String(found.id) !== String(record.id)) return undefined;
    const saved = readPayload(found);
    if (saved.adjustmentNo !== number || saved.id != null && String(saved.id) !== String(found.id)) return undefined;
    return found;
  };
}

function positiveId(value) {
  return (typeof value === 'number' || typeof value === 'string')
    && /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? String(Number(value)) : '';
}

// An old commission backfill stamped the SQL child and the parent item, but
// left the child's original payload without the two rule-version references.
// Fill only those absent references, using agreement among independent saved
// copies. Explicit nulls, different IDs and monetary values remain untouched.
function inheritItemRule(table, row, saved, embedded, parent, exactDecimal) {
  if (!['sales_order_item','return_order_item'].includes(table) || !embedded || typeof embedded !== 'object') return saved;
  const rule = positiveId(row.commission_rule_version_id);
  if (!rule || positiveId(embedded.commissionRuleVersionId) !== rule
      || positiveId(embedded.commissionSnapshot?.ruleVersionId) !== rule) return saved;
  if (parent.commission_rule_version_id != null && positiveId(parent.commission_rule_version_id) !== rule) return saved;
  let sqlSnapshot;
  try { sqlSnapshot = JSON.parse(row.commission_snapshot_json); } catch { return saved; }
  if (positiveId(sqlSnapshot?.ruleVersionId) !== rule) return saved;
  // The existing group count/order checks locate the item. Confirm its stable
  // product/quantity evidence as well before inheriting metadata from that item.
  if (row.quantity == null || embedded.quantity == null || exactDecimal(row.quantity) !== exactDecimal(embedded.quantity)
      || Object.hasOwn(saved, 'quantity') && exactDecimal(saved.quantity) !== exactDecimal(row.quantity)) return saved;
  // A retired catalog item can have a deliberately empty SQL goods link. Its
  // two historical item snapshots must still agree; do not recreate that link.
  const goods = row.goods_id == null ? saved.goodsId : row.goods_id;
  if (!positiveId(goods) || positiveId(embedded.goodsId) !== positiveId(goods)
      || Object.hasOwn(saved, 'goodsId') && positiveId(saved.goodsId) !== positiveId(goods)) return saved;
  for (const [column, property] of [['line_id','lineId'],['source_order_line_id','sourceOrderLineId']]) {
    if (row[column] != null && embedded[property] != null && String(row[column]) !== String(embedded[property])) return saved;
  }
  if (Object.hasOwn(saved, 'commissionRuleVersionId') && positiveId(saved.commissionRuleVersionId) !== rule) return saved;
  if (Object.hasOwn(saved, 'commissionSnapshot') && (!saved.commissionSnapshot || typeof saved.commissionSnapshot !== 'object'
      || Array.isArray(saved.commissionSnapshot))) return saved;
  const snapshot = saved.commissionSnapshot || {};
  if (Object.hasOwn(snapshot, 'ruleVersionId') && positiveId(snapshot.ruleVersionId) !== rule) return saved;
  const missingRule = !Object.hasOwn(saved, 'commissionRuleVersionId'), missingSnapshotRule = !Object.hasOwn(snapshot, 'ruleVersionId');
  if (!missingRule && !missingSnapshotRule) return saved;
  return { ...saved, ...(missingRule ? { commissionRuleVersionId:embedded.commissionRuleVersionId } : {}),
    ...(missingSnapshotRule ? { commissionSnapshot:{ ...snapshot, ruleVersionId:embedded.commissionSnapshot.ruleVersionId } } : {}) };
}

module.exports = { createPresentationLookup, inheritItemRule };
