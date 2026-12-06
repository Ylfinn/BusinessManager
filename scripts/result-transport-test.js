'use strict';
const assert = require('node:assert/strict'), { packResult, unpackResult } = require('../src/store/result-transport');
const { validateData } = require('../src/store/rpc-protocol');
const { encodedResult, decodedResult } = require('../src/store/worker-control');
const order = { orderNo: 'SO-fixture', paidAmount: 10240000, paymentRecords: Array.from({ length: 1024 }, (_, index) => ({
  amount: 10000, time: '2026-10-12', index, allocations: Array.from({ length: 5 }, (_, line) => Object.fromEntries([
    ['line', line], ...Array.from({ length: 35 }, (_, i) => ['field' + i, index + i])
  ]))
})) };
const audit = { id: 1, before: structuredClone(order), after: structuredClone(order),
  beforeJson: JSON.stringify(order), afterJson: JSON.stringify(order) };
const value = { order, auditRows: [audit], amount: 1024n };
assert.throws(() => validateData(value), error => error.code === 'DB_RPC_PAYLOAD_LIMIT');
const packed = packResult(value);
validateData(packed);
assert.equal(packed.snapshots.length, 2);
assert.equal(Object.hasOwn(packed.value.auditRows[0], 'before'), false);
assert.equal(Object.hasOwn(value.auditRows[0], 'before'), true, 'Packing must not mutate the business response');
assert.deepEqual(unpackResult(structuredClone(packed)), value, 'Public response fields and values must survive the compact wire representation');
const durable = encodedResult(value, packed);
assert(Buffer.byteLength(durable) < Buffer.byteLength(JSON.stringify(packed, (_key, v) => typeof v === 'bigint' ? String(v) : v)) / 2);
assert.deepEqual(decodedResult(durable), value, 'Lost-response recovery must reconstruct the original committed response');
assert.deepEqual(decodedResult('{"plain":1,"amount":{"__storeBigInt":"1024"}}'), { plain: 1, amount: 1024n }, 'Earlier JSON receipts remain readable');
const nested = { result: { __statePatch: { appendOnly: { auditLog: [audit] } } } };
assert.deepEqual(unpackResult(structuredClone(packResult(nested))), nested);
for (const detail of [{ row: audit }, { result: { row: audit } }, { result: { result: { row: audit } } }]) {
  const wire = packResult(detail); validateData(wire);
  assert(wire.snapshots.every(reference => reference.index === null));
  assert.deepEqual(unpackResult(structuredClone(wire)), detail, 'A single audit detail retains its original public fields');
  assert.deepEqual(decodedResult(encodedResult(detail, wire)), detail, 'A recovered detail uses the same encoding');
}
assert.throws(() => unpackResult({ value: { row: {} }, snapshots: [{ path: 'row', index: 0, field: 'before' }] }), error => error.code === 'DB_RPC_RESULT_ENCODING');
const mismatch = { auditRows: [{ before: { amount: 1 }, beforeJson: '{"amount":2}' }] };
assert.equal(packResult(mismatch).snapshots.length, 0, 'Differing historical spellings cannot be silently substituted');
assert.deepEqual(unpackResult(packResult(mismatch)), mismatch);
const malformed = JSON.parse(durable); malformed.sha256 = '0'.repeat(64);
assert.throws(() => decodedResult(JSON.stringify(malformed)), /校验/);
malformed.bytes = 33 * 1024 * 1024;
assert.throws(() => decodedResult(JSON.stringify(malformed)), /压缩信息/);
const duplicate = structuredClone(packed); duplicate.snapshots.push(duplicate.snapshots[0]);
assert.throws(() => unpackResult(duplicate), error => error.code === 'DB_RPC_RESULT_ENCODING');
assert.throws(() => unpackResult({ value: {}, snapshots: [{ path: '__proto__.polluted', index: 0, field: 'before' }] }), error => error.code === 'DB_RPC_RESULT_ENCODING');
const unsafeJson = '{"__proto__":{"polluted":true}}';
assert.throws(() => packResult({ auditRows: [{ before: JSON.parse(unsafeJson), beforeJson: unsafeJson }] }), error => error.code === 'DB_RPC_DATA_INVALID');
assert.equal({}.polluted, undefined);
console.log('RESULT_TRANSPORT_PASS', JSON.stringify({ receiptBytes: Buffer.byteLength(durable), compactTransportBytes: validateData(packed) }));
