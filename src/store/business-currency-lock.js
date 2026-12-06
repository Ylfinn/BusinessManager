'use strict';
const { normalizeCurrencyCode } = require('../shared/money');
// Catalogs, contacts, rule drafts and unsubmitted inventory drafts are setup.
// Include deleted business rows: removing a document cannot unlock its ledger.
const BUSINESS_SOURCES = Object.freeze([
  ['sales_order', '1'], ['order_payment', '1'], ['return_order', '1'], ['sample_record', '1'],
  ['inventory_move', "COALESCE(status,'') NOT IN ('草稿','draft','未提交')"],
  ['finance_transaction', '1'], ['finance_account', 'opening_balance<>0'],
  ['customer_commission_ledger', '1'], ['customer_commission_payable', '1'],
  ['customer_commission_account', 'available_balance<>0 OR recovery_balance<>0'],
  ['customer_return_account', 'available_balance<>0'], ['customer', "return_balance<>0 OR commission_balance<>0 OR CAST(COALESCE(json_extract(payload_json,'$.commissionRecoveryBalance'),0) AS REAL)<>0"],
  ['customer_receipt', '1'], ['customer_refund', "status<>'draft'"],
  ['customer_fund_opening', '1'], ['customer_fund_movement', '1']
]);
function settings(db, rows) {
  const value = rows(db, "SELECT value FROM app_meta WHERE key='settings_json'")[0]?.value;
  return value ? JSON.parse(value) : {};
}
function isLocked(db, rows) {
  if (settings(db, rows).businessCurrencyLocked === true) return true;
  for (const [table, predicate] of BUSINESS_SOURCES) {
    if (!rows(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=$table", { $table: table }).length) continue;
    if (rows(db, 'SELECT 1 FROM ' + table + ' WHERE ' + predicate + ' LIMIT 1').length) return true;
  }
  return false;
}
function persist(db, rows) {
  const saved = settings(db, rows);
  if (saved.businessCurrencyLocked === true || !isLocked(db, rows)) return;
  saved.businessCurrencyLocked = true;
  db.run("INSERT INTO app_meta(key,value,updated_at) VALUES('settings_json',$value,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at", { $value: JSON.stringify(saved) });
}
function assertConfigMutation(db, rows, action, payload = {}) {
  if (action !== 'desktop-system-record-save' || payload.entity !== 'configs') return;
  const previous = Number(payload.id) > 0
    ? rows(db, 'SELECT code,value FROM system_config WHERE id=$id', { $id: Number(payload.id) })[0] : null;
  if ((previous?.code || payload.code) !== 'currency_code') return;
  const current = rows(db, "SELECT value FROM system_config WHERE code='currency_code' LIMIT 1")[0]?.value || 'NGN';
  if (normalizeCurrencyCode(payload.value) !== normalizeCurrencyCode(current) && isLocked(db, rows)) {
    throw Object.assign(new Error('账本已有正式业务，经营币种已锁定，不能修改。'), { code: 'BUSINESS_CURRENCY_LOCKED', status: 409 });
  }
}
module.exports = { BUSINESS_SOURCES, isLocked, persist, assertConfigMutation };
