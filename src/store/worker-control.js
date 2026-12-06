'use strict';
const crypto = require('node:crypto');

const LOCAL_OPERATION_TABLES = Object.freeze(['local_mutation_receipt']);
const LOCAL_OPERATION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS local_mutation_receipt (
  request_id TEXT PRIMARY KEY,
  ledger_generation TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  method TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  mutation_revision INTEGER NOT NULL,
  result_json TEXT,
  error_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_local_mutation_receipt_generation
  ON local_mutation_receipt(ledger_generation, mutation_revision);
`;

function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]));
  return value;
}
function authorityFingerprint(user, role, systemAdminRoleId) {
  const principal = {};
  for (const key of ['id','username','password','roleId','role','status','mustChangePassword','permissions','dataScope','dataPolicy','salesReps','salesRepNames','financeAccounts']) {
    if (user && Object.hasOwn(user,key)) principal[key] = user[key];
  }
  return crypto.createHash('sha256').update(JSON.stringify(sorted({ user: principal, role: role || null, systemAdminRoleId: Number(systemAdminRoleId || 0) }))).digest('hex');
}
function scopeFingerprint(value) {
  return crypto.createHash('sha256').update(JSON.stringify(sorted(value))).digest('hex');
}
function encodedResult(value, packed) {
  packed ||= require('./result-transport').packResult(value);
  const json = JSON.stringify({ __storeResultVersion: 1, packed }, (_key, item) => typeof item === 'bigint' ? { __storeBigInt: item.toString() } : item);
  const bytes = Buffer.byteLength(json);
  if (bytes > 32 * 1024 * 1024) throw Object.assign(new Error('数据库提交回执超过传输大小限制。'), { code: 'DB_RPC_PAYLOAD_LIMIT' });
  if (bytes < 65536) return json;
  const source = Buffer.from(json), compressed = require('node:zlib').deflateRawSync(source, { level: 1 });
  if (compressed.length * 4 / 3 >= source.length * 0.875) return json;
  return JSON.stringify({ __storeResultCompression: 'deflate-v1', bytes: source.length,
    sha256: crypto.createHash('sha256').update(source).digest('hex'), body: compressed.toString('base64') });
}
function decodedResult(value) {
  const parse = text => JSON.parse(text, (_key, item) => item && typeof item === 'object' && Object.keys(item).length === 1 && typeof item.__storeBigInt === 'string' ? BigInt(item.__storeBigInt) : item);
  let result = parse(value);
  if (result?.__storeResultCompression === 'deflate-v1') {
    if (!Number.isSafeInteger(result.bytes) || result.bytes <= 0 || result.bytes > 32 * 1024 * 1024 || typeof result.body !== 'string'
        || !/^[a-f0-9]{64}$/.test(result.sha256)) throw new Error('数据库提交回执压缩信息无效。');
    const expanded = require('node:zlib').inflateRawSync(Buffer.from(result.body, 'base64'), { maxOutputLength: result.bytes });
    if (expanded.length !== result.bytes || crypto.createHash('sha256').update(expanded).digest('hex') !== result.sha256) throw new Error('数据库提交回执校验失败。');
    result = parse(expanded.toString('utf8'));
  }
  return result?.__storeResultVersion === 1 && Object.hasOwn(result, 'packed') ? require('./result-transport').unpackResult(result.packed) : result;
}
module.exports = { LOCAL_OPERATION_TABLES, LOCAL_OPERATION_SCHEMA_SQL, authorityFingerprint, scopeFingerprint, encodedResult, decodedResult };
