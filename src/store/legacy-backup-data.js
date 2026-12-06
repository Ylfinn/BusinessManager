'use strict';
const sources = require('./relational-array-sources');
const { replaceLegacyPersonNameInText } = require('../shared/person-name');

const failure = (code, message) => Object.assign(new Error(message), { code });
const sourceKey = value => replaceLegacyPersonNameInText(String(value ?? '')).trim();
const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);

function payload(value, table) {
  if (isRecord(value) && Object.hasOwn(value, 'payload_json')) {
    try { value = JSON.parse(value.payload_json); }
    catch { throw failure('BACKUP_LEGACY_PAYLOAD_INVALID', '旧账本记录快照无法解析：' + table); }
  }
  if (!isRecord(value)) throw failure('BACKUP_LEGACY_PAYLOAD_INVALID', '旧账本记录快照无效：' + table);
  return value;
}

// The caller supplies the existing full-state normalizer and an immutable
// SQLite snapshot. Configuration is small and authoritative; business rows
// stay behind iterator factories. No monetary rule is implemented here.
//
// iterate(sql) yields { payload_json } in persisted id order.
// lookupOrder(normalizedNo, { rawOrderNo }) returns the raw payload (or its
// payload_json row) that the full normalizer would find first, or null. It
// must use an index and preserve the same trimmed/name-normalized comparison,
// including an empty key; it must not guess among unrelated source orders.
function createLegacyBackupData({ normalizeState, baseState = {}, settings = baseState.settings,
  configs = baseState.configs, iterate, lookupOrder, arraySource } = {}) {
  if (![normalizeState, iterate, lookupOrder, arraySource].every(value => typeof value === 'function')) {
    throw new TypeError('Legacy backup data requires a normalizer, row iterator, order lookup, and array source factory.');
  }
  if (!isRecord(baseState) || !isRecord(settings) || !Array.isArray(configs)) {
    throw new TypeError('Legacy backup data requires explicit base metadata, settings, and currency configuration.');
  }
  if (settings.amountFormatVersion !== undefined && settings.amountFormatVersion !== 1) {
    throw failure('BACKUP_LEGACY_FORMAT_REQUIRED', '旧格式备份规范化不能处理金额 V2。');
  }
  // Remove all business arrays before cloning base metadata, so even a caller
  // with a populated compatibility seed cannot create a hidden full-list copy.
  const metadata = { ...baseState, settings };
  for (const [key] of sources) delete metadata[key];
  const control = structuredClone({ ...metadata, configs });
  function context() {
    const state = structuredClone(control);
    for (const [key] of sources) if (key !== 'configs') state[key] = [];
    return state;
  }
  function normalize(state) {
    const result = normalizeState(state, { preserveExistingMoney: true });
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).catch(() => {});
      throw new TypeError('Legacy backup normalization must finish synchronously for each row.');
    }
    if (!isRecord(result)) throw new TypeError('Legacy backup normalization must return a state object.');
    return result;
  }
  const header = normalize(context()), result = { ...header };
  for (const [key, table] of sources) {
    if (key === 'configs') {
      result.configs = arraySource(function* () {
        for (const row of header.configs) yield structuredClone(row);
      });
      continue;
    }
    result[key] = arraySource(function* () {
      for (const raw of iterate(`SELECT payload_json FROM ${table} ORDER BY id`)) {
        const row = structuredClone(payload(raw, table)), state = context();
        state[key] = [row];
        if (key === 'returns') {
          const rawOrderNo = String(row.sourceOrderNo ?? '').trim();
          const normalizedNo = sourceKey(rawOrderNo);
          const found = lookupOrder(normalizedNo, { rawOrderNo });
          if (found && typeof found.then === 'function') {
            Promise.resolve(found).catch(() => {});
            throw new TypeError('Legacy backup source-order lookup must be synchronous.');
          }
          if (found !== undefined && found !== null) {
            const order = structuredClone(payload(found, 'sales_order'));
            if (sourceKey(order.orderNo) !== normalizedNo) {
              throw failure('BACKUP_LEGACY_ORDER_LOOKUP_MISMATCH', '旧退货的索引来源与原订单编号不一致。');
            }
            // Normalize the source order and return together, as the original
            // whole-state operation does. That preserves generated line ids,
            // existing associations and ambiguous-line confirmation behavior.
            state.orders = [order];
          }
        }
        const normalized = normalize(state);
        if (!Array.isArray(normalized[key]) || normalized[key].length !== 1) {
          throw failure('BACKUP_LEGACY_NORMALIZATION_INVALID', '旧账本逐行规范化改变了记录数量：' + table);
        }
        yield normalized[key][0];
      }
    });
  }
  return result;
}

module.exports = { createLegacyBackupData };
