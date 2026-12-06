'use strict';
const { orderHasFinancialActivity, orderAccountingDate, orderPaymentMethodSummary } = require('./shared/mobile-order');

const MAX_ROWS = 256;
const MAX_BYTES = 4 * 1024 * 1024;
const ORDER_DETAIL_MAX_BYTES = 256 * 1024;
const PREVIEW_LENGTH = 240;
const ORDER_FIELDS = [
  'id','orderNo','date','accountingDate','financialDate','customer','customerId','salesRep','quantity',
  'orderAmount','payableAmount','paidAmount','arrearsAmount','returnReceivableReduction','status',
  'currencyCode','commissionCurrencyCode','amountFormatVersion','pricingVersion','pricingRevision','orderPricingRevision',
  'createdAt','updatedAt','createdBy','updatedBy','deletedAt','deletedBy','voidedAt','voidedBy','restoredAt','restoredBy',
  'collectionProcessed','collectionProcessedAt','financialActive','financialEffective','hasPayments','hasReturns',
  'customerReturnBalance','customerReturnReservedBalance','returnBalanceCurrencyCode','returnBalanceReviewRequired','returnBalanceReviewReason',
  'customerCommissionBalance','commissionBalanceCurrencyCode','commissionBalanceReviewRequired'
];

function rowIdentity(row = {}) {
  for (const key of ['id','orderNo','returnNo','sampleNo','adjustmentNo','username','code','deviceId']) {
    const value = row?.[key];
    if (value !== undefined && value !== null && String(value).trim()) return key + ':' + String(value).trim().toLowerCase();
  }
  return '';
}

function estimateBytes(value, maximum = Infinity) {
  // Bound both UTF-16 retained strings and their UTF-8 representation without
  // allocating a serialized copy of a large business record.
  let bytes = 0;
  const pending = [value], seen = new Set();
  while (pending.length && bytes <= maximum) {
    const entry = pending.pop();
    if (typeof entry === 'string') bytes += 16 + Math.max(entry.length * 2, Buffer.byteLength(entry));
    else if (typeof entry === 'bigint') bytes += 16 + entry.toString().length * 2;
    else if (!entry || typeof entry !== 'object') bytes += 8;
    else if (!seen.has(entry)) {
      seen.add(entry);
      if (ArrayBuffer.isView(entry)) bytes += 48 + entry.byteLength;
      else if (entry instanceof ArrayBuffer) bytes += 24 + entry.byteLength;
      else if (Array.isArray(entry)) {
        bytes += 32 + entry.length * 8;
        if (bytes <= maximum) for (const child of entry) pending.push(child);
      } else {
        const keys = Object.keys(entry);
        bytes += 48 + keys.length * 16;
        if (bytes <= maximum) for (const key of keys) { bytes += key.length * 2; pending.push(entry[key]); }
      }
    }
  }
  return bytes;
}

function orderSummary(order = {}) {
  const summary = {};
  for (const key of ORDER_FIELDS) {
    const value = order[key];
    if (value === null || ['string','number','boolean'].includes(typeof value)) summary[key] = value;
  }
  const active = order.financialActive ?? order.financialEffective ?? orderHasFinancialActivity(order);
  summary.financialActive = Boolean(active);
  summary.financialEffective = Boolean(active);
  summary.accountingDate = order.accountingDate || order.financialDate || (order.detailsDeferred ? '' : orderAccountingDate(order));
  summary.financialDate = summary.accountingDate;
  summary.hasPayments = order.hasPayments ?? Boolean(order.paymentRecords?.length);
  const method = String(order.paymentMethod || orderPaymentMethodSummary(order) || '-');
  const reason = String(order.deleteReason || '');
  summary.paymentMethod = method.length > PREVIEW_LENGTH ? method.slice(0, PREVIEW_LENGTH) + '…' : method;
  summary.deleteReason = reason.length > PREVIEW_LENGTH ? reason.slice(0, PREVIEW_LENGTH) + '…' : reason;
  summary.paymentMethodIsPreview = true;
  summary.paymentMethodTruncated = Boolean(order.paymentMethodTruncated || method.length > PREVIEW_LENGTH);
  summary.deleteReasonIsPreview = true;
  summary.deleteReasonTruncated = Boolean(order.deleteReasonTruncated || reason.length > PREVIEW_LENGTH);
  summary.detailsDeferred = true;
  return summary;
}

function mergeRows(existing = [], incoming = [], { prependNew = false, identity = rowIdentity } = {}) {
  const rows = Array.isArray(existing) ? existing.slice() : [];
  for (const row of incoming || []) {
    if (!row || typeof row !== 'object') continue;
    const key = identity(row), index = key ? rows.findIndex(item => identity(item) === key) : -1;
    if (index >= 0) rows[index] = row;
    else if (prependNew) rows.unshift(row);
    else rows.push(row);
  }
  return rows;
}

function boundRows(key, rows = [], { priorityRows = [], prependNew = false } = {}) {
  if (!Array.isArray(rows)) return [];
  const priority = new Set(priorityRows.map(rowIdentity).filter(Boolean));
  const retained = new Map();
  let bytes = 32;
  const visit = priorityOnly => {
    for (let step = 0; step < rows.length && retained.size < MAX_ROWS; step++) {
      const index = prependNew ? step : rows.length - 1 - step, row = rows[index];
      if (retained.has(index) || !row || priority.has(rowIdentity(row)) !== priorityOnly) continue;
      let value = row;
      if (key === 'orders' && estimateBytes(row, ORDER_DETAIL_MAX_BYTES) > ORDER_DETAIL_MAX_BYTES) value = orderSummary(row);
      const rowBytes = 8 + estimateBytes(value, MAX_BYTES - bytes - 8);
      if (bytes + rowBytes > MAX_BYTES) continue;
      retained.set(index, value); bytes += rowBytes;
    }
  };
  visit(true); visit(false);
  return [...retained.entries()].sort((left, right) => left[0] - right[0]).map(([, row]) => row);
}

module.exports = { MAX_ROWS, MAX_BYTES, ORDER_DETAIL_MAX_BYTES, PREVIEW_LENGTH, rowIdentity, estimateBytes, orderSummary, mergeRows, boundRows };
