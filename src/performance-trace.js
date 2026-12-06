'use strict';
// Opt-in, local diagnostics. Never record SQL arguments, rows, credentials or
// business payloads. The production path keeps the original driver objects.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { threadId } = require('node:worker_threads');
const storage = new AsyncLocalStorage();
const directory = process.env.BUSINESS_MANAGER_PERFORMANCE_DIR;
const enabled = Boolean(directory && path.isAbsolute(directory));
const traceAllSqlStarts = process.env.BUSINESS_MANAGER_PERFORMANCE_SQL_ALL_STARTS === '1';
const MAX_FILE_BYTES = 16 * 1024 * 1024, MAX_LOG_BYTES = 256 * 1024 * 1024, MAX_SQL_GROUPS = 128;
let fileIndex = 0, fileBytes = 0, writtenBytes = 0, initialized = false, failed = false;
let traceDescriptor = null;
function closeTraceDescriptor() {
  if (traceDescriptor === null) return;
  const descriptor = traceDescriptor;
  traceDescriptor = null;
  fs.closeSync(descriptor);
}
if (enabled) process.once('exit', () => { try { closeTraceDescriptor(); } catch {} });
const label = value => String(value || '').replace(/[^A-Za-z0-9_:./-]/g, '_').slice(0, 100);
const now = () => performance.now();
const epochNow = () => performance.timeOrigin + performance.now();
function record(event) {
  if (!enabled || failed) return;
  try {
    if (!initialized) { fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); initialized = true; }
    const line = JSON.stringify({ at: epochNow(), pid: process.pid, threadId, ...event }) + '\n';
    const size = Buffer.byteLength(line);
    if (writtenBytes + size > MAX_LOG_BYTES) {
      fs.writeFileSync(path.join(directory, `trace-${process.pid}-${threadId}.overflow`), 'Performance trace reached its bounded capacity; acceptance must not treat it as complete.\n');
      failed = true; closeTraceDescriptor(); return;
    }
    if (fileBytes + size > MAX_FILE_BYTES) { closeTraceDescriptor(); fileIndex++; fileBytes = 0; }
    if (traceDescriptor === null) traceDescriptor = fs.openSync(path.join(directory, `trace-${process.pid}-${threadId}-${fileIndex}.jsonl`), 'a', 0o600);
    const bytes = Buffer.from(line, 'utf8');
    let offset = 0;
    while (offset < bytes.length) {
      const written = fs.writeSync(traceDescriptor, bytes, offset, bytes.length - offset);
      if (written <= 0) throw Object.assign(new Error('Performance trace write did not advance'), { code: 'EIO' });
      offset += written;
    }
    writtenBytes += size; fileBytes += size;
  } catch (error) {
    failed = true;
    try { closeTraceDescriptor(); } catch {}
    console.warn('[performance-trace] Local timing evidence could not be recorded:', label(error?.code || 'IO_ERROR'));
  }
}
function addStage(name, elapsed) {
  const context = storage.getStore();
  if (context) context.stages[name] = (context.stages[name] || 0) + elapsed;
}
function measure(name, callback) {
  if (!enabled) return callback();
  const start = now();
  try { return callback(); } finally { addStage(name, now() - start); }
}
async function measureAsync(name, callback) {
  if (!enabled) return callback();
  const start = now();
  try { return await callback(); } finally { addStage(name, now() - start); }
}
async function run(name, fields, callback) {
  if (!enabled) return callback();
  const context = { name: label(name), requestId: label(fields?.requestId), module: label(fields?.module), action: label(fields?.action),
    method: label(fields?.method), role: label(fields?.role), startedAt: epochNow(), stages: {}, sqlCalls: 0, sqlRows: 0, sqlChanges: 0,
    sqlMs: 0, sqlGroups: new Map(), sqlOverflowCalls: 0, parent: storage.getStore() };
  return storage.run(context, async () => {
    let errorCode, outcome;
    try { return await callback(); }
    catch (error) { errorCode = label(error?.code || error?.name || 'ERROR'); outcome = label(error?.outcome); throw error; }
    finally {
      const durationMs = epochNow() - context.startedAt;
      const { parent, sqlGroups, ...entry } = context;
      record({ kind: 'span', ...entry, durationMs, sql: [...sqlGroups.values()], errorCode, outcome });
    }
  });
}
function sqlGroup(sql, operation) {
  return { hash: crypto.createHash('sha256').update(sql).digest('hex').slice(0, 20),
    kind: label((String(sql).trim().match(/^(\w+)/) || [,'SQL'])[1]), operation };
}
function addSql(group, durationMs, count, rows = 0, changes = 0) {
  const context = storage.getStore();
  if (!context) return;
  context.sqlCalls += count; context.sqlMs += durationMs; context.sqlRows += rows; context.sqlChanges += changes;
  const key = group.hash + ':' + group.operation;
  let stats = context.sqlGroups.get(key);
  if (!stats && context.sqlGroups.size < MAX_SQL_GROUPS) {
    stats = { ...group, calls: 0, rows: 0, changes: 0, durationMs: 0 }; context.sqlGroups.set(key, stats);
  }
  if (stats) { stats.calls += count; stats.rows += rows; stats.changes += changes; stats.durationMs += durationMs; }
  else context.sqlOverflowCalls += count;
}
function instrumentStatement(statement, sql) {
  const methods = new Map(); let proxy;
  proxy = new Proxy(statement, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== 'function') return value;
    if (methods.has(key)) return methods.get(key);
    const measured = ['run','get','all','iterate'].includes(key), group = measured ? sqlGroup(sql, key) : null;
    const method = (...args) => {
      if (!measured) { const result = value.apply(target, args); return result === target ? proxy : result; }
      const start = now(); let result;
      // A cancelled/terminated reader cannot emit its final span. Retain the
      // identity of potentially broad sort/group work before entering SQLite,
      // without logging SQL text, bound values or returned business records.
      const active = storage.getStore();
      if (active && (traceAllSqlStarts || /\b(?:GROUP|ORDER)\s+BY\b/i.test(sql))) record({ ...group, sqlKind: group.kind, kind: 'sql-start', requestId: active.requestId,
        module: active.module, method: active.method });
      try { result = value.apply(target, args); return key === 'iterate' ? iterator(result, group) : result; }
      finally { addSql(group, now() - start, 1, key === 'all' ? (result?.length || 0) : key === 'get' && result !== undefined ? 1 : 0,
        key === 'run' ? Number(result?.changes || 0) : 0); }
    };
    methods.set(key, method); return method;
  } });
  return proxy;
}
function iterator(source, group) {
  return {
    next(...args) { const start = now(); let result; try { result = source.next(...args); return result; }
      finally { addSql(group, now() - start, 0, result && !result.done ? 1 : 0); } },
    return(...args) { const start = now(); try { return source.return?.(...args) || { done: true }; }
      finally { addSql(group, now() - start, 0); } },
    [Symbol.iterator]() { return this; }
  };
}
const driverWrappers = new WeakMap();
function instrumentDriver(Database) {
  if (!enabled) return Database;
  if (driverWrappers.has(Database)) return driverWrappers.get(Database);
  const wrapped = new Proxy(Database, { construct(target, args) {
    const start = now(), connection = new target(...args); addStage('openMs', now() - start);
    const methods = new Map(); let proxy;
    proxy = new Proxy(connection, { get(object, key) {
      const value = Reflect.get(object, key, object);
      if (typeof value !== 'function') return value;
      if (methods.has(key)) return methods.get(key);
      const method = key === 'prepare' ? sql => measure('prepareMs', () => instrumentStatement(value.call(object, sql), sql))
        : ['exec', 'pragma'].includes(key) ? (...values) => {
          const start = now(); let result;
          try { result = value.apply(object, values); return result; }
          finally { addSql(sqlGroup(String(values[0]), key), now() - start, 1, Array.isArray(result) ? result.length : 0); }
        } : (...values) => { const result = value.apply(object, values); return result === object ? proxy : result; };
      methods.set(key, method); return method;
    } });
    return proxy;
  } });
  driverWrappers.set(Database, wrapped); return wrapped;
}
module.exports = { enabled, now, epochNow, label, record, run, measure, measureAsync, instrumentDriver };
