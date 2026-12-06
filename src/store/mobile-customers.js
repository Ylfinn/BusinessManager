'use strict';
const crypto = require('node:crypto');
const { moneyContext, checkedMinor } = require('../shared/money');
const { projectionSource } = require('./money-projection-support');
const { INDEX_NAME } = require('./mobile-customer-access');
const clean = value => String(value ?? '').trim();
const minor = value => checkedMinor(typeof value === 'string' ? BigInt(value) : value ?? 0);

function queryMobileCustomers(db, options, h) {
  const filters = options.filters || {}, actor = options.actor || {}, params = {};
  const currencyCode = moneyContext(filters.currencyCode || h.currencyCode).currencyCode;
  params.$currency = currencyCode;
  const canViewSummary = h.mobileActorCanViewCustomerSummary(actor);
  const where = ["c.name IS NOT NULL", "trim(c.name)<>''",
    "NOT EXISTS(SELECT 1 FROM customer_commission_merge m WHERE m.source_customer_id=c.id AND m.status='completed')"];
  h.appendMobileCustomerActorFilter(where, params, actor);
  if (filters.customerId !== undefined && filters.customerId !== '') {
    where.push('c.id=$selectedCustomerId'); params.$selectedCustomerId = h.number(filters.customerId, -1);
  }
  const search = clean(filters.search || filters.customer || filters.name);
  if (search) {
    params.$search = '%' + search.replace(/[!%_]/g, '!$&') + '%';
    where.push("(c.name LIKE $search ESCAPE '!' OR c.phone LIKE $search ESCAPE '!' OR c.address LIKE $search ESCAPE '!' OR c.sales_rep LIKE $search ESCAPE '!')");
  }
  for (const [field, column] of [['phone','c.phone'],['salesRep','c.sales_rep']]) if (clean(filters[field])) {
    params['$' + field] = '%' + clean(filters[field]).replace(/[!%_]/g, '!$&') + '%'; where.push(`${column} LIKE $${field} ESCAPE '!'`);
  }
  const token = 'mobile_customers_' + crypto.randomBytes(8).toString('hex'), selected = token + '_selected', members = token + '_members', financial = token + '_financial';
  const created = [];
  const create = (name, sql) => { db.run(`CREATE TEMP TABLE ${name} AS ${sql}`, params); created.push(name); };
  try {
    create(selected, `SELECT c.id,c.name,c.name_key,c.phone,c.address,c.sales_rep AS salesRep FROM customer c WHERE ${where.join(' AND ')}`);
    const selectedTotal = Number(h.scalar(db, `SELECT COUNT(*) FROM ${selected}`, {}, 0));
    const includeDetails = options.includeDetails !== false;
    let summaryArrears = 0;
    const eventWhere = [];
    if (clean(actor.type) !== 'customer') h.appendMobileOrderActorFilter(eventWhere, params, { ...actor, capabilities: { ...actor.capabilities, canViewOrders: true } }, 'e');
    const eventScope = eventWhere.length ? ' AND ' + eventWhere.join(' AND ') : '';
    if (canViewSummary && selectedTotal) {
      // Resolve only the matching owners before accessing financial history.
      // The shared canonical mapping preserves the original merge semantics.
      create(members, `WITH RECURSIVE ${h.commissionCustomerCanonicalCteDefinitions()}
        SELECT cc.sourceCustomerId,cc.canonicalCustomerId FROM commission_customer_canonical cc
        JOIN ${selected} selected ON selected.id=cc.canonicalCustomerId`);
      db.run(`CREATE INDEX ${token}_owner ON ${members}(canonicalCustomerId,sourceCustomerId)`);
      const source = projectionSource(db, 'financialCustomerMonth');
      const index = source === 'money_financial_event' ? 'idx_money_event_customer_id_currency_date' : 'idx_money_financial_customer_month_customer';
      // CROSS JOIN keeps the small owner set outermost. Each source owner then
      // seeks an indexed currency slice, never groups the whole event history.
      create(financial, `SELECT m.canonicalCustomerId AS customerId,money_sum(e.arrears) AS arrears,money_sum(e.order_count) AS orderCount,
        money_sum(e.payable_amount) AS purchaseAmount,money_sum(e.settlement_amount) AS settlementAmount,money_sum(e.quantity) AS purchasedQuantity
        FROM ${members} m CROSS JOIN ${source} e INDEXED BY ${index}
        WHERE e.customer_id=m.sourceCustomerId AND e.currency_code=$currency${eventScope} GROUP BY m.canonicalCustomerId`);
      db.run(`CREATE INDEX ${token}_financial_owner ON ${financial}(customerId)`);
      summaryArrears = minor(h.scalar(db, `SELECT money_sum(arrears) FROM ${financial}`, {}, 0));
    }
    const hasFinancial = canViewSummary && selectedTotal > 0;
    const financialJoin = hasFinancial ? `LEFT JOIN ${financial} f ON f.customerId=c.id` : '';
    const segmentWhere = hasFinancial && filters.segment === 'arrears' ? 'WHERE COALESCE(f.arrears,0)>0'
      : hasFinancial && filters.segment === 'purchased' ? 'WHERE COALESCE(f.orderCount,0)>0'
      : !hasFinancial && ['arrears','purchased'].includes(filters.segment) ? 'WHERE 1=0' : '';
    const total = Number(h.scalar(db, `SELECT COUNT(*) FROM ${selected} c ${financialJoin} ${segmentWhere}`, {}, 0));
    const pageSize = h.clampPageSize(options.pageSize || 100), pageCount = Math.max(1, Math.ceil(total / pageSize)), page = Math.min(h.clampPage(options.page), pageCount);
    const orderBy = hasFinancial && filters.sort === 'arrears' ? 'COALESCE(f.arrears,0) DESC,c.name COLLATE NOCASE,c.id'
      : hasFinancial && filters.sort === 'purchased' ? 'COALESCE(f.orderCount,0) DESC,c.name COLLATE NOCASE,c.id' : 'c.name COLLATE NOCASE,c.id';
    const summaryCounts = hasFinancial ? h.rows(db, `SELECT SUM(arrears>0) AS owingCustomers,SUM(orderCount>0) AS purchasedCustomers FROM ${financial}`)[0] || {} : {};
    const resultRows = h.rows(db, `SELECT c.id,c.name,c.phone,c.address,c.salesRep,c.name_key AS customerKey
      ${hasFinancial ? ',COALESCE(f.arrears,0) AS arrears,COALESCE(f.orderCount,0) AS orderCount,COALESCE(f.purchaseAmount,0) AS purchaseAmount,COALESCE(f.settlementAmount,0) AS settlementAmount,COALESCE(f.purchasedQuantity,0) AS purchasedQuantity' : ''}
      ${actor.type === 'customer' ? ",COALESCE((SELECT available_balance FROM customer_return_account WHERE customer_id=c.id AND currency_code=$currency),0) AS returnBalance,COALESCE((SELECT available_balance FROM customer_commission_account WHERE customer_id=c.id AND currency_code=$currency),0) AS commissionBalance" : ''}
      FROM ${selected} c ${financialJoin} ${segmentWhere}
      ORDER BY ${orderBy} LIMIT $limit OFFSET $offset`, { ...params, $limit: pageSize, $offset: (page - 1) * pageSize });
    const sampleByName = new Map();
    if (canViewSummary && includeDetails && resultRows.length) {
      const sampleParams = Object.fromEntries([...new Set(resultRows.map(row => row.customerKey))].map((name, index) => ['$name' + index, name]));
      for (const row of h.rows(db, `SELECT lower(trim(customer)) AS customerKey,SUM(quantity) AS quantity,COUNT(*) AS count
        FROM sample_record WHERE (deleted_at IS NULL OR deleted_at='') AND lower(trim(customer)) IN (${Object.keys(sampleParams).join(',')})
        GROUP BY lower(trim(customer))`, sampleParams)) sampleByName.set(row.customerKey, row);
    }
    const rows = resultRows.map(row => {
      const customer = { id: Number(row.id), name: clean(row.name), phone: clean(row.phone), address: clean(row.address), salesRep: clean(row.salesRep), currencyCode, amountFormatVersion: 2 };
      if (actor.type === 'customer') Object.assign(customer, { returnBalance: minor(row.returnBalance), commissionBalance: minor(row.commissionBalance) });
      if (canViewSummary) {
        Object.assign(customer, { arrearsAmount: minor(row.arrears), orderCount: Number(row.orderCount || 0),
          purchaseAmount: minor(row.purchaseAmount), settlementAmount: minor(row.settlementAmount), purchasedQuantity: Number(row.purchasedQuantity || 0) });
        if (!includeDetails) { customer.detailsDeferred = true; return customer; }
        const samples = sampleByName.get(row.customerKey);
        const memberProbe = h.rows(db, `SELECT sourceCustomerId FROM ${members} WHERE canonicalCustomerId=$owner LIMIT 2`, { $owner: customer.id });
        const singleSource = memberProbe.length === 1;
        const recentOrders = h.rows(db, `SELECT e.id,e.order_no AS orderNo,e.order_date AS date,e.accounting_date AS accountingDate,
          e.customer_id AS customerId,e.customer,e.sales_rep AS salesRep,e.quantity,e.order_amount AS orderAmount,e.payable_amount AS payableAmount,
          e.paid_amount AS paidAmount,e.arrears_amount AS arrearsAmount,e.status
          FROM sales_order e INDEXED BY ${INDEX_NAME}
          WHERE ${singleSource ? 'e.customer_id=$sourceCustomer' : `e.customer_id IN (SELECT sourceCustomerId FROM ${members} WHERE canonicalCustomerId=$owner)`}
            AND e.money_currency_code=$currency AND e.financial_effective=1 AND (e.deleted_at IS NULL OR e.deleted_at='')${eventScope}
          ORDER BY e.accounting_date DESC,e.id DESC LIMIT 5`, { ...params, $owner: customer.id, $sourceCustomer: singleSource ? memberProbe[0].sourceCustomerId : 0 })
          .map(order => ({ ...order, orderAmount: minor(order.orderAmount), payableAmount: minor(order.payableAmount), paidAmount: minor(order.paidAmount), arrearsAmount: minor(order.arrearsAmount),
            financialDate: order.accountingDate, currencyCode, amountFormatVersion: 2, financialActive: true, detailsDeferred: true, canDelete: false }));
        Object.assign(customer, { arrearsAmount: minor(row.arrears), orderCount: Number(row.orderCount), unreturnedSampleQuantity: Number(samples?.quantity || 0),
          unreturnedSampleRecordCount: Number(samples?.count || 0), recentOrders,
          lastOrderNo: clean(recentOrders[0]?.orderNo), lastOrderDate: clean(recentOrders[0]?.accountingDate || recentOrders[0]?.date) });
      }
      return customer;
    });
    return { rows, total, page, pageSize, pageCount, source: 'sqlite', amountFormatVersion: 2, amountEncoding: 'minor-integer', currencyCode,
      summary: { total: selectedTotal, filteredTotal: total, arrearsAmount: summaryArrears, currencyCode,
        owingCustomers: Number(summaryCounts.owingCustomers || 0), purchasedCustomers: Number(summaryCounts.purchasedCustomers || 0) } };
  } finally { for (const table of created.reverse()) { try { db.run(`DROP TABLE IF EXISTS ${table}`); } catch {} } }
}
module.exports = { queryMobileCustomers };
