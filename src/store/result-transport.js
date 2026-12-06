'use strict';
const { isDeepStrictEqual } = require('node:util');
const { validateData, rpcError } = require('./rpc-protocol');
const ENCODING = 'audit-json-v1';
const paths = ['auditRows','auditLog','__statePatch.appendOnly.auditLog','__statePatch.arrays.auditLog'];
const allowedPaths = new Set(paths.flatMap(value => [value, 'result.' + value, 'result.result.' + value]));
const singlePaths = new Set(['row', 'result.row', 'result.result.row']);
for (const name of singlePaths) allowedPaths.add(name);
const get = (object, parts) => parts.reduce((value, key) => value?.[key], object);
function replace(object, parts, value) {
  const [key, ...rest] = parts;
  return { ...object, [key]: rest.length ? replace(object[key], rest, value) : value };
}

// Audit APIs expose both a parsed snapshot and its JSON spelling. Transfer a
// proved identical snapshot once and reconstruct that same public result on
// receipt. The full historical audit remains unchanged in its business table.
function packResult(result) {
  let value = result;
  const snapshots = [];
  if (value && typeof value === 'object' && !Array.isArray(value)) for (const name of allowedPaths) {
    const parts = name.split('.'), source = get(value, parts);
    const single = singlePaths.has(name);
    if (single ? !source || typeof source !== 'object' || Array.isArray(source) : !Array.isArray(source)) continue;
    let changed = false;
    const rows = (single ? [source] : source).map((row, index) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
      let compact = row;
      for (const field of ['before','after']) {
        if (!Object.hasOwn(row, field) || typeof row[field + 'Json'] !== 'string') continue;
        let parsed;
        try { parsed = JSON.parse(row[field + 'Json']); } catch { continue; }
        if (!isDeepStrictEqual(row[field], parsed)) continue;
        // Do not conceal a field/prototype violation by moving it into JSON.
        validateData(parsed);
        if (compact === row) compact = { ...row };
        delete compact[field]; changed = true;
        snapshots.push({ path: name, index: single ? null : index, field });
      }
      return compact;
    });
    if (changed) value = replace(value, parts, single ? rows[0] : rows);
  }
  return { value, snapshots };
}
function unpackResult(packed) {
  if (!packed || !Object.hasOwn(packed, 'value') || !Array.isArray(packed.snapshots)) throw rpcError('DB_RPC_RESULT_ENCODING', '数据库结果编码无效。');
  let value = packed.value;
  const seen = new Set();
  for (const reference of packed.snapshots) {
    const single = singlePaths.has(reference.path);
    if (!allowedPaths.has(reference.path) || (single ? reference.index !== null : !Number.isSafeInteger(reference.index) || reference.index < 0) || !['before','after'].includes(reference.field)) throw rpcError('DB_RPC_RESULT_ENCODING', '数据库审计结果引用无效。');
    const identity = reference.path + ':' + reference.index + ':' + reference.field;
    if (seen.has(identity)) throw rpcError('DB_RPC_RESULT_ENCODING', '数据库审计结果引用重复。');
    seen.add(identity);
    const rows = get(value, reference.path.split('.')), row = single ? rows : Array.isArray(rows) && rows[reference.index];
    if (!row || Object.hasOwn(row, reference.field) || typeof row[reference.field + 'Json'] !== 'string') throw rpcError('DB_RPC_RESULT_ENCODING', '数据库审计结果来源缺失。');
    const parsed = JSON.parse(row[reference.field + 'Json']); validateData(parsed);
    row[reference.field] = parsed;
  }
  return value;
}
module.exports = { ENCODING, packResult, unpackResult };
