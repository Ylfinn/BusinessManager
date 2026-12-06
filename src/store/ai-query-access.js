'use strict';
// The reminder scan aggregates scalar relational columns. Keep the potentially
// large payment/item snapshots off this access path, including its count query.
const VERSION = 1;
const INDEX_SQL = `CREATE INDEX IF NOT EXISTS idx_ai_arrears_v1 ON sales_order(
  customer_key,money_currency_code,commission_currency_code,accounting_date,arrears_amount,id,sales_rep_key
) WHERE financial_effective=1 AND (deleted_at IS NULL OR deleted_at='') AND arrears_amount>0 AND length(accounting_date)>=10;`;
function ensure(db) {
  const value = db.exec("SELECT (SELECT value FROM app_meta WHERE key='ai_query_access_version') AS version,(SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_ai_arrears_v1') AS count")[0]?.values[0];
  if (value && Number(value[0]) === VERSION && Number(value[1]) === 1) return;
  db.run('SAVEPOINT ai_query_access');
  try {
    db.run(INDEX_SQL);
    db.run("INSERT INTO app_meta(key,value,updated_at) VALUES('ai_query_access_version',$version,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at", { $version: String(VERSION) });
    db.run('RELEASE ai_query_access');
  } catch (error) { try { db.run('ROLLBACK TO ai_query_access'); db.run('RELEASE ai_query_access'); } catch {} throw error; }
}
module.exports = { VERSION, INDEX_SQL, ensure };
