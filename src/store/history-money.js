const wire = require('../shared/money-wire');

const SOURCE_FORMAT_COLUMN = 'source_amount_format_version';
const SOURCE_FORMAT_DEFINITION = 'INTEGER NOT NULL DEFAULT 0 CHECK(source_amount_format_version IN (0,1,2))';

function ensureHistoryMoneySchema(db, rows) {
  if (!rows(db, 'PRAGMA table_info(historical_repair)').some(row => row.name === SOURCE_FORMAT_COLUMN)) {
    db.run(`ALTER TABLE historical_repair ADD COLUMN ${SOURCE_FORMAT_COLUMN} ${SOURCE_FORMAT_DEFINITION}`);
  }
}

function readJson(value) {
  if (value === null || value === undefined || value === '') return null;
  try { return JSON.parse(value); } catch { return null; }
}

function historicalSourceFormat(record, runtimeFormat) {
  const saved = record[SOURCE_FORMAT_COLUMN];
  if ([1, 2].includes(saved)) return saved;
  // A format-1 database has never contained minor-unit business writes.
  // An unmarked format-2 record may predate migration or follow it: do not guess.
  return (saved === undefined || saved === 0) && runtimeFormat === 1 ? 1 : 0;
}

function legacyDecimalInputs(value, location = 'result') {
  if (Array.isArray(value)) return value.map((entry, index) => legacyDecimalInputs(entry, `${location}[${index}]`));
  if (!value || typeof value !== 'object' || value.encoding === 'exact-ratio') return structuredClone(value);
  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    const monetary = wire.fields.has(key) || value.amountFields?.includes(key)
      || (key === 'total' && /\.(fulfillment|priceChange)$/.test(location));
    if (['stockByColor', 'warnByColor'].includes(key)) result[key] = structuredClone(entry);
    else if (['balancesByCurrency', 'balancesByAccountType'].includes(key)) {
      const decimalMap = map => Object.fromEntries(Object.entries(map).map(([code, amount]) => [code, typeof amount === 'number' ? String(amount) : amount]));
      result[key] = key === 'balancesByCurrency' ? decimalMap(entry)
        : Object.fromEntries(Object.entries(entry).map(([kind, map]) => [kind, decimalMap(map)]));
    } else if (key === 'balances' && Array.isArray(entry) && entry.every(pair => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string')) {
      result[key] = entry.map(([code, amount]) => [code, typeof amount === 'number' ? String(amount) : amount]);
    } else result[key] = monetary && typeof entry === 'number' ? String(entry)
      : legacyDecimalInputs(entry, `${location}.${key}`);
  }
  return result;
}

function historyMoneyView(record, runtimeFormat) {
  const sourceAmountFormatVersion = historicalSourceFormat(record, runtimeFormat);
  const proposal = readJson(record.proposal_json), result = readJson(record.result_json);
  const currencyCodes = [...new Set([record.sourceCurrencyCode, proposal?.currencyCode, result?.currencyCode].filter(Boolean))];
  const currencyCode = currencyCodes.length === 1 ? currencyCodes[0] : null;
  const raw = reason => ({ sourceAmountFormatVersion, currencyCode,
    historicalMoneyStatus: 'raw-only', historicalMoneyNotice: reason,
    proposal: null, result: null });
  if (!sourceAmountFormatVersion) return raw('原记录没有可验证的金额格式标记；仅展示原始 JSON，不能按当前账本单位解释历史金额。');
  if (currencyCodes.length > 1) return raw('原补正记录的币种证据冲突；仅展示原始 JSON，不转换历史金额。');
  if (sourceAmountFormatVersion === 2 && runtimeFormat !== 2) return raw('原记录采用金额格式 2；当前金额格式无法解释，仅展示原始 JSON。');
  const present = value => {
    if (value === null) return null;
    const converted = runtimeFormat === 2 && sourceAmountFormatVersion === 1
      ? wire.transform(legacyDecimalInputs(value), { direction: 'decode', currencyCode }) : structuredClone(value);
    if (runtimeFormat === 2) wire.transform(converted, { direction: 'encode', currencyCode });
    return converted && typeof converted === 'object' && !Array.isArray(converted) && runtimeFormat === 2
      ? { ...converted, amountFormatVersion: 2, amountEncoding: 'minor-integer' } : converted;
  };
  try {
    return { sourceAmountFormatVersion, currencyCode,
      historicalMoneyStatus: runtimeFormat === 2 && sourceAmountFormatVersion === 1 ? 'converted-view' : 'original-format',
      historicalMoneyNotice: '展示副本使用已记录的来源金额格式；原始 JSON 与证据摘要保持不变。',
      proposal: present(proposal), result: present(result) };
  } catch {
    return raw('原币种或原始计算精度不足以安全生成结构化金额；仅展示原始 JSON，不推测或取整。');
  }
}

function historicalRepairRecordView(record, runtimeFormat) {
  if (!record) return null;
  const view = historyMoneyView(record, runtimeFormat);
  return { ...record, ...view, evidence: runtimeFormat === 1 ? readJson(record.evidence_json) : { encoding: 'preserved-json',
    sourceAmountFormatVersion: view.sourceAmountFormatVersion,
    json: record.evidence_json ?? null, evidenceHash: record.evidence_hash ?? null } };
}

function historicalAppliedResultView(record, runtimeFormat) {
  const view = historyMoneyView(record, runtimeFormat);
  // This is the idempotent response only. Do not replay old customer/stock
  // patches, and do not rewrite the immutable stored result to build a view.
  const patchKeys = new Set(['__statePatch', 'customers', 'orders', 'returns', 'goods', 'auditRows', 'auditLog', 'setup']);
  const receiptOnly = value => Array.isArray(value) ? value.map(receiptOnly)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([key]) => !patchKeys.has(key)).map(([key, entry]) => [key, receiptOnly(entry)])) : value;
  const result = receiptOnly({ ...(view.result || {}), repaired: true, alreadyApplied: true,
    currencyCode: view.currencyCode,
    sourceAmountFormatVersion: view.sourceAmountFormatVersion,
    historicalMoneyStatus: view.historicalMoneyStatus, historicalMoneyNotice: view.historicalMoneyNotice });
  if (!view.result) result.originalResultJson = record.result_json;
  return result;
}

module.exports = { SOURCE_FORMAT_COLUMN, SOURCE_FORMAT_DEFINITION, ensureHistoryMoneySchema,
  historicalSourceFormat, historyMoneyView, historicalRepairRecordView, historicalAppliedResultView };
