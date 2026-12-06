'use strict';
const selections = new Map();
const MAX_SELECTIONS = 64, MAX_PAGES = 8, MAX_BYTES = 1024 * 1024;
let bytes = 0;
function clear() { selections.clear(); bytes = 0; }
function remove(key) { const value = selections.get(key); if (value) { selections.delete(key); bytes -= value.bytes; } }
function prune() {
  for (const [key, value] of selections) if (Date.now() - value.usedAt > 120000) remove(key);
  while (selections.size > MAX_SELECTIONS || bytes > MAX_BYTES) remove(selections.keys().next().value);
}
function boundary(column, direction, anchor, params) {
  const comparison = direction === 'ASC' ? '>' : '<';
  params.$pageSeekId = anchor.id;
  if (anchor.page_date === null) return direction === 'ASC'
    ? `(${column} IS NOT NULL OR (${column} IS NULL AND sales_order.id ${comparison} $pageSeekId))`
    : `(${column} IS NULL AND sales_order.id ${comparison} $pageSeekId)`;
  params.$pageSeekDate = anchor.page_date;
  return `(${column} ${comparison} $pageSeekDate OR (${column} = $pageSeekDate AND sales_order.id ${comparison} $pageSeekId)${direction === 'DESC' ? ` OR ${column} IS NULL` : ''})`;
}

// Only the narrow order index is traversed for a jump. Contiguous navigation
// uses the previous page's boundary, with a snapshot/scope-bound cache. No
// payload, payment history or customer balance is visited before these IDs.
function readOrderPageKeys(db, { rows, whereSql, params, dateColumn, direction, page, pageSize, total, signature = '', indexName = '' }) {
  if (!['sales_order.order_date','sales_order.accounting_date','sales_order.deleted_at'].includes(dateColumn)
      || !['ASC','DESC'].includes(direction)) throw new Error('Invalid internal order page ordering');
  if (indexName && indexName !== 'idx_order_financial_cover' && !Object.values(require('./order-access-paths').PAGE_INDEXES).includes(indexName)) throw new Error('Invalid internal order page index');
  const indexHint = indexName ? `INDEXED BY ${indexName}` : '';
  const offset = (page - 1) * pageSize, limit = Math.min(pageSize, Math.max(0, total - offset));
  if (!limit) return [];
  const key = signature ? JSON.stringify([signature, whereSql, params, dateColumn, direction, pageSize, indexName]) : '';
  prune();
  let selection = key ? selections.get(key) : null;
  if (selection) { selection.usedAt = Date.now(); selections.delete(key); selections.set(key, selection); }
  const previous = selection?.pages.get(page - 1), next = selection?.pages.get(page + 1);
  const queryParams = { ...params, $pageKeyLimit: limit };
  const inverse = direction === 'ASC' ? 'DESC' : 'ASC';
  let actualDirection = direction, actualWhere = whereSql, queryOffset = offset;
  if (previous?.last) {
    actualWhere += (whereSql ? ' AND ' : 'WHERE ') + boundary(dateColumn, direction, previous.last, queryParams); queryOffset = 0;
  } else if (next?.first) {
    actualDirection = inverse;
    actualWhere += (whereSql ? ' AND ' : 'WHERE ') + boundary(dateColumn, inverse, next.first, queryParams); queryOffset = 0;
  } else if (total - offset - limit < offset) {
    actualDirection = inverse; queryOffset = total - offset - limit;
  }
  if (queryOffset) queryParams.$pageKeyOffset = queryOffset;
  let result = rows(db, `SELECT sales_order.id,${dateColumn} AS page_date FROM sales_order ${indexHint} ${actualWhere}
    ORDER BY ${dateColumn} ${actualDirection},sales_order.id ${actualDirection} LIMIT $pageKeyLimit${queryOffset ? ' OFFSET $pageKeyOffset' : ''}`, queryParams);
  if (actualDirection !== direction) result.reverse();
  if (key && Buffer.byteLength(key) < MAX_BYTES / 4 && result.length) {
    if (!selection) { selection = { pages: new Map(), usedAt: Date.now(), bytes: Buffer.byteLength(key) }; selections.set(key, selection); bytes += selection.bytes; }
    const oldBytes = selection.bytes;
    selection.pages.delete(page); selection.pages.set(page, { first: result[0], last: result.at(-1) });
    while (selection.pages.size > MAX_PAGES) selection.pages.delete(selection.pages.keys().next().value);
    selection.bytes = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify([...selection.pages]));
    bytes += selection.bytes - oldBytes; prune();
  }
  return result;
}
module.exports = { readOrderPageKeys, clear };
