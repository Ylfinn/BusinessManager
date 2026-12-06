'use strict';
const { moneyContext } = require('../shared/money');
const { HISTORY_INDEX_NAME } = require('./mobile-customer-access');

// Current customer assignment and historical order scope must both authorize
// this read. A customer merge must not widen a user's historical sales scope.
function queryMobileCustomerOrders(db, options, h) {
  const filters = options.filters || {}, actor = options.actor || {};
  const currencyCode = moneyContext(filters.currencyCode || h.currencyCode).currencyCode;
  const pageSize = h.clampPageSize(options.pageSize || 20);
  const empty = { rows: [], total: 0, page: 1, pageSize, pageCount: 1, source: 'sqlite',
    amountFormatVersion: 2, amountEncoding: 'minor-integer', currencyCode };
  const id = Number(filters.customerId);
  if (!Number.isSafeInteger(id) || id <= 0 || !h.mobileActorCanViewCustomerSummary(actor)
    || (actor.type === 'user' && !actor.capabilities?.canViewOrders)) return empty;
  const params = { $owner: id, $currency: currencyCode };
  const customerWhere = ['c.id=$owner', "NOT EXISTS(SELECT 1 FROM customer_commission_merge m WHERE m.source_customer_id=c.id AND m.status='completed')"];
  h.appendMobileCustomerActorFilter(customerWhere, params, actor);
  if (!h.scalar(db, `SELECT COUNT(*) FROM customer c WHERE ${customerWhere.join(' AND ')}`, params, 0)) return empty;
  const members = h.rows(db, `WITH RECURSIVE ${h.commissionCustomerCanonicalCteDefinitions()}
    SELECT sourceCustomerId FROM commission_customer_canonical WHERE canonicalCustomerId=$owner`, params);
  const orderWhere = ['e.money_currency_code=$currency', "(e.deleted_at IS NULL OR e.deleted_at='')"];
  if (actor.type !== 'customer') h.appendMobileOrderActorFilter(orderWhere, params, actor, 'e');
  if (filters.customerOrderStatus === 'arrears') orderWhere.push('e.financial_effective=1', 'e.arrears_amount>0');
  if (filters.customerOrderStatus === 'pending') orderWhere.push('e.financial_effective=0');
  const search = String(filters.search || '').trim();
  if (search) { params.$search = '%' + search.replace(/[!%_]/g, '!$&') + '%'; orderWhere.push("e.order_no LIKE $search ESCAPE '!'"); }
  for (const [field, op] of [['startDate','>='], ['endDate','<=']]) if (filters[field]) {
    params['$' + field] = String(filters[field]).slice(0, 10);
    orderWhere.push(`substr(e.order_date,1,10) ${op} $${field}`);
  }
  const predicate = orderWhere.join(' AND ');
  let total = 0;
  for (const member of members) total += Number(h.scalar(db, `SELECT COUNT(*) FROM sales_order e INDEXED BY ${HISTORY_INDEX_NAME}
    WHERE e.customer_id=$source AND ${predicate}`, { ...params, $source: member.sourceCustomerId }, 0));
  const pageCount = Math.max(1, Math.ceil(total / pageSize)), page = Math.min(h.clampPage(options.page), pageCount);
  const offset = (page - 1) * pageSize;
  let keys;
  if (members.length === 1) keys = h.rows(db, `SELECT e.id FROM sales_order e INDEXED BY ${HISTORY_INDEX_NAME}
    WHERE e.customer_id=$source AND ${predicate} ORDER BY e.order_date DESC,e.id DESC LIMIT $limit OFFSET $offset`,
    { ...params, $source: members[0].sourceCustomerId, $limit: pageSize, $offset: offset });
  else {
    // Merge member index slices inside SQLite; only this page crosses the IPC boundary.
    const branches = members.map((member, index) => {
      params['$source' + index] = member.sourceCustomerId;
      return `SELECT * FROM (SELECT e.id,e.order_date AS date FROM sales_order e INDEXED BY ${HISTORY_INDEX_NAME}
        WHERE e.customer_id=$source${index} AND ${predicate} ORDER BY e.order_date DESC,e.id DESC LIMIT $branchLimit)`;
    });
    keys = branches.length ? h.rows(db, `SELECT id FROM (${branches.join(' UNION ALL ')}) ORDER BY date DESC,id DESC LIMIT $limit OFFSET $offset`,
      { ...params, $branchLimit: offset + pageSize, $limit: pageSize, $offset: offset }) : [];
  }
  const rows = h.readSummaries(db, keys);
  return { ...empty, rows, total, page, pageCount, summary: { total } };
}
module.exports = { queryMobileCustomerOrders };
