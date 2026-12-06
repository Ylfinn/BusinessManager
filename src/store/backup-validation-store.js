'use strict';
// The existing business validators can operate on disk-backed iterators and
// indexes without retaining all orders, payments or running balances in V8.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const { serialize, deserialize } = require('node:v8');
const native = require('./backup-native');
const CONTEXT = Symbol('backup-validation-context');
const encodedKey = key => JSON.stringify([typeof key, key === undefined ? null : key]);
const decodedKey = text => { const [type, value] = JSON.parse(text); return type === 'undefined' ? undefined : value; };
const cacheCost = (key, value) => Buffer.byteLength(key) + Buffer.byteLength(value);

class Rows {
  constructor(factory, count = null) { this.factory = factory; this.count = count; }
  [Symbol.iterator]() { return this.factory(); }
  *entries() { let index=0; for (const row of this) yield [index++,row]; }
  get length() { if (this.count) return this.count(); let count = 0; for (const _row of this) count++; return count; }
  map(fn) { const source = this; return new Rows(function* () { let index = 0; for (const row of source) yield fn(row, index++); }, this.count); }
  filter(fn) { const source = this; return new Rows(function* () { let index = 0; for (const row of source) if (fn(row, index++)) yield row; }); }
  reduce(fn, initial) { let value = initial, index = 0; for (const row of this) value = fn(value, row, index++); return value; }
  find(fn) { for (const row of this) if (fn(row)) return row; }
  some(fn) { for (const row of this) if (fn(row)) return true; return false; }
  every(fn) { for (const row of this) if (!fn(row)) return false; return true; }
  forEach(fn) { let index = 0; for (const row of this) fn(row, index++); }
}

