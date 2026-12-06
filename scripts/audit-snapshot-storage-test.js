'use strict';
const assert = require('node:assert/strict');
const { auditPayloadForStorage, hydrateAuditPayload, auditPayloadJson } = require('../src/store/audit-payload');

const paymentRecords = Array.from({ length: 1024 }, (_, index) => ({
  id: index + 1, amount: 100, source: '订单收款', time: '2026-10-15 08:00:00',
  allocations: Array.from({ length: 5 }, (_, item) => ({ lineId: '历史订单:' + item, paymentAmount: 20, rateSnapshot: '0.015', originalName: '历史商品名称' }))
}));
const before = { orderNo: 'SO-20261015-00001', paidAmount: 102300, paymentRecords: paymentRecords.slice(0, -1) };
const after = { ...before, paidAmount: 102400, paymentRecords };
const original = { id: 1, action: '订单收款', before, after, beforeJson: JSON.stringify(before), afterJson: JSON.stringify(after), detail: { paymentRecord: paymentRecords.at(-1) } };
const inputCopy = structuredClone(original);
const encoded = auditPayloadJson(original);
const decoded = hydrateAuditPayload(JSON.parse(encoded));
assert.deepEqual(original, inputCopy, 'Writing must not change the caller or its historical snapshots');
assert.deepEqual(decoded, original, 'All 1,024 payments, snapshots, rates and historical names must round trip');
assert.equal(decoded.beforeJson, original.beforeJson);
assert.equal(decoded.afterJson, original.afterJson);
assert(!Object.hasOwn(JSON.parse(encoded), 'before'));
assert(Buffer.byteLength(encoded) < Buffer.byteLength(JSON.stringify(original)) * 0.6, 'The proven duplicate snapshots must not be persisted twice');

for (const row of [
  { before: { amount: 1 }, beforeJson: '{"amount":2}' },
  { before: { amount: 1 }, beforeJson: '{ "amount": 1 }' },
  { after: null, afterJson: 'invalid historical spelling' },
  { before: { historicalName: '旧名' }, after: { historicalName: '新名' } },
  { id: 4, beforeJson: 'unparsed legacy record' }
]) {
  assert.deepEqual(auditPayloadForStorage(row), row, 'Differing or unproved spellings must remain intact');
  assert.deepEqual(hydrateAuditPayload(JSON.parse(auditPayloadJson(row))), row);
}
assert.deepEqual(hydrateAuditPayload({ beforeJson: 'null', afterJson: '{"n":0}' }), { beforeJson: 'null', afterJson: '{"n":0}', before: null, after: { n: 0 } });
assert.equal(auditPayloadJson(hydrateAuditPayload(JSON.parse(encoded))), encoded, 'Repeated backup/import normalization must be stable');
console.log('AUDIT_SNAPSHOT_STORAGE_PASS', JSON.stringify({ originalBytes: Buffer.byteLength(JSON.stringify(original)), storedBytes: Buffer.byteLength(encoded), payments: paymentRecords.length }));
