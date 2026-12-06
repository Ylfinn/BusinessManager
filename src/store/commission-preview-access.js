'use strict';
const VERSION = 1;
const INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_commission_preview_v1_recovery ON customer_commission_ledger(customer_id,currency_code,status,recovery_delta);
CREATE INDEX IF NOT EXISTS idx_commission_preview_v1_base ON customer_commission_ledger(customer_id,period,currency_code,rule_version_id,status,event_type,base_amount);
CREATE INDEX IF NOT EXISTS idx_commission_preview_v1_order_parent ON customer_commission_ledger(order_id,id,event_type,period);
`;
const names = [...INDEX_SQL.matchAll(/EXISTS (\w+)/g)].map(match => match[1]);
function ensure(db) {
  const result = db.exec(`SELECT (SELECT value FROM app_meta WHERE key='commission_preview_access_version') AS version,
    (SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN (${names.map(name => "'" + name + "'").join(',')})) AS count`)[0];
  const value = result?.values[0];
  if (value && Number(value[0]) === VERSION && Number(value[1]) === names.length) return;
  db.run('SAVEPOINT commission_preview_access');
  try {
    db.run(INDEX_SQL);
    db.run("INSERT INTO app_meta(key,value,updated_at) VALUES('commission_preview_access_version',$version,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at", { $version: String(VERSION) });
    db.run('RELEASE commission_preview_access');
  } catch (error) { try { db.run('ROLLBACK TO commission_preview_access'); db.run('RELEASE commission_preview_access'); } catch {} throw error; }
}
module.exports = { VERSION, INDEX_SQL, ensure };
