'use strict';
const VERSION = 1, DAY_PATTERN = "'[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'";
const SOURCES = Object.freeze({ orders: ['sales_order','accounting_date'], returns: ['return_order','return_date'],
  samples: ['sample_record','sample_date'], inventory: ['inventory_move','move_date'] });
function dayWhere(key) {
  const [, column] = SOURCES[key];
  return `${key === 'orders' ? 'financial_effective=1 AND ' : ''}${column} IS NOT NULL AND ${column}<>''
    AND (deleted_at IS NULL OR deleted_at='') AND substr(${column},1,10) GLOB ${DAY_PATTERN}`;
}
const INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_bootstrap_v1_audit_action ON audit_log(action);
CREATE INDEX IF NOT EXISTS idx_bootstrap_v1_stock_source ON stock_history(source_type);
CREATE INDEX IF NOT EXISTS idx_bootstrap_v1_price_source ON goods_price_history(source_type);
CREATE INDEX IF NOT EXISTS idx_bootstrap_v1_order_year ON sales_order(CAST(substr(accounting_date,1,4) AS INTEGER)) WHERE financial_effective=1 AND accounting_date IS NOT NULL AND accounting_date<>'' AND (deleted_at IS NULL OR deleted_at='');
${Object.entries(SOURCES).map(([key,[table,column]]) => `CREATE INDEX IF NOT EXISTS idx_bootstrap_v1_${key}_day ON ${table}(substr(${column},1,10)) WHERE ${dayWhere(key)};`).join('\n')}
CREATE INDEX IF NOT EXISTS idx_bootstrap_v1_commission_period ON customer_commission_ledger(period) WHERE status IN ('posted','settled') AND period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]';
`;
function periodSql(keys) {
  const parts = keys.map(key => { const [table,column] = SOURCES[key];
    const source = `FROM ${table} INDEXED BY idx_bootstrap_v1_${key}_day WHERE ${dayWhere(key)}`;
    return `SELECT (SELECT MIN(substr(${column},1,10)) ${source}) AS firstDay,
      (SELECT MAX(substr(${column},1,10)) ${source}) AS lastDay`; });
  return `SELECT MIN(firstDay) AS reportStartDay,MAX(lastDay) AS reportEndDay FROM (${parts.join(' UNION ALL ')})`;
}
const names = [...INDEX_SQL.matchAll(/EXISTS (\w+)/g)].map(match => match[1]);
function ensure(db) {
  const value = db.exec(`SELECT (SELECT value FROM app_meta WHERE key='bootstrap_access_version'),
    (SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN (${names.map(name=>"'"+name+"'").join(',')}))`)[0]?.values[0];
  if (value && Number(value[0])===VERSION && Number(value[1])===names.length) return;
  db.run('SAVEPOINT bootstrap_access');
  try { db.run(INDEX_SQL); db.run("INSERT INTO app_meta(key,value,updated_at) VALUES('bootstrap_access_version',$version,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",{$version:String(VERSION)}); db.run('RELEASE bootstrap_access'); }
  catch(error){try{db.run('ROLLBACK TO bootstrap_access');db.run('RELEASE bootstrap_access');}catch{}throw error;}
}
module.exports = { VERSION, INDEX_SQL, periodSql, ensure };
