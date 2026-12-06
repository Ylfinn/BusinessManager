'use strict';

const INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_payment_commission_event ON order_payment(commission_event_key);
CREATE INDEX IF NOT EXISTS idx_commission_payable_customer_status ON customer_commission_payable(customer_id,status,period);
`;
const names = [...INDEX_SQL.matchAll(/EXISTS (\w+)/g)].map(match => match[1]);

function ensure(db) {
  const result = db.exec(`SELECT COUNT(*) FROM sqlite_master WHERE type='index'
    AND name IN (${names.map(name => "'" + name + "'").join(',')})`)[0];
  if (Number(result?.values[0]?.[0]) === names.length) return;
  db.run('SAVEPOINT legacy_commission_access');
  try {
    db.run(INDEX_SQL);
    db.run('RELEASE legacy_commission_access');
  } catch (error) {
    try { db.run('ROLLBACK TO legacy_commission_access'); db.run('RELEASE legacy_commission_access'); } catch {}
    throw error;
  }
}

module.exports = { INDEX_SQL, ensure };
