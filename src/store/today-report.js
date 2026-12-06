'use strict';
const crypto = require('node:crypto');
const { checkedMinor, minorToDecimal, moneyContext } = require('../shared/money');
const { canonicalGoodsDisplayName } = require('../shared/goods-name');
const { businessInstant } = require('../shared/business-time');
const { recognizedReturnsSql } = require('./financial-events');
const PAGE_SIZE = 256, MAX_BATCH_BYTES = 2 * 1024 * 1024, MAX_COLLECT_BYTES = 8 * 1024 * 1024;
const clean = value => String(value ?? '').trim();
const AMOUNTS = {
  overviewByCurrency: ['salesAmount','payableAmount','newArrearsAmount','cashReceived','prepaymentDeduction','commissionDeduction','returnDeduction','totalReceived','returnAmount','netSalesAmount'],
  orderPaymentRows: ['orderAmount','payableAmount','paidAmount','arrearsAmount','todayCashAmount','todayPrepaymentDeduction','todayCommissionDeduction','todayReturnDeduction','todayReceivedAmount','cumulativeReceivedAmount','currentArrearsAmount'],
  returnItems: ['unitPrice','amount','grossReturnAmount','receivableReduction','returnAccountCreditAmount','offlineRefundAmount','commissionBenefitRetained','commissionBalanceRestored'], products: ['salesAmount','receivedAmount','returnAmount','netSalesAmount'],
  productSummary: ['salesAmount','receivedAmount','returnAmount','netSalesAmount'],
  inventory: ['price'], customers: ['salesAmount','payableAmount','receivedAmount','arrearsAmount','returnAmount']
};

