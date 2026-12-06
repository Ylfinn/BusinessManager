'use strict';

const { addSafeIntegers } = require('../shared/money');
const { businessInstant } = require('../shared/business-time');
const { hydrateAuditPayload } = require('./audit-payload');

function returnCredit(record) {
  const value = record?.offlineRefundRecordOnly
    ? record.returnAccountCreditAmount ?? Number(record.deductionAmount) - Number(record.offlineRefundAmount || 0)
    : record?.deductionAmount;
  const amount = Number(value);
  return Number.isSafeInteger(amount) && amount >= 0 ? amount : null;
}

function paymentIdentity(record) {
  return JSON.stringify([record?.time, Number(record?.returnDeduction || 0), Boolean(record?.reversal), Boolean(record?.restoration),
    record?.reversalOfTime || '', record?.restorationOfTime || '']);
}

function sequenceEvents(events, auditsFor, rows, db, timeZone, sameAccount) {
  const timeline = [];
  for (const event of events) {
    if (event.balanceDelta === 0) continue;
    if (event.type === '历史期初退货余额') {
      timeline.push({ ...event, instant: -Infinity, sequence: 0, withinAction: 0 });
      continue;
    }
    const audits = auditsFor(event.no);
    if (event.type === '退货') {
      const history = audits.filter(audit => audit.data.entityType === 'returns'
        && Number(audit.data.entityId) === Number(event.sourceEntryId) && audit.data.after);
      if (!history.length || history[0].data.before) return null;
      let previous = 0;
      for (const audit of history) {
        const before = audit.data.before;
        const after = audit.data.after;
        if ((before && (returnCredit(before) !== previous || !sameAccount(before))) || (!before && previous !== 0)
          || after.returnNo !== event.no || Number(after.id) !== Number(event.sourceEntryId) || !sameAccount(after)) return null;
        const credit = returnCredit(after);
        if (credit === null) return null;
        const delta = addSafeIntegers(credit, -previous);
        if (delta) timeline.push({ ...event, balanceDelta: delta,
          instant: Date.parse(businessInstant(audit.data.createdAt, timeZone)), sequence: audit.id, withinAction: 0 });
        previous = credit;
      }
      if (previous !== event.balanceDelta) return null;
      continue;
    }
    const instant = Date.parse(businessInstant(event.time, timeZone));
    if (['订单还款', '订单删除冲销', '订单恢复抵扣'].includes(event.type)) {
      const stored = rows(db, 'SELECT payload_json,return_deduction FROM order_payment WHERE id=$id AND order_no=$no',
        { $id: event.sourceEntryId, $no: event.no })[0];
      if (!stored || Number(stored.return_deduction) !== -event.balanceDelta) return null;
      const payment = JSON.parse(stored.payload_json);
      if (Number(payment.returnDeduction || 0) !== -event.balanceDelta) return null;
      const identity = paymentIdentity(payment);
      const candidates = [];
      for (const audit of audits) {
        if (audit.data.entityType !== 'orders') continue;
        const direct = audit.data.detail?.paymentRecord;
        if (direct && paymentIdentity(direct) === identity) candidates.push({ audit, withinAction: 0 });
        if (!['订单删除', '订单恢复'].includes(audit.data.action)) continue;
        const before = audit.data.before?.paymentRecords;
        const after = audit.data.after?.paymentRecords;
        if (!Array.isArray(before) || !Array.isArray(after) || after.length <= before.length
          || before.some((record, index) => paymentIdentity(record) !== paymentIdentity(after[index]))) continue;
        after.slice(before.length).forEach((record, index) => {
          if (paymentIdentity(record) === identity) candidates.push({ audit, withinAction: index + 1 });
        });
      }
      if (candidates.length !== 1) return null;
      const { audit, withinAction } = candidates[0];
      if (payment.reversal && (audit.data.action !== '订单删除' || !audit.data.after?.deletedAt)) return null;
      if (payment.restoration && (audit.data.action !== '订单恢复' || audit.data.after?.deletedAt)) return null;
      timeline.push({ ...event, instant: Date.parse(businessInstant(audit.data.createdAt, timeZone)), sequence: audit.id, withinAction, payment });
    } else {
      timeline.push({ ...event, instant, sequence: null, withinAction: 0 });
    }
  }
  timeline.sort((left, right) => left.instant - right.instant || (left.sequence ?? 0) - (right.sequence ?? 0) || left.withinAction - right.withinAction);
  for (let index = 1; index < timeline.length; index += 1) {
    const previous = timeline[index - 1], current = timeline[index];
    if (previous.instant === current.instant && (previous.sequence == null || current.sequence == null
      || previous.sequence === current.sequence && previous.withinAction === current.withinAction)) return null;
  }
  const returnContributions = new Map();
  for (const event of timeline) {
    if (event.type !== '退货') continue;
    if (!returnContributions.has(event.no)) returnContributions.set(event.no, []);
    const contributions = returnContributions.get(event.no);
    if (event.balanceDelta > 0) {
      contributions.push(event);
      continue;
    }
    let reduction = -event.balanceDelta;
    while (reduction > 0 && contributions.length) {
      const original = contributions[contributions.length - 1];
      const removed = Math.min(reduction, original.balanceDelta);
      original.balanceDelta = addSafeIntegers(original.balanceDelta, -removed);
      reduction = addSafeIntegers(reduction, -removed);
      if (original.balanceDelta === 0) contributions.pop();
    }
    if (reduction > 0) return null;
    event.balanceDelta = 0;
  }
  const activePayments = new Map();
  for (const event of timeline) {
    if (!event.payment) continue;
    const payment = event.payment;
    const originalTime = payment.reversal ? payment.reversalOfTime : payment.restoration ? payment.restorationOfTime : payment.time;
    if (!originalTime) return null;
    const key = JSON.stringify([event.no, originalTime, Math.abs(event.balanceDelta)]);
    if (!activePayments.has(key)) activePayments.set(key, []);
    const pending = activePayments.get(key);
    if (payment.reversal) {
      const original = pending.pop();
      if (!original || event.balanceDelta <= 0 || original.balanceDelta !== -event.balanceDelta) return null;
      original.cancelled = true;
      event.cancelled = true;
    } else {
      if (event.balanceDelta >= 0) return null;
      pending.push(event);
    }
  }
  return timeline.filter(event => !event.cancelled && event.balanceDelta !== 0);
}

