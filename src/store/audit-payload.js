'use strict';

// An audit snapshot has historically exposed both the parsed value and its
// JSON spelling. Store one copy only when the spelling proves they are equal.
// This remains ordinary JSON in the existing schema: beforeJson/afterJson are
// complete historical snapshots, including their original field order.
function auditPayloadForStorage(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
  let compact = record;
  for (const field of ['before', 'after']) {
    if (!Object.hasOwn(record, field) || typeof record[field + 'Json'] !== 'string') continue;
    if (JSON.stringify(record[field]) !== record[field + 'Json']) continue;
    if (compact === record) compact = { ...record };
    delete compact[field];
  }
  return compact;
}

function hydrateAuditPayload(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
  let hydrated = record;
  for (const field of ['before', 'after']) {
    if (Object.hasOwn(record, field) || typeof record[field + 'Json'] !== 'string') continue;
    let value;
    try { value = JSON.parse(record[field + 'Json']); } catch { continue; }
    if (hydrated === record) hydrated = { ...record };
    hydrated[field] = value;
  }
  return hydrated;
}

function auditPayloadJson(record) {
  return JSON.stringify(auditPayloadForStorage(record));
}

function auditTableRowForBackup(row) {
  const payload = JSON.parse(row.payload_json);
  const hydrated = hydrateAuditPayload(payload);
  return hydrated === payload ? row : { ...row, payload_json: JSON.stringify(hydrated) };
}

module.exports = { auditPayloadForStorage, hydrateAuditPayload, auditPayloadJson, auditTableRowForBackup };