// One read transaction produces compact TEMP tables, then bounded keyset pages.
// No whole-ledger copy, compatibility payload or renderer business array is used.
async function queryTodayReport(db, h, options = {}) {
  const date = clean(options.date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Object.assign(new Error('日报日期无效。'), { code: 'REPORT_PERIOD_INVALID' });
  businessInstant(date, 'UTC');
  const next = new Date(date + 'T00:00:00.000Z'); next.setUTCDate(next.getUTCDate() + 1);
  // Keep the exclusive bound ordered after the final supported four-digit day.
  const end = next.getUTCFullYear() > 9999 ? '9999-12-32' : next.toISOString().slice(0, 10);
  const params = { $start: date, $end: end, $defaultCurrency: moneyContext(h.currencyCode).currencyCode };
  const suppliedScope = options.scopeSalesReps;
  if (suppliedScope !== undefined && suppliedScope !== null && !Array.isArray(suppliedScope)) {
    throw Object.assign(new Error('日报销售权限范围无效。'), { code: 'REPORT_SCOPE_INVALID' });
  }
  const scope = suppliedScope == null ? null : [...new Set(suppliedScope.map(value => clean(value).toLowerCase()).filter(Boolean))];
  const scopeSql = column => {
    if (scope === null) return '';
    if (!scope.length) return ' AND 1=0';
    const keys = scope.map((value, index) => { params['$rep' + index] = value; return '$rep' + index; });
    return ` AND ${column} IN (${keys.join(',')})`;
  };
  const prefix = 'today_' + crypto.randomBytes(8).toString('hex') + '_', tables = [];
  const highlights = new Map();
  const table = key => prefix + key;
  const create = (key, select) => {
    const name = table(key); tables.push(name); db.run(`CREATE TEMP TABLE ${name} AS ${select}`, params); return name;
  };
  const inDay = column => `${column}>=$start AND ${column}<$end`;
  const currency = alias => `COALESCE(NULLIF(${alias}.money_currency_code,''),NULLIF(json_extract(${alias}.payload_json,'$.currencyCode'),''),json_extract(${alias}.payload_json,'$.commissionCurrencyCode'))`;
  const names = (name, current, category) => canonicalGoodsDisplayName({ snapshotName: name, name: current, categoryName: category });
  if (db.native) db.native.function('today_report_goods_name', { deterministic: true }, names);
  else db.create_function('today_report_goods_name', names);
  const report = { date, amountFormatVersion: 2, amountEncoding: 'decimal', currencyCode: null, sections: {}, streamed: typeof options.onReportBatch === 'function' };
  let collectedBytes = 0;
  const check = () => options.assertCurrent?.();
  const emit = async (section, rows, total, processed) => {
    check();
    const batch = { section, rows, total, processed, date, amountFormatVersion: 2, amountEncoding: 'decimal' };
    if (report.streamed) await options.onReportBatch(batch);
    else {
      collectedBytes += Buffer.byteLength(JSON.stringify(rows));
      if (collectedBytes > MAX_COLLECT_BYTES) throw Object.assign(new Error('日报数据需要分批导出。'), { code: 'REPORT_STREAM_REQUIRED' });
      (report[section] ||= []).push(...rows);
    }
    check();
  };
  const publish = async (section, select) => {
    check(); const name = create('out_' + section, select);
    const total = Number(h.scalar(db, `SELECT COUNT(*) FROM ${name}`, {}, 0));
    report.sections[section] = { total };
    if (!total) { await emit(section, [], 0, 0); return; }
    let after = 0, processed = 0;
    const pageSize = Math.min(PAGE_SIZE, Math.max(1, Math.trunc(Number(options.batchSize) || PAGE_SIZE)));
    while (processed < total) {
      check();
      const page = h.rows(db, `SELECT rowid AS __cursor,* FROM ${name} WHERE rowid>$after ORDER BY rowid LIMIT $limit`, { $after: after, $limit: pageSize });
      if (!page.length) throw new Error('日报分页不完整。');
      after = page[page.length - 1].__cursor;
      let batch = [], bytes = 2;
      for (const source of page) {
        const { __cursor, ...row } = source;
        if (!clean(row.currencyCode)) throw Object.assign(new Error('日报记录缺少已确认币种。'), { code: 'MONEY_CURRENCY_MISSING' });
        row.currencyCode = moneyContext(row.currencyCode).currencyCode;
        for (const field of AMOUNTS[section]) if (row[field] !== null && row[field] !== undefined) {
          row[field] = minorToDecimal(checkedMinor(typeof row[field] === 'string' ? BigInt(row[field]) : row[field]), row.currencyCode);
        }
        if(section==='overviewByCurrency')row.productHighlights=highlights.get(row.currencyCode) || [];
        const rowBytes = Buffer.byteLength(JSON.stringify(row)) + 1;
        if (rowBytes > MAX_BATCH_BYTES) throw Object.assign(new Error('日报单行内容过大，请核对商品或客户名称。'), { code: 'REPORT_ROW_TOO_LARGE' });
        if (batch.length && bytes + rowBytes > MAX_BATCH_BYTES) { processed += batch.length; await emit(section, batch, total, processed); batch = []; bytes = 2; }
        batch.push(row); bytes += rowBytes;
      }
      if (batch.length) { processed += batch.length; await emit(section, batch, total, processed); }
    }
    db.run(`DROP TABLE ${name}`);
  };
  if (!h.inReadTransaction) db.run('BEGIN DEFERRED');
  try {
    check();
    const payments = create('payments', `SELECT p.id,p.order_id AS orderId,p.order_no AS orderNo,p.customer_id AS customerId,
      p.customer,p.customer_key AS customerKey,p.sales_rep AS salesRep,p.pay_time AS payTime,
      ${currency('o')} AS currencyCode,p.amount,p.cash_amount AS cashAmount,p.prepayment_deduction AS prepaymentDeduction,
      p.commission_deduction AS commissionDeduction,p.return_deduction AS returnDeduction,p.method
      FROM order_payment p JOIN sales_order o ON o.id=p.order_id
      WHERE p.recorded_action=1 AND COALESCE(p.deleted_at,'')=''
        AND COALESCE(json_extract(p.payload_json,'$.reversal'),0)=0 AND COALESCE(json_extract(p.payload_json,'$.restoration'),0)=0
        AND ${inDay('p.pay_time')}${scopeSql('p.sales_rep_key')}`);
    db.run(`CREATE INDEX ${table('payment_order')} ON ${payments}(orderId)`);
    const eventOrders = create('orders', `WITH selected_order_ids AS (
      SELECT o.id FROM sales_order o WHERE o.financial_effective=1 AND (o.deleted_at IS NULL OR o.deleted_at='')
        AND ${inDay('o.accounting_date')}${scopeSql('o.sales_rep_key')}
      UNION SELECT orderId FROM ${payments}
    ) SELECT o.id,o.order_no AS orderNo,o.accounting_date AS accountingDate,
      o.customer_id AS customerId,o.customer,o.customer_key AS customerKey,o.sales_rep AS salesRep,
      ${currency('o')} AS currencyCode,o.quantity,o.order_amount AS orderAmount,o.payable_amount AS payableAmount,
      o.paid_amount AS paidAmount,o.arrears_amount AS arrearsAmount,o.status,
      CASE WHEN ${inDay('o.accounting_date')} AND COALESCE(o.deleted_at,'')='' THEN 1 ELSE 0 END AS isTodayOrder
      FROM selected_order_ids selected JOIN sales_order o ON o.id=selected.id
      WHERE o.financial_effective=1${scopeSql('o.sales_rep_key')}`);
    db.run(`CREATE INDEX ${table('order_id')} ON ${eventOrders}(id)`);
    const items = create('items', `SELECT i.id,i.order_id AS orderId,i.goods_id AS goodsId,i.item_name AS itemName,i.size,i.color,
      i.unit_price AS unitPrice,i.quantity,i.amount,o.currencyCode FROM ${eventOrders} o
      JOIN sales_order_item i ON i.order_id=o.id WHERE o.isTodayOrder=1`);
    const allocations = create('allocations', `SELECT a.id,a.goods_id AS goodsId,COALESCE(NULLIF(a.item_name,''),i.item_name,'') AS itemName,
      COALESCE(i.size,'') AS size,COALESCE(i.color,'') AS color,a.payment_amount AS receivedAmount,p.currencyCode
      FROM ${payments} p JOIN order_payment_item_allocation a ON a.payment_id=p.id
      LEFT JOIN sales_order_item i ON i.order_id=a.order_id AND i.line_id=a.order_line_id`);
    const returns = create('returns', `SELECT r.id,r.return_no AS returnNo,r.return_date AS returnDate,r.recognition_date AS recognitionDate,r.source_order_no AS sourceOrderNo,
      r.customer_id AS customerId,r.customer,r.customer_key AS customerKey,r.sales_rep AS salesRep,${currency('r')} AS currencyCode,
      r.quantity,COALESCE(json_extract(r.payload_json,'$.grossReturnAmount'),
        (SELECT SUM(COALESCE(json_extract(value,'$.amount'),json_extract(value,'$.unitPrice')*json_extract(value,'$.quantity'))) FROM json_each(r.payload_json,'$.items')),
        r.deduction_amount,0) AS deductionAmount,
      CASE WHEN json_extract(r.payload_json,'$.returnSettlementVersion')=1 THEN COALESCE(json_extract(r.payload_json,'$.receivableReduction'),r.receivable_reduction,0)
        ELSE COALESCE(r.receivable_reduction,0) END AS receivableReduction,
      CASE WHEN json_extract(r.payload_json,'$.returnSettlementVersion')=1 OR json_extract(r.payload_json,'$.fundsSettlementVersion')=1
        THEN COALESCE(json_extract(r.payload_json,'$.returnAccountCreditAmount'),r.deduction_amount,0)
        ELSE COALESCE(NULLIF(r.deduction_amount,0),json_extract(r.payload_json,'$.grossReturnAmount'),0) END AS returnAccountCreditAmount,
      COALESCE(json_extract(r.payload_json,'$.offlineRefundAmount'),0) AS offlineRefundAmount,
      COALESCE(json_extract(r.payload_json,'$.commissionBenefitRetained'),0) AS commissionBenefitRetained,
      COALESCE(json_extract(r.payload_json,'$.commissionBalanceRestored'),json_extract(r.payload_json,'$.fundsSettlement.commissionBalanceRestored'),0) AS commissionBalanceRestored,
      CASE WHEN COALESCE(json_extract(r.payload_json,'$.offlineRefundAmount'),0)>0 THEN '线下实际退款'
        WHEN (CASE WHEN json_extract(r.payload_json,'$.returnSettlementVersion')=1 OR json_extract(r.payload_json,'$.fundsSettlementVersion')=1
          THEN COALESCE(json_extract(r.payload_json,'$.returnAccountCreditAmount'),r.deduction_amount,0)
          ELSE COALESCE(NULLIF(r.deduction_amount,0),json_extract(r.payload_json,'$.grossReturnAmount'),0) END)>0 THEN '进入退货账户'
        WHEN COALESCE(json_extract(r.payload_json,'$.receivableReduction'),r.receivable_reduction,0)>0 THEN '冲减原订单欠款'
        ELSE '退货调整' END AS method FROM ${recognizedReturnsSql} r
      WHERE ${inDay('r.recognition_date')} AND r.id IN (SELECT id FROM return_order WHERE ${inDay('return_date')}
        UNION ALL SELECT early.id FROM sales_order parent JOIN return_order early ON early.source_order_no=parent.order_no WHERE ${inDay('parent.accounting_date')})${scopeSql('r.sales_rep_key')}`);
    db.run(`CREATE INDEX ${table('return_id')} ON ${returns}(id)`);
    const returnedItems = create('return_items', `SELECT i.id,i.return_id AS returnId,i.goods_id AS goodsId,i.item_name AS itemName,i.size,i.color,
      i.unit_price AS unitPrice,i.quantity,i.amount,r.currencyCode FROM ${returns} r JOIN return_order_item i ON i.return_id=r.id
      WHERE COALESCE(i.deleted_at,'')=''`);
    const catalogue = create('catalogue', `${h.goodsCategoryPathCte()} SELECT g.id AS goodsId,g.name,g.size,g.color,g.price,g.discount,g.stock,g.warn,g.status,
      g.customer_commission_rate AS customerCommissionRate,COALESCE(NULLIF(g.money_currency_code,''),$defaultCurrency) AS currencyCode,g.sort_order AS productPriority,
      cp.path AS categoryName,COALESCE(cp.priority_path,'~') AS categoryPriority FROM goods g LEFT JOIN category_path cp ON cp.id=g.category_id`);
    db.run(`CREATE INDEX ${table('catalogue_id')} ON ${catalogue}(goodsId)`);
    const productOrder = alias => `${alias}.categoryPriority,${h.goodsColorPriorityValueSql(alias + '.color')},${alias}.color COLLATE NOCASE,
      ${h.goodsSizeOrderSql(alias + '.size')},${alias}.size COLLATE NOCASE,${alias}.productPriority,${alias}.itemName COLLATE NOCASE,${alias}.goodsId,${alias}.currencyCode`;
    const productStats=create('product_stats', `WITH source AS (
      SELECT goodsId,itemName,size,color,currencyCode,quantity AS salesQuantity,amount AS salesAmount,0 AS receivedAmount,0 AS returnQuantity,0 AS returnAmount FROM ${items}
      UNION ALL SELECT goodsId,itemName,size,color,currencyCode,0,0,receivedAmount,0,0 FROM ${allocations}
      UNION ALL SELECT goodsId,itemName,size,color,currencyCode,0,0,0,quantity,amount FROM ${returnedItems}
    ), grouped AS (SELECT goodsId,itemName,size,color,currencyCode,SUM(salesQuantity) AS salesQuantity,money_sum(salesAmount) AS salesAmount,
      money_sum(receivedAmount) AS receivedAmount,SUM(returnQuantity) AS returnQuantity,money_sum(returnAmount) AS returnAmount FROM source
      GROUP BY currencyCode,goodsId,itemName,size,color), display_names AS (
      SELECT s.*,today_report_goods_name(s.itemName,g.name,g.categoryName) AS displayName,
        COALESCE(g.categoryPriority,'~') AS categoryPriority,COALESCE(g.productPriority,9007199254740991) AS productPriority
      FROM grouped s LEFT JOIN ${catalogue} g ON g.goodsId=s.goodsId)
      SELECT goodsId,displayName AS itemName,size,color,currencyCode,MIN(categoryPriority) AS categoryPriority,MIN(productPriority) AS productPriority,
        SUM(salesQuantity) AS salesQuantity,money_sum(salesAmount) AS salesAmount,money_sum(receivedAmount) AS receivedAmount,
        SUM(returnQuantity) AS returnQuantity,money_sum(returnAmount) AS returnAmount
      FROM display_names GROUP BY currencyCode,goodsId,displayName,size,color`);
    const families=create('product_families', `SELECT itemName,currencyCode,MIN(goodsId) AS goodsId,MIN(categoryPriority) AS categoryPriority,
      MIN(productPriority) AS productPriority,SUM(salesQuantity) AS salesQuantity,money_sum(salesAmount) AS salesAmount,
      money_sum(receivedAmount) AS receivedAmount,SUM(returnQuantity) AS returnQuantity,money_sum(returnAmount) AS returnAmount,
      SUM(salesQuantity)-SUM(returnQuantity) AS netSalesQuantity,money_difference(money_sum(salesAmount),money_sum(returnAmount)) AS netSalesAmount
      FROM ${productStats} GROUP BY itemName,currencyCode`);
    db.run(`CREATE INDEX ${table('family_order')} ON ${families}(currencyCode,categoryPriority,productPriority,itemName,goodsId)`);
    for(const group of h.rows(db,`SELECT DISTINCT currencyCode FROM ${families}`,params)) {
      const currencyCode=moneyContext(group.currencyCode).currencyCode;
      const rows=h.rows(db,`SELECT itemName,salesQuantity,salesAmount FROM ${families} WHERE currencyCode=$highlightCurrency AND salesQuantity>0
        ORDER BY categoryPriority,productPriority,itemName COLLATE NOCASE,goodsId LIMIT 8`,{...params,$highlightCurrency:currencyCode});
      highlights.set(currencyCode,rows.map(row=>({...row,salesAmount:minorToDecimal(checkedMinor(typeof row.salesAmount==='string'?BigInt(row.salesAmount):row.salesAmount),currencyCode)})));
    }
    await publish('overviewByCurrency', `WITH events AS (
      SELECT currencyCode,1 AS orderCount,quantity AS salesQuantity,orderAmount AS salesAmount,payableAmount,
        arrearsAmount AS newArrearsAmount,0 AS cashReceived,0 AS prepaymentDeduction,0 AS commissionDeduction,0 AS returnDeduction,
        0 AS totalReceived,0 AS returnCount,0 AS returnQuantity,0 AS returnAmount FROM ${eventOrders} WHERE isTodayOrder=1
      UNION ALL SELECT currencyCode,0,0,0,0,0,cashAmount,prepaymentDeduction,commissionDeduction,returnDeduction,amount,0,0,0 FROM ${payments}
      UNION ALL SELECT currencyCode,0,0,0,0,0,0,0,0,0,0,1,quantity,deductionAmount FROM ${returns})
      SELECT currencyCode,SUM(orderCount) AS orderCount,SUM(salesQuantity) AS salesQuantity,
        ${AMOUNTS.overviewByCurrency.filter(field=>field!=='netSalesAmount').map(field => `money_sum(${field}) AS ${field}`).join(',')},
        SUM(returnCount) AS returnCount,SUM(returnQuantity) AS returnQuantity,
        SUM(salesQuantity)-SUM(returnQuantity) AS netSalesQuantity,money_difference(money_sum(salesAmount),money_sum(returnAmount)) AS netSalesAmount FROM events GROUP BY currencyCode
      UNION ALL SELECT $defaultCurrency,${Array(15).fill('0').join(',')} WHERE NOT EXISTS(SELECT 1 FROM events)
      ORDER BY currencyCode`);
    await publish('orderPaymentRows', `WITH paid AS (SELECT orderId,COUNT(*) AS count,MIN(payTime) AS firstPaymentTime,MAX(payTime) AS lastPaymentTime,
      GROUP_CONCAT(DISTINCT method) AS methods,money_sum(cashAmount) AS cashAmount,money_sum(prepaymentDeduction) AS prepaymentDeduction,
      money_sum(commissionDeduction) AS commissionDeduction,money_sum(returnDeduction) AS returnDeduction,money_sum(amount) AS amount
      FROM ${payments} GROUP BY orderId)
      SELECT o.*,CASE WHEN o.isTodayOrder=1 AND p.count>0 THEN '今日下单并收款' WHEN o.isTodayOrder=1 THEN '今日下单' ELSE '历史订单今日收款' END AS eventType,
        COALESCE(p.count,0) AS todayPaymentCount,p.firstPaymentTime,p.lastPaymentTime,p.methods AS paymentMethods,
        COALESCE(p.cashAmount,0) AS todayCashAmount,COALESCE(p.prepaymentDeduction,0) AS todayPrepaymentDeduction,
        COALESCE(p.commissionDeduction,0) AS todayCommissionDeduction,COALESCE(p.returnDeduction,0) AS todayReturnDeduction,
        COALESCE(p.amount,0) AS todayReceivedAmount,o.paidAmount AS cumulativeReceivedAmount,o.arrearsAmount AS currentArrearsAmount
      FROM ${eventOrders} o LEFT JOIN paid p ON p.orderId=o.id ORDER BY COALESCE(p.lastPaymentTime,o.accountingDate),o.id`);
    await publish('returnItems', `SELECT r.id AS returnId,r.returnDate,r.recognitionDate,r.returnNo,r.sourceOrderNo,r.customer,r.salesRep,r.currencyCode,
      i.goods_id AS goodsId,today_report_goods_name(i.item_name,g.name,g.categoryName) AS itemName,i.size,i.color,
      COALESCE(i.quantity,r.quantity) AS quantity,i.unit_price AS unitPrice,COALESCE(i.amount,r.deductionAmount) AS amount,r.deductionAmount AS grossReturnAmount,
      r.receivableReduction,r.returnAccountCreditAmount,r.offlineRefundAmount,r.commissionBenefitRetained,r.commissionBalanceRestored,r.method
      FROM ${returns} r LEFT JOIN return_order_item i ON i.return_id=r.id AND COALESCE(i.deleted_at,'')=''
      LEFT JOIN ${catalogue} g ON g.goodsId=i.goods_id ORDER BY r.returnDate,r.id,i.line_index,i.id`);
    await publish('productSummary',`SELECT itemName,currencyCode,salesQuantity,salesAmount,receivedAmount,returnQuantity,returnAmount,netSalesQuantity,netSalesAmount
      FROM ${families} ORDER BY categoryPriority,productPriority,itemName COLLATE NOCASE,goodsId,currencyCode`);
    await publish('products', `
      SELECT goodsId,itemName,size,color,currencyCode,salesQuantity,salesAmount,receivedAmount,returnQuantity,returnAmount,
        salesQuantity-returnQuantity AS netSalesQuantity,money_difference(salesAmount,returnAmount) AS netSalesAmount
      FROM ${productStats} d ORDER BY ${productOrder('d')}`);
    await publish('inventory', `SELECT g.goodsId,g.currencyCode,today_report_goods_name('',g.name,g.categoryName) AS itemName,
      g.size,g.color,g.stock,g.warn,g.price,g.discount,g.customerCommissionRate,g.status
      FROM ${catalogue} g ORDER BY g.categoryPriority,${h.goodsColorPriorityValueSql('g.color')},g.color COLLATE NOCASE,
        ${h.goodsSizeOrderSql('g.size')},g.size COLLATE NOCASE,g.productPriority,g.name COLLATE NOCASE,g.goodsId`);
    await publish('customers', `WITH events AS (
      SELECT customerId,customerKey,customer,salesRep,currencyCode,1 AS orderCount,orderAmount AS salesAmount,payableAmount,
        0 AS receivedAmount,arrearsAmount,0 AS returnAmount FROM ${eventOrders} WHERE isTodayOrder=1
      UNION ALL SELECT customerId,customerKey,customer,salesRep,currencyCode,0,0,0,amount,0,0 FROM ${payments}
      UNION ALL SELECT customerId,customerKey,customer,salesRep,currencyCode,0,0,0,0,0,deductionAmount FROM ${returns})
      SELECT customerId,customerKey,MIN(customer) AS customer,MIN(salesRep) AS salesRep,currencyCode,SUM(orderCount) AS orderCount,
        money_sum(salesAmount) AS salesAmount,money_sum(payableAmount) AS payableAmount,money_sum(receivedAmount) AS receivedAmount,
        money_sum(arrearsAmount) AS arrearsAmount,money_sum(returnAmount) AS returnAmount FROM events
      GROUP BY currencyCode,customerId,customerKey ORDER BY currencyCode,CAST(money_sum(salesAmount) AS INTEGER) DESC,customer COLLATE NOCASE,customerId`);
    check(); if (!h.inReadTransaction) db.run('COMMIT');
    if (!report.streamed) {
      report.overview = report.overviewByCurrency?.length === 1 ? report.overviewByCurrency[0] : null;
      report.orders = (report.orderPaymentRows || []).filter(row => row.isTodayOrder);
    }
    return report;
  } catch (error) { if (!h.inReadTransaction) try { db.run('ROLLBACK'); } catch {} throw error; }
  finally { for (const name of tables.reverse()) { try { db.run(`DROP TABLE IF EXISTS ${name}`); } catch {} } }
}
module.exports = { queryTodayReport, AMOUNTS, PAGE_SIZE, MAX_BATCH_BYTES, MAX_COLLECT_BYTES };
