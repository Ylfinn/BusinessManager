'use strict';

// Sparse indexes keep startup validation proportional to incorrect keys, not
// order/payment history. SQLite also maintains them for an older writer and
// for imports, so an existing metadata marker cannot conceal new mismatches.
const VERSION = 1;
const KEYS = Object.freeze([
  ['sales_representative', 'name_key', 'name'],
  ['customer', 'name_key', 'name'], ['customer', 'sales_rep_key', 'sales_rep'],
  ['sales_order', 'customer_key', 'customer'], ['sales_order', 'sales_rep_key', 'sales_rep'],
  ['sales_order_item', 'customer_key', 'customer'], ['sales_order_item', 'sales_rep_key', 'sales_rep'],
  ['order_payment', 'customer_key', 'customer'], ['order_payment', 'sales_rep_key', 'sales_rep'],
  ['return_order', 'customer_key', 'customer'], ['return_order', 'sales_rep_key', 'sales_rep']
].map(key => Object.freeze(key)));
const mismatch = (key, source) => `COALESCE(${key}, '') <> LOWER(TRIM(COALESCE(${source}, '')))`;
const names = KEYS.map(([table, key]) => 'idx_query_key_v1_' + table + '_' + key);
const INDEX_SQL = KEYS.map(([table, key, source], index) => `CREATE INDEX IF NOT EXISTS ${names[index]} ON ${table}(id) WHERE ${mismatch(key, source)};`).join('\n');
function ensure(db) {
  const result = db.exec(`SELECT (SELECT value FROM app_meta WHERE key='normalized_query_access_version') AS version,
    (SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN (${names.map(name => "'" + name + "'").join(',')})) AS count`)[0];
  const value = result?.values[0];
  if (value && Number(value[0]) === VERSION && Number(value[1]) === names.length) return;
  db.run('SAVEPOINT normalized_query_access');
  try {
    db.run(INDEX_SQL);
    db.run("INSERT INTO app_meta(key,value,updated_at) VALUES('normalized_query_access_version',$version,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at", { $version: String(VERSION) });
    db.run('RELEASE normalized_query_access');
  } catch (error) { try { db.run('ROLLBACK TO normalized_query_access'); db.run('RELEASE normalized_query_access'); } catch {} throw error; }
}
module.exports = { VERSION, KEYS, mismatch, INDEX_SQL, ensure };