class DiskMap {
  constructor(context, entries = []) {
    this.context = context; this.name = 'validation_map_' + (++context.sequence); this.cache = new Map(); this.cacheBytes = 0;
    const db = context.scratch;
    db.run(`CREATE TABLE ${this.name}(sequence INTEGER PRIMARY KEY AUTOINCREMENT,key TEXT NOT NULL UNIQUE,value BLOB NOT NULL)`);
    this.select = db.native.prepare(`SELECT value FROM ${this.name} WHERE key=?`);
    this.contains = db.native.prepare(`SELECT 1 AS present FROM ${this.name} WHERE key=?`);
    this.put = db.native.prepare(`INSERT INTO ${this.name}(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
    this.remove = db.native.prepare(`DELETE FROM ${this.name} WHERE key=?`);
    for (const [key, value] of entries) this.set(key, value);
  }
  get size() { return Number(this.context.scratch.native.prepare(`SELECT COUNT(*) AS n FROM ${this.name}`).get().n); }
  get(key) {
    const encoded = encodedKey(key);
    let value = this.cache.get(encoded);
    if (value === undefined) value = this.select.get(encoded)?.value;
    if (value === undefined) return undefined;
    if (this.cache.has(encoded)) this.cacheBytes -= cacheCost(encoded, this.cache.get(encoded));
    this.cache.delete(encoded);
    const bytes = cacheCost(encoded, value);
    if (bytes <= 1024 * 1024) { this.cache.set(encoded, value); this.cacheBytes += bytes; }
    while (this.cache.size > 256 || this.cacheBytes > 4 * 1024 * 1024) { const first = this.cache.keys().next().value; this.cacheBytes -= cacheCost(first, this.cache.get(first)); this.cache.delete(first); }
    return deserialize(value);
  }
  has(key) { const encoded=encodedKey(key); return this.cache.has(encoded) || Boolean(this.contains.get(encoded)); }
  set(key, value) {
    const encoded = encodedKey(key), bytes = serialize(value);
    this.put.run(encoded, bytes); if (this.cache.has(encoded)) this.cacheBytes -= cacheCost(encoded, this.cache.get(encoded)); this.cache.delete(encoded); return this;
  }
  delete(key) { const encoded = encodedKey(key); if (this.cache.has(encoded)) this.cacheBytes -= cacheCost(encoded, this.cache.get(encoded)); this.cache.delete(encoded); return Boolean(this.remove.run(encoded).changes); }
  *entries() {
    const next = this.context.scratch.native.prepare(`SELECT sequence,key,value FROM ${this.name} WHERE sequence>? ORDER BY sequence LIMIT 1`);
    let sequence = 0, row;
    // Validators may fill another accumulator, or update this Map, while
    // iterating. Native SQLite cannot write while an iterator is suspended.
    while ((row=next.get(sequence))) { sequence=row.sequence; yield [decodedKey(row.key),deserialize(row.value)]; }
  }
  *values() { for (const [, value] of this.entries()) yield value; }
  *keys() { for (const [key] of this.entries()) yield key; }
  [Symbol.iterator]() { return this.entries(); }
}
class DiskSet {
  constructor(context, values = []) { this.map = new DiskMap(context); for (const value of values) this.add(value); }
  get size() { return this.map.size; }
  add(value) { this.map.set(value, true); return this; }
  has(value) { return this.map.has(value); }
  delete(value) { return this.map.delete(value); }
  values() { return this.map.keys(); }
  [Symbol.iterator]() { return this.values(); }
}

function createValidationTables(db, { tableNames = null, workDirectory = null } = {}) {
  tableNames ||= native.sqlRows(db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map(row => row.name);
  const ownDirectory = workDirectory === null;
  workDirectory ||= fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-backup-validation-'));
  fs.mkdirSync(workDirectory, { recursive: true });
  const file = path.join(workDirectory, 'validation-' + crypto.randomUUID() + '.sqlite');
  const scratch = native.openNativeDatabase(file);
  // Disposable verification state is rebuilt after interruption. These flags
  // apply only to this new temporary file, never to the source/candidate ledger.
  scratch.run('PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; BEGIN IMMEDIATE');
  const context = { db, scratch, sequence: 0, indexes: new Map(), groups: new Map(), names: new Set(tableNames) };
  const tables = Object.create(null);
  Object.defineProperty(tables, CONTEXT, { value: context });
  for (const table of tableNames) tables[table] = new Rows(
    () => db.iterate('SELECT * FROM ' + native.quoted(table) + ' ORDER BY ' + native.tableOrder(db, table)),
    () => Number(native.scalar(db, 'SELECT COUNT(*) FROM ' + native.quoted(table), {}, 0))
  );
  return { tables, context, close() {
    try { scratch.run('ROLLBACK'); } finally { scratch.close(); }
    context.indexes.clear(); context.groups.clear();
    if (fs.existsSync(file)) fs.unlinkSync(file);
    if (ownDirectory) fs.rmdirSync(workDirectory);
  } };
}

function rowIndex(tables, table, column = 'id', { stringKey = false, filter = null, where = '' } = {}) {
  const context = tables[CONTEXT];
  if (!context) return new Map((tables[table] || []).filter(row => !filter || filter(row)).map(row => [stringKey ? String(row[column]) : row[column], row]));
  const id = JSON.stringify([table, column, stringKey, where]);
  if (context.indexes.has(id)) return context.indexes.get(id);
  const exists = context.names.has(table), cache = new Map(); let cacheBytes = 0;
  const definition = exists ? native.sqlRows(context.db, 'PRAGMA table_info(' + native.quoted(table) + ')').find(row => row.name === column) : null;
  const numeric = /INT/.test(definition?.type || '');
  const query = exists ? context.db.native.prepare('SELECT * FROM ' + native.quoted(table) + ' WHERE ' + native.quoted(column) + '=?' + (where ? ' AND (' + where + ')' : '') + ' ORDER BY ' + native.tableOrder(context.db, table) + ' DESC LIMIT 1') : null;
  const result = {
    get(key) {
      if (!query || key === undefined || key === null || (stringKey ? typeof key !== 'string' : numeric ? typeof key !== 'number' : typeof key !== 'string')) return undefined;
      const value = stringKey && numeric ? Number(key) : key;
      if (numeric && !Number.isSafeInteger(value)) return undefined;
      if (numeric && stringKey && String(value) !== key) return undefined;
      if (cache.has(key)) return cache.get(key).row;
      const row = query.get(value);
      if (row && (!filter || filter(row))) {
        const bytes = Object.values(row).reduce((total, value) => total + (typeof value === 'string' ? Buffer.byteLength(value) : 16), 64);
        if (bytes <= 1024 * 1024) { cache.set(key, { row, bytes }); cacheBytes += bytes; }
        while (cache.size > 256 || cacheBytes > 4 * 1024 * 1024) { const first = cache.keys().next().value; cacheBytes -= cache.get(first).bytes; cache.delete(first); }
        return row;
      }
    },
    has(key) { return this.get(key) !== undefined; },
    values: () => exists ? context.db.iterate('SELECT * FROM ' + native.quoted(table) + (where ? ' WHERE ' + where : '') + ' ORDER BY ' + native.tableOrder(context.db, table)) : [][Symbol.iterator](),
    get size() { return exists ? Number(native.scalar(context.db, 'SELECT COUNT(*) FROM (SELECT ' + native.quoted(column) + ' FROM ' + native.quoted(table) + (where ? ' WHERE ' + where : '') + ' GROUP BY ' + native.quoted(column) + ')', {}, 0)) : 0; }
  };
  context.indexes.set(id, result); return result;
}

function groupRows(tables, table, column, { stringKeys = true } = {}) {
  const context = tables[CONTEXT];
  if (!context) {
    const groups = new Map();
    for (const row of tables[table] || []) { const key = stringKeys ? String(row[column]) : row[column]; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(row); }
    return groups;
  }
  const id = table + ':' + column + ':' + stringKeys;
  if (context.groups.has(id)) return context.groups.get(id);
  if (!context.names.has(table)) return { get: () => [] };
  const numeric = /INT/.test(native.sqlRows(context.db, 'PRAGMA table_info(' + native.quoted(table) + ')').find(row => row.name === column)?.type || '');
  const validKey = key => key !== undefined && (stringKeys ? typeof key === 'string' : numeric ? typeof key === 'number' : typeof key === 'string');
  const query = 'SELECT * FROM ' + native.quoted(table) + ' WHERE ' + native.quoted(column) + '=? ORDER BY ' + native.tableOrder(context.db, table);
  const plan = native.sqlRows(context.db, 'EXPLAIN QUERY PLAN ' + query, ['']);
  let result;
  if (plan.some(row => /\bSEARCH\b/.test(row.detail || ''))) {
    const statement = context.db.native.prepare(query), count = context.db.native.prepare('SELECT COUNT(*) AS n FROM ' + native.quoted(table) + ' WHERE ' + native.quoted(column) + '=?');
    result = { get: key => validKey(key) ? new Rows(() => statement.iterate(key), () => Number(count.get(key).n)) : [] };
  } else {
    // Old ledgers may lack a child FK index. Build only a disposable lookup;
    // never add an index to or scan the original table once for every parent.
    const name = 'validation_group_' + (++context.sequence);
    context.scratch.run(`CREATE TABLE ${name}(parent TEXT NOT NULL,position INTEGER NOT NULL,value TEXT NOT NULL,PRIMARY KEY(parent,position)) WITHOUT ROWID`);
    const insert = context.scratch.native.prepare(`INSERT INTO ${name} VALUES(?,?,?)`); let position = 0;
    for (const row of tables[table]) insert.run(String(row[column]), position++, JSON.stringify(row));
    const query = context.scratch.native.prepare(`SELECT position,value FROM ${name} WHERE parent=? AND position>? ORDER BY position LIMIT 1`), count = context.scratch.native.prepare(`SELECT COUNT(*) AS n FROM ${name} WHERE parent=?`);
    result = { get: key => validKey(key) ? new Rows(function* () {
      let position=-1,row;while((row=query.get(String(key),position))) {position=row.position;yield JSON.parse(row.value);}
    }, () => Number(count.get(String(key)).n)) : [] };
  }
  context.groups.set(id, result); return result;
}

function accumulatorMap(tables, entries = []) { return tables[CONTEXT] ? new DiskMap(tables[CONTEXT], entries) : new Map(entries); }
function accumulatorSet(tables, values = []) { return tables[CONTEXT] ? new DiskSet(tables[CONTEXT], values) : new Set(values); }
function orderedRows(tables, table, column = 'id', { deduplicate = true } = {}) {
  const context = tables[CONTEXT];
  return context ? context.names.has(table) ? context.db.iterate('SELECT * FROM ' + native.quoted(table) + ' ORDER BY ' + native.quoted(column)) : []
    : (deduplicate ? [...new Map((tables[table] || []).map(row => [row[column], row])).values()] : [...(tables[table] || [])]).sort((a, b) => a[column] - b[column]);
}
function lookupRow(tables, table, columns, values) {
  const context = tables[CONTEXT];
  if (!context) return (tables[table] || []).find(row => columns.every((name, index) => row[name] === values[index]));
  if (!context.names.has(table)) return undefined;
  const id = JSON.stringify(['lookup', table, columns]);
  let query = context.indexes.get(id);
  if (!query) { query = context.db.native.prepare('SELECT * FROM ' + native.quoted(table) + ' WHERE ' + columns.map(name => native.quoted(name) + '=?').join(' AND ') + ' LIMIT 1'); context.indexes.set(id, query); }
  return query.get(...values);
}
function compositeIndex(tables, table, columns, key, decode) {
  if (!tables[CONTEXT]) return new Map((tables[table] || []).map(row => [key(row), row]));
  const context = tables[CONTEXT];
  return {
    get: value => lookupRow(tables, table, columns, decode(value)),
    get size() { return context.names.has(table) ? Number(native.scalar(context.db, 'SELECT COUNT(*) FROM (SELECT ' + columns.map(native.quoted).join(',') + ' FROM ' + native.quoted(table) + ' GROUP BY ' + columns.map(native.quoted).join(',') + ')', {}, 0)) : 0; }
  };
}
module.exports = { CONTEXT, Rows, createValidationTables, rowIndex, compositeIndex, groupRows, accumulatorMap, accumulatorSet, orderedRows, lookupRow };
