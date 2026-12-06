'use strict';
const { checkedMinor } = require('../shared/money');
const { canonicalGoodsDisplayName } = require('../shared/goods-name');
const { CURRENCY_SQL } = require('./order-summary-access');
const DESKTOP_MODULES = new Set(['orderManage','orderMoney','arrearsOrder','orderTrash']);
const REASON_PREVIEW_LENGTH = 240;

// Page keys already came from the trusted list predicates. This reader carries
// card/table scalars only; all business actions re-read query-detail afterwards.
function readOrderListSummaries(db, pageKeys, options, h) {
  const module = options.module, mobile = module === 'mobileOrders';
  if (!mobile && !DESKTOP_MODULES.has(module)) throw new Error('Unsupported order summary module');
  if (!pageKeys.length) return [];
  if (pageKeys.length > 500) throw new Error('Order summary page exceeds the bounded list size');
  const params = Object.fromEntries(pageKeys.map((row, index) => ['$summaryId' + index, row.id]));
  const ids = Object.keys(params).join(','), columns = h.tableColumnNames(db, 'sales_order');
  const pricing = columns.has('pricing_version') ? 's.pricing_version AS pricingVersion,s.pricing_revision AS pricingRevision,' : '1 AS pricingVersion,0 AS pricingRevision,';
  const records = h.rows(db, `SELECT s.id,s.order_no AS orderNo,s.order_date AS date,s.accounting_date AS accountingDate,
    s.customer,s.customer_id AS customerId,s.sales_rep AS salesRep,s.quantity,s.order_amount AS orderAmount,s.payable_amount AS payableAmount,
    s.paid_amount AS paidAmount,s.arrears_amount AS arrearsAmount,s.status,s.financial_effective AS financialActive,
    s.collection_processed AS collectionProcessed,s.return_receivable_reduction AS returnReceivableReduction,
    ${CURRENCY_SQL} AS currencyCode,s.commission_currency_code AS commissionCurrencyCode,
    ${pricing}
    s.created_at AS createdAt,s.updated_at AS updatedAt,s.deleted_at AS deletedAt,s.deleted_by AS deletedBy,
    CASE WHEN length(s.delete_reason)>${REASON_PREVIEW_LENGTH} THEN substr(s.delete_reason,1,${REASON_PREVIEW_LENGTH})||'…' ELSE COALESCE(s.delete_reason,'') END AS deleteReason,
    CASE WHEN length(s.delete_reason)>${REASON_PREVIEW_LENGTH} THEN 1 ELSE 0 END AS deleteReasonTruncated,
    s.voided_at AS voidedAt,s.voided_by AS voidedBy,s.restored_at AS restoredAt,s.restored_by AS restoredBy,
    EXISTS(SELECT 1 FROM order_payment p WHERE p.order_id=s.id LIMIT 1) AS hasPayments,
    EXISTS(SELECT 1 FROM return_order r WHERE r.source_order_no=s.order_no LIMIT 1) AS hasReturns
    FROM sales_order s WHERE s.id IN (${ids})`, params);
  const itemPreviewsByOrder = new Map();
  if (mobile) for (const row of h.rows(db, `SELECT s.id AS orderId,i.item_name AS itemName,i.size,i.color
      FROM sales_order s JOIN sales_order_item i ON i.id IN (
        SELECT i2.id FROM sales_order_item i2 WHERE i2.order_id=s.id ORDER BY i2.line_index,i2.id LIMIT 5
      ) WHERE s.id IN (${ids}) ORDER BY s.id,i.line_index,i.id`, params)) {
    if (!itemPreviewsByOrder.has(Number(row.orderId))) itemPreviewsByOrder.set(Number(row.orderId), []);
    itemPreviewsByOrder.get(Number(row.orderId)).push({
      itemName: canonicalGoodsDisplayName({ itemName: row.itemName || '商品', goodsName: row.itemName || '商品' }),
      size: String(row.size || '').trim(),
      color: String(row.color || '').trim()
    });
  }
  const methods = new Map();
  if (!mobile) for (const row of h.rows(db, `SELECT orderId,
      CASE WHEN length(GROUP_CONCAT(method,'、'))>${REASON_PREVIEW_LENGTH} THEN substr(GROUP_CONCAT(method,'、'),1,${REASON_PREVIEW_LENGTH})||'…' ELSE GROUP_CONCAT(method,'、') END AS paymentMethod,
      length(GROUP_CONCAT(method,'、'))>${REASON_PREVIEW_LENGTH} AS truncated FROM (
      SELECT order_id AS orderId,COALESCE(NULLIF(method,''),'本地记录') AS method,MIN(id) AS firstId
      FROM order_payment WHERE order_id IN (${ids}) AND (recorded_action=1 OR amount>0)
      GROUP BY order_id,COALESCE(NULLIF(method,''),'本地记录') ORDER BY order_id,firstId
    ) GROUP BY orderId`, params)) methods.set(Number(row.orderId), { value: row.paymentMethod, truncated: Boolean(row.truncated) });
  const accountCache = new Map(), position = new Map(pageKeys.map((row, index) => [Number(row.id), index]));
  return records.map(row => {
    const { hasPayments, hasReturns, financialActive, collectionProcessed, deleteReasonTruncated, ...fields } = row;
    for (const field of ['orderAmount','payableAmount','paidAmount','arrearsAmount','returnReceivableReduction']) fields[field] = checkedMinor(fields[field] || 0);
    const summary = { ...fields, financialDate: fields.accountingDate, financialActive: Boolean(financialActive), financialEffective: Boolean(financialActive),
      collectionProcessed: Boolean(collectionProcessed), pricingVersion: Number(fields.pricingVersion), pricingRevision: Number(fields.pricingRevision),
      orderPricingRevision: Number(fields.pricingRevision), amountFormatVersion: 2, detailsDeferred: true,
      hasPayments: Boolean(hasPayments), hasReturns: Boolean(hasReturns), deleteReasonIsPreview: true, deleteReasonTruncated: Boolean(deleteReasonTruncated) };
    if (mobile) {
      const itemPreviews = itemPreviewsByOrder.get(Number(summary.id)) || [];
      summary.itemPreviews = itemPreviews.slice(0, 4);
      summary.itemPreviewMore = itemPreviews.length > 4;
      summary.itemNamesPreview = summary.itemPreviews.map(item => item.itemName).join(' · ') + (summary.itemPreviewMore ? ' …' : '');
      summary.canDelete = false;
      summary.deletePermissionDeferred = summary.arrearsAmount > 0 && summary.paidAmount === 0 && !collectionProcessed && !hasPayments && !hasReturns
        && !['已结清','已完成','完成','paid','settled','completed'].includes(String(summary.status || '').trim().toLowerCase());
    } else {
      const payment = methods.get(Number(summary.id));
      summary.paymentMethod = payment?.value || '-'; summary.paymentMethodIsPreview = true; summary.paymentMethodTruncated = Boolean(payment?.truncated);
      h.hydrateOrderReturnAccount(db, summary, accountCache, options.filters || {});
    }
    return summary;
  }).sort((left, right) => position.get(Number(left.id)) - position.get(Number(right.id)));
}
module.exports = { readOrderListSummaries, DESKTOP_MODULES, REASON_PREVIEW_LENGTH };