function inspectReturnCreditReversal(db, targets, { accounts, currencyFor, ownerId, rows, timeZone = 'Africa/Lagos' }) {
  const groups = new Map();
  for (const target of targets) {
    if (target.offlineRefundAmount > 0 || target.offlineRefund?.status === 'paid') continue;
    const credit = Number(target.creditReduction ?? target.returnAccountCreditAmount ?? target.deductionAmount) || 0;
    if (credit <= 0) continue;
    if (!Number.isSafeInteger(Number(target.customerId)) || Number(target.customerId) <= 0) return { reviewRequired: true, returnCreditUsed: credit };
    const customerId = ownerId(Number(target.customerId));
    const currencyCode = currencyFor(target);
    if (!customerId || !currencyCode) return { reviewRequired: true, returnCreditUsed: credit };
    const key = customerId + ':' + currencyCode;
    if (!groups.has(key)) groups.set(key, { customerId, currencyCode, targets: new Map() });
    groups.get(key).targets.set(target.returnNo, credit);
  }
  for (const group of groups.values()) {
    const events = [];
    let page = 1;
    let result;
    do {
      result = accounts.ledger(db, group.customerId, group.currencyCode, { page, pageSize: 500 });
      if (result.summary.reviewRequired) return { ...group, reviewRequired: true, returnCreditUsed: 0 };
      events.push(...result.rows);
      page += 1;
    } while (page <= result.pageCount);
    const total = [...group.targets.values()].reduce((amount, value) => addSafeIntegers(amount, value), 0);
    const opening = events.find(event => event.type === '历史期初退货余额');
    if (opening?.balanceDelta) {
      const source = rows(db, 'SELECT payload_json FROM customer WHERE id=$id', { $id: group.customerId })[0];
      const document = JSON.parse(source?.payload_json || '{}');
      if (opening.balanceDelta < 0 || document.returnOpeningCurrencyCode !== group.currencyCode) return {
        customerId: group.customerId, currencyCode: group.currencyCode, reviewRequired: true, returnCreditUsed: total
      };
    }
    const auditCache = new Map();
    const auditsFor = no => {
      if (!auditCache.has(no)) auditCache.set(no, rows(db,
        'SELECT id,payload_json FROM audit_log WHERE entity_no=$no ORDER BY id', { $no: no }).map(audit => ({ id: audit.id,
          data: hydrateAuditPayload(JSON.parse(audit.payload_json)) })));
      return auditCache.get(no);
    };
    let timeline;
    try { timeline = sequenceEvents(events, auditsFor, rows, db, timeZone, record => Number(record.customerId) > 0
      && ownerId(Number(record.customerId)) === group.customerId && currencyFor(record) === group.currencyCode); }
    catch { timeline = null; }
    if (!timeline) return { customerId: group.customerId, currencyCode: group.currencyCode, reviewRequired: true, returnCreditUsed: total };
    const remaining = new Map(group.targets);
    for (let index = timeline.length - 1; index >= 0; index -= 1) {
      const event = timeline[index];
      if (event.type !== '退货' || event.balanceDelta <= 0 || !remaining.has(event.no)) continue;
      const reduction = Math.min(event.balanceDelta, remaining.get(event.no));
      event.balanceDelta = addSafeIntegers(event.balanceDelta, -reduction);
      remaining.set(event.no, addSafeIntegers(remaining.get(event.no), -reduction));
    }
    if ([...remaining.values()].some(value => value !== 0)) return { customerId: group.customerId, currencyCode: group.currencyCode, reviewRequired: true, returnCreditUsed: total };
    let balance = 0;
    for (const event of timeline) {
      balance = addSafeIntegers(balance, event.balanceDelta);
      if (balance < 0) return { customerId: group.customerId, currencyCode: group.currencyCode, returnCreditUsed: -balance, deductionAmount: total, returnBalance: result.summary.availableBalance, reviewRequired: false };
    }
    if (balance !== result.summary.availableBalance - total) return { customerId: group.customerId, currencyCode: group.currencyCode, reviewRequired: true, returnCreditUsed: total };
  }
  return null;
}

module.exports = { inspectReturnCreditReversal };
