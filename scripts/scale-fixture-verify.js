'use strict';

// Independent native SQL verification. This file intentionally does not import
// the generator, its template-transform functions, or production statistics.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { hashFile: hash } = require('./release-source-snapshot');
const argument = (name, fallback) => process.argv.find(value => value.startsWith('--' + name + '='))?.slice(name.length + 3) ?? fallback;
const stringify = value => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item, 2) + '\n';

function storageStamp(databaseFile) {
  return [databaseFile, databaseFile + '-wal'].map(file => {
    if (!fs.existsSync(file)) return null;
    const value = fs.statSync(file, { bigint: true });
    return [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':');
  }).join('|');
}
// Called once before a formal whole run, never once per cold-start session.
// Both the base database and an extant WAL identify the actual SQLite snapshot.
function captureFixtureIdentity(manifestPath, databaseFile, openedDb) {
  const db = openedDb || new DatabaseSync(databaseFile, { readOnly: true });
  try {
    const before = storageStamp(databaseFile), manifestBefore = hash(manifestPath);
    const generation = db.prepare("SELECT value FROM app_meta WHERE key='ledger_generation'").get()?.value;
    const orders = db.prepare('SELECT COUNT(*) AS n FROM sales_order').get().n;
    const wal = databaseFile + '-wal', walBytes = fs.existsSync(wal) ? fs.statSync(wal).size : 0;
    const identity = { manifestSha256: manifestBefore, databaseSha256: hash(databaseFile), databaseBytes: fs.statSync(databaseFile).size,
      walSha256: walBytes ? hash(wal) : null, walBytes, ledgerGeneration: generation, orderCount: Number(orders) };
    assert.equal(storageStamp(databaseFile), before, 'Fixture database/WAL changed during the formal identity capture');
    assert.equal(hash(manifestPath), manifestBefore, 'Fixture manifest changed during the formal identity capture');
    require('./release-evidence-proofs').fixtureIdentity(identity);
    return identity;
  } finally { if (!openedDb) db.close(); }
}
function verifyFixture(manifestPath, { outputPath, markReady = false, releaseProof = false } = {}) {
  manifestPath = path.resolve(manifestPath);
  const fixture = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(fixture.kind, 'native-v2-scale-fixture');
  assert(['generated-awaiting-independent-sql-verification', 'verified', 'templates-only'].includes(fixture.status), 'A failed or incomplete fixture cannot pass validation');
  const databaseFile = path.resolve(fixture.databaseFile), root = path.resolve(fixture.root);
  assert(databaseFile.startsWith(root + path.sep), 'Fixture database must stay inside its isolated root');
  outputPath ||= path.join(root, 'evidence', 'independent-sql-' + Date.now().toString(36) + '.json');
  const report = { format: 1, kind: 'independent-sql-fixture-checks', manifestPath, databaseFile,
    startedAt: new Date().toISOString(), checkerSha256: hash(__filename), manifestSha256Before: hash(manifestPath), checks: [], sql: [] };
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  let databaseStamp;
  const all = (name, sql, values = []) => {
    const started = performance.now();
    const statement = db.prepare(sql); statement.setReadBigInts(true);
    const rows = statement.all(...values);
    report.sql.push({ name, sql, durationMs: performance.now() - started, returnedRows: rows.length });
    return rows;
  };
  const scalar = (name, sql, values) => Object.values(all(name, sql, values)[0] || {})[0];
  const noViolations = (name, sql) => { const count = scalar(name, sql); report.checks.push({ name, violations: count }); assert.equal(count, 0n, name); };
  try {
    if (releaseProof) {
      assert(fixture.status !== 'templates-only' && fixture.qualification !== 'author-sanity-not-scale-gate',
        'Release identity capture requires a complete scale fixture');
      report.fixtureIdentity = captureFixtureIdentity(manifestPath, databaseFile, db);
      databaseStamp = storageStamp(databaseFile);
    }
    const foreign = all('foreign-key-check', 'PRAGMA foreign_key_check');
    report.foreignKeyViolations = foreign.length; assert.deepEqual(foreign, []);
    report.quickCheck = scalar('quick-check', 'PRAGMA quick_check'); assert.equal(report.quickCheck, 'ok');
    const metadata = Object.fromEntries(all('business-contract', "SELECT key,value FROM app_meta WHERE key IN ('amount_format_version','relational_schema_version','ledger_generation')").map(row => [row.key, row.value]));
    assert.equal(Number(metadata.amount_format_version), 2);
    report.sealedSchemaVersion=scalar('sealed-schema-version', 'SELECT MAX(version) FROM schema_migrations');
    assert.equal(report.sealedSchemaVersion,19n); assert(metadata.ledger_generation);
    assert.equal(scalar('money-activation', 'SELECT stage FROM money_migration_control'), 'active');
    report.identity = metadata;
    report.orderCount = scalar('order-count', 'SELECT COUNT(*) AS count FROM sales_order');
    if (fixture.status !== 'templates-only') {
      if (releaseProof) assert(report.orderCount >= BigInt(fixture.options.orders), 'Business actions must not shrink the fixture tier');
      else assert.equal(report.orderCount, BigInt(fixture.options.orders));
    }
    if (releaseProof) {
      assert.equal(report.identity.ledger_generation, report.fixtureIdentity.ledgerGeneration);
      assert.equal(report.orderCount, BigInt(report.fixtureIdentity.orderCount), 'Fixture count changed during independent SQL verification');
    }

    noViolations('positive-integer-item-quantities', 'SELECT COUNT(*) FROM sales_order_item WHERE quantity<=0 OR quantity<>CAST(quantity AS INTEGER)');
    noViolations('audit-order-identities', `SELECT COUNT(*) FROM audit_log a JOIN sales_order o ON o.order_no=a.entity_no
      WHERE a.entity_type='orders' AND (
        json_extract(a.payload_json,'$.entityId') IS NOT o.id
        OR CASE WHEN a.action IN ('订单创建','移动端订单创建')
          AND json_extract(a.payload_json,'$.beforeJson') IN ('null','') THEN 0 ELSE
          json_extract(json_extract(a.payload_json,'$.beforeJson'),'$.id') IS NOT o.id
          OR json_extract(json_extract(a.payload_json,'$.beforeJson'),'$.orderNo') IS NOT o.order_no END
        OR CASE WHEN a.action='移动端订单删除'
          AND json_extract(json_extract(a.payload_json,'$.afterJson'),'$.deleted') IS 1
          AND json_extract(json_extract(a.payload_json,'$.afterJson'),'$.id') IS NULL
          AND json_extract(json_extract(a.payload_json,'$.afterJson'),'$.orderNo') IS NULL THEN 0 ELSE
          json_extract(json_extract(a.payload_json,'$.afterJson'),'$.id') IS NOT o.id
          OR json_extract(json_extract(a.payload_json,'$.afterJson'),'$.orderNo') IS NOT o.order_no END)`);
    noViolations('order-item-totals', `WITH items AS (SELECT order_id,SUM(quantity) AS quantity,SUM(amount) AS amount FROM sales_order_item GROUP BY order_id)
      SELECT COUNT(*) FROM sales_order o LEFT JOIN items i ON i.order_id=o.id WHERE i.order_id IS NULL OR o.quantity<>i.quantity OR o.order_amount<>i.amount`);
    noViolations('original-and-discounted-item-pricing', `SELECT COUNT(*) FROM sales_order_item WHERE
      (pricing_version=1 AND amount<>unit_price*quantity) OR
      (pricing_version=2 AND (line_price_amount<>unit_price*quantity OR amount<>line_price_amount-order_discount_allocated))`);
    noViolations('parent-snapshot-money', `SELECT COUNT(*) FROM sales_order WHERE amount_format_version IS NOT 2 OR NOT json_valid(payload_json)
      OR json_extract(payload_json,'$.orderAmount') IS NOT order_amount OR json_extract(payload_json,'$.paidAmount') IS NOT paid_amount
      OR json_extract(payload_json,'$.arrearsAmount') IS NOT arrears_amount OR json_extract(payload_json,'$.id') IS NOT id`);
    noViolations('item-parent-identities', `SELECT COUNT(*) FROM sales_order_item i JOIN sales_order o ON o.id=i.order_id WHERE
      i.order_no<>o.order_no OR i.customer_id<>o.customer_id OR i.customer_key<>o.customer_key OR i.sales_rep_key<>o.sales_rep_key
      OR json_extract(i.payload_json,'$.parentId') IS NOT o.id OR json_extract(i.payload_json,'$.parentNo') IS NOT o.order_no
      OR json_extract(i.payload_json,'$.lineId') IS NOT i.line_id OR json_extract(i.payload_json,'$.goodsId') IS NOT i.goods_id`);
    noViolations('payment-parent-identities', `SELECT COUNT(*) FROM order_payment p JOIN sales_order o ON o.id=p.order_id WHERE
      p.order_no<>o.order_no OR p.customer_id<>o.customer_id OR p.money_currency_code<>o.money_currency_code
      OR substr(p.pay_time,1,10) IS NOT substr(json_extract(p.payload_json,'$.time'),1,10)`);
    noViolations('payment-sums-and-arrears', `WITH payments AS (SELECT order_id,SUM(amount) AS amount FROM order_payment WHERE COALESCE(deleted_at,'')='' GROUP BY order_id)
      SELECT COUNT(*) FROM sales_order o LEFT JOIN payments p ON p.order_id=o.id WHERE COALESCE(o.deleted_at,'')='' AND (
        o.paid_amount<>COALESCE(p.amount,0) OR o.arrears_amount<>MAX(0,o.payable_amount-o.paid_amount-COALESCE(o.return_receivable_reduction,0)))`);
    noViolations('payment-allocation-conservation', `WITH allocations AS (SELECT payment_id,SUM(payment_amount) AS amount,SUM(commission_earned) AS earned FROM order_payment_item_allocation GROUP BY payment_id)
      SELECT COUNT(*) FROM order_payment p LEFT JOIN allocations a ON a.payment_id=p.id WHERE
      COALESCE(a.amount,0)<>p.amount OR COALESCE(a.earned,0)<>p.commission_earned`);
    noViolations('allocation-line-identity', `SELECT COUNT(*) FROM order_payment_item_allocation a LEFT JOIN sales_order_item i
      ON i.order_id=a.order_id AND i.line_id=a.order_line_id WHERE i.id IS NULL OR a.goods_id<>i.goods_id`);
    noViolations('unpaid-financial-exclusion', `SELECT COUNT(*) FROM sales_order o WHERE financial_effective<>collection_processed
      OR (financial_effective=0 AND EXISTS(SELECT 1 FROM order_payment p WHERE p.order_id=o.id AND p.recorded_action=1))`);
    noViolations('zero-payment-has-no-commission-value', 'SELECT COUNT(*) FROM order_payment WHERE amount=0 AND (cash_amount<>0 OR commission_earned<>0 OR commission_auto_deduction<>0)');
    noViolations('commission-payment-links', `SELECT COUNT(*) FROM customer_commission_ledger l LEFT JOIN order_payment p ON p.id=l.payment_id
      WHERE l.event_type='earn' AND (p.id IS NULL OR p.order_id<>l.order_id OR p.order_no<>l.order_no OR p.commission_event_key<>l.event_key OR p.commission_earned<>l.earned_amount)`);
    noViolations('stock-conservation', `WITH changes AS (SELECT goods_id,SUM(change_qty) AS delta FROM stock_history GROUP BY goods_id)
      SELECT COUNT(*) FROM goods g LEFT JOIN changes c ON c.goods_id=g.id WHERE g.stock<>${Number(fixture.initialStock || fixture.options.initialStock)}+COALESCE(c.delta,0)
      OR json_extract(g.payload_json,'$.stock') IS NOT g.stock`);
    noViolations('normal-business-number-format', `SELECT COUNT(*) FROM sales_order WHERE order_no IS NULL OR length(order_no)<>17
      OR order_no NOT GLOB 'SO-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9]'
      OR substr(order_no,4,8)<>replace(substr(order_date,1,10),'-','') OR CAST(substr(order_no,13,5) AS INTEGER) NOT BETWEEN 1 AND 99999`);
    noViolations('daily-number-counter-coverage', `WITH used AS (SELECT substr(order_date,1,10) AS day,MAX(CAST(substr(order_no,13,5) AS INTEGER)) AS maximum,COUNT(*) AS count FROM sales_order GROUP BY day)
      SELECT COUNT(*) FROM used u LEFT JOIN business_no_counter c ON c.prefix='SO' AND c.business_date=u.day
      WHERE c.counter_key IS NULL OR c.max_no<u.maximum OR u.count>99999 OR c.counter_key<>'SO:'||u.day
      OR json_extract(c.payload_json,'$.value') IS NOT c.max_no OR json_extract(c.payload_json,'$.key') IS NOT c.counter_key`);

    report.byCurrency = all('raw-currency-ledger', `SELECT money_currency_code AS currency,COUNT(*) AS orders,SUM(quantity) AS quantity,
      SUM(order_amount) AS orderMinor,SUM(paid_amount) AS paidMinor,SUM(arrears_amount) AS arrearsMinor,
      SUM(financial_effective) AS financiallyEffective,SUM(CASE WHEN financial_effective=1 THEN order_amount ELSE 0 END) AS financialOrderMinor
      FROM sales_order GROUP BY money_currency_code ORDER BY money_currency_code`);
    assert.deepEqual(report.byCurrency.map(row => row.currency), ['NGN', 'USD']);
    report.distribution = all('year-distribution', 'SELECT substr(order_date,1,4) AS year,COUNT(*) AS orders FROM sales_order GROUP BY year ORDER BY year');
    report.hotDays = all('high-density-days', 'SELECT substr(order_date,1,10) AS day,COUNT(*) AS orders FROM sales_order GROUP BY day ORDER BY orders DESC LIMIT 5');
    report.highFrequencyCustomers = all('high-frequency-customers', 'SELECT customer_id,customer,COUNT(*) AS orders FROM sales_order GROUP BY customer_id,customer ORDER BY orders DESC LIMIT 5');
    report.longPaymentCount = scalar('long-payment-history', 'SELECT COUNT(*) FROM order_payment WHERE order_no=?', [fixture.longOrderNo]);
    assert.equal(report.longPaymentCount, BigInt(fixture.options.longPayments));
    report.itemCountDistribution = all('multi-item-distribution', 'SELECT itemCount,COUNT(*) AS orders FROM (SELECT order_id,COUNT(*) AS itemCount FROM sales_order_item GROUP BY order_id) GROUP BY itemCount ORDER BY itemCount');
    if (fixture.status !== 'templates-only') {
      assert(report.distribution.length >= 3, 'A scale fixture must span at least three years');
      assert(report.itemCountDistribution.length >= 2, 'Multiple item-count shapes are required');
      const hotDay = fixture.expansion.hotDay;
      const hotCount = scalar('configured-hot-day', 'SELECT COUNT(*) FROM sales_order WHERE substr(order_date,1,10)=?', [hotDay]);
      if (releaseProof) assert(hotCount >= BigInt(fixture.expansion.hotDayOrders));
      else assert.equal(hotCount, BigInt(fixture.expansion.hotDayOrders));
    }
    if (releaseProof) assert.equal(storageStamp(databaseFile), databaseStamp, 'Fixture database/WAL changed during independent SQL verification');
    if (markReady && fixture.status !== 'templates-only') {
      fixture.status = 'verified'; fixture.sqlVerification = { evidencePath: outputPath, checkerSha256: report.checkerSha256,
        completedAt: new Date().toISOString(), releaseProof };
      fs.writeFileSync(manifestPath, stringify(fixture));
    }
    report.manifestSha256After = hash(manifestPath);
    if (releaseProof) report.fixtureIdentity.manifestSha256 = report.manifestSha256After;
    report.passed = true;
    return report;
  } catch (error) { report.passed = false; report.error = { code: error.code, message: error.message, stack: error.stack }; throw error; }
  finally { db.close(); report.completedAt = new Date().toISOString(); fs.mkdirSync(path.dirname(outputPath), { recursive: true }); fs.writeFileSync(outputPath, stringify(report)); console.log('SCALE_SQL_VERIFICATION', outputPath); }
}
module.exports = { verifyFixture, captureFixtureIdentity };
if (require.main === module) {
  const fixture = argument('fixture'); assert(fixture, 'Required: --fixture=<fixture.json>');
  try { verifyFixture(fixture, { markReady: true, releaseProof: process.argv.includes('--release-proof') }); console.log('SCALE_INDEPENDENT_SQL_PASS'); }
  catch (error) { console.error(error.stack); process.exitCode = 1; }
}
