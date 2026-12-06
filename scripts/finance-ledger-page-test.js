'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { performance } = require('node:perf_hooks'), { DatabaseSync } = require('node:sqlite');
const root = require('./test-evidence-path').validationPath('finance-ledger-page');
fs.mkdirSync(root, { recursive: true });
const source = fs.readFileSync(path.resolve(__dirname, '../src/store.js'), 'utf8');
const start = source.indexOf('function financeLedgerSelectSql('), finish = source.indexOf('\nfunction listFinanceLedgerFromDb(', start);
assert(start >= 0 && finish > start);
const functionSource = source.slice(start, finish);
const buildSql = new Function('require', functionSource + ';return financeLedgerSelectSql;')(require('node:module').createRequire(path.resolve(__dirname, '../src/store.js')));
const schema = fs.readFileSync(path.resolve(__dirname, '../database/schema-v2.sql'), 'utf8');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const evidence = { kind: 'finance-ledger-page-history-work', engine: 'node:sqlite', root, mode: process.argv.includes('--probe') ? 'probe' : 'regression',
  startedAt: new Date().toISOString(), sourceSha256: digest(source), builderSha256: digest(functionSource), schemaSha256: digest(schema),
  ledgerModuleSha256: digest(fs.readFileSync(path.resolve(__dirname, '../src/store/finance-ledger.js'))), scenarios: [], checks: [] };
function createFixture(count, kind, instrumented) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=OFF');
  for (const name of ['finance_account', 'finance_category', 'finance_transaction']) {
    const expression = new RegExp('CREATE TABLE ' + name + ' \\([\\s\\S]*?;');
    const definition = schema.match(expression)?.[0]; assert(definition, name);
    db.exec(name === 'finance_transaction' && instrumented ? definition.replace('CREATE TABLE finance_transaction', 'CREATE TABLE ledger_source') : definition);
  }
  for (const definition of schema.match(/^CREATE (?:UNIQUE )?INDEX [^\r\n]* ON finance_(?:account|transaction)\([^\r\n]*;$/gm) || []) {
    db.exec(instrumented ? definition.replace(' ON finance_transaction(', ' ON ledger_source(') : definition);
  }
  const accounts = db.prepare("INSERT INTO finance_account(id,name,account_type,currency,opening_date,opening_balance,created_at,updated_at,payload_json) VALUES(?,?,'cash','USD','2026-01-01',1000,'2026-01-01','2026-01-01','{}')");
  accounts.run(1, 'Selected account'); accounts.run(2, 'Unrelated account');
  const table = instrumented ? 'ledger_source' : 'finance_transaction';
  const insert = db.prepare(`INSERT INTO ${table}(id,transaction_no,transaction_type,account_id,currency,amount,occurred_at,occurred_date,entered_at,note,account_name_snapshot,account_type_snapshot,payload_json)
    VALUES(?,?,?,?,'USD',?,?,?,'2026-10-15',?,'Account snapshot','cash',?)`);
  const expected = [];
  const put = (id, account, day, type = 'income', amount = 100, note = 'selected') => {
    const at = day + 'T12:00:' + String(id % 60).padStart(2, '0') + '.000Z';
    insert.run(id, 'TX-' + id, type, account, amount, at, day, note, JSON.stringify({ remark: 'payload'.repeat(60) }));
    expected.push({ id, accountId: account, occurredDate: day, occurredAt: at, amount, type, note });
  };
  db.exec('BEGIN');
  for (let id = 1; id <= 40; id++) put(id, 1, '2026-10-15', id % 3 ? 'income' : 'expense', id % 5 ? 100 : 50, id % 2 ? 'selected' : 'hidden');
  for (let n = 0; n < count; n++) put(n + 41, kind === 'unrelated-account' ? 2 : 1,
    kind === 'earlier-history' ? '2026-10-14' : '2026-10-16', 'income', 1, 'noise');
  db.exec('COMMIT');
  const touched = new Set(); let visits = 0;
  if (instrumented) {
    db.function('ledger_amount_visit', (id, amount) => { touched.add(Number(id)); visits++; return amount; });
    const columns = db.prepare('PRAGMA table_info(ledger_source)').all().map(row => row.name);
    db.exec('CREATE VIEW finance_transaction AS SELECT ' + columns.map(column => column === 'amount' ? 'ledger_amount_visit(id,amount) AS amount' : '"' + column + '"').join(',') + ' FROM ledger_source');
  }
  return { db, expected, touched, put, get visits() { return visits; } };
}
const order = (a, b) => a.occurredDate.localeCompare(b.occurredDate) || a.occurredAt.localeCompare(b.occurredAt) || a.id - b.id;
function oracle(rows, filter, offset, limit) {
  const balances = new Map([[1, 1000], [2, 1000]]), result = new Map();
  for (const row of [...rows].sort(order)) {
    const effect = ['expense', 'transfer_out'].includes(row.type) ? -row.amount : row.amount;
    const amount = balances.get(row.accountId) + effect; balances.set(row.accountId, amount); result.set(row.id, amount);
  }
  return rows.filter(filter).sort((a, b) => -order(a, b)).slice(offset, offset + limit).map(row => ({ id: row.id, balance: result.get(row.id) }));
}
try {
  for (const kind of ['later-same-account', 'unrelated-account', 'earlier-history']) for (const count of [1000, 10000]) {
    const predicates = ['t.occurred_date = $day', "t.note = 'selected'"];
    if (kind === 'unrelated-account') predicates.push('t.account_id=1');
    const params = { $day: '2026-10-15', $limit: 20, $offset: 0 };
    const sql = buildSql(predicates.join(' AND '), { direction: 'DESC' });
    const fixture = createFixture(count, kind, false);
    const normal = fixture.db.prepare(sql);
    normal.setAllowUnknownNamedParameters(true);
    const wanted = oracle(fixture.expected, row => row.occurredDate === params.$day && row.note === 'selected' && (kind !== 'unrelated-account' || row.accountId === 1), 0, 20);
    const times = [];
    for (let run = 0; run < 7; run++) {
      const before = performance.now(), result = normal.all(params);
      const duration = performance.now() - before;
      assert.deepEqual(result.map(row => ({ id: row.id, balance: row.balanceAfter })), wanted);
      if (run > 1) times.push(duration);
    }
    const planStatement = fixture.db.prepare('EXPLAIN QUERY PLAN ' + sql); planStatement.setAllowUnknownNamedParameters(true);
    const plan = planStatement.all(params).map(row => row.detail);
    const secondPage = normal.all({ ...params, $limit: 5, $offset: 7 });
    assert.deepEqual(secondPage.map(row => ({ id: row.id, balance: row.balanceAfter })),
      oracle(fixture.expected, row => row.occurredDate === params.$day && row.note === 'selected' && (kind !== 'unrelated-account' || row.accountId === 1), 7, 5));
    fixture.db.close();
    const instrumented = createFixture(count, kind, true);
    try {
      const statement = instrumented.db.prepare(sql); statement.setAllowUnknownNamedParameters(true);
      const result = statement.all(params);
      assert.deepEqual(result.map(row => ({ id: row.id, balance: row.balanceAfter })), wanted);
      evidence.scenarios.push({ kind, historyRows: count, pageRows: wanted.length, timesMs: times, medianMs: [...times].sort((a, b) => a - b)[2], plan,
        amountEvaluations: instrumented.visits, distinctAmountRows: instrumented.touched.size, noiseAmountRows: [...instrumented.touched].filter(id => id > 40).length });
    } finally { instrumented.db.close(); }
  }
  evidence.confirmedUnrelatedHistoryWork = evidence.scenarios.some(row => row.kind === 'later-same-account' && row.historyRows === 10000 && row.noiseAmountRows >= 10000);
  if (!process.argv.includes('--probe')) for (const row of evidence.scenarios.filter(row => row.kind !== 'earlier-history')) {
    assert.equal(row.noiseAmountRows, 0, 'A selected page must not evaluate balances for later transactions or unrelated accounts');
  }
  evidence.checks.push('filtered-page-and-offset-balances-include-hidden-transactions');
  const fixture = createFixture(10000, 'earlier-history', true);
  const select = (query, params) => { const statement = fixture.db.prepare(query); statement.setAllowUnknownNamedParameters(true); return statement.all(params); };
  try {
    fixture.put(20001, 2, '2026-10-15', 'income', 200, 'selected');
    fixture.put(20002, 2, '2026-10-15', 'reversal', -50, 'hidden');
    fixture.put(20003, 2, '2026-10-15', 'reconciliation', 100, 'selected');
    fixture.put(20021, 2, '2026-10-15', 'transfer_out', 25, 'selected');
    fixture.put(20041, 1, '2026-10-15', 'transfer_in', 40, 'selected');
    fixture.db.exec("UPDATE ledger_source SET status='reversed' WHERE id=20001");
    const predicates = "t.occurred_date=$day AND t.note='selected'", params = { $day: '2026-10-15' };
    const wanted = oracle(fixture.expected, row => row.occurredDate === params.$day && row.note === 'selected', 0, 1000).reverse();
    const scoped = select(buildSql(predicates + ' AND a.id=2', { direction: 'ASC' }), { ...params, $limit: 100, $offset: 0 });
    assert.deepEqual(scoped.map(row => ({ id: row.id, balance: row.balanceAfter })), wanted.filter(row => fixture.expected.find(source => source.id === row.id).accountId === 2));
    const empty = select(buildSql('t.occurred_date=$day'), { $day: '2040-01-01', $limit: 20, $offset: 0 }); assert.equal(empty.length, 0);
    fixture.db.exec('BEGIN');
    let snapshot;
    try {
      snapshot = require('../src/store/finance-ledger').createExportSnapshot({ run(query, params) {
        if (!params) fixture.db.exec(query); else { const statement = fixture.db.prepare(query); statement.setAllowUnknownNamedParameters(true); statement.run(params); }
      } }, predicates, params, { rows: (_db, query, values) => select(query, values) });
      const initialVisits = fixture.visits, actual = []; let cursor = 0;
      for (;;) { const page = snapshot.read(cursor, 7); if (!page.rows.length) break; cursor = page.cursor; actual.push(...page.rows); }
      assert.deepEqual(actual.map(row => ({ id: row.id, balance: row.balanceAfter })), wanted);
      assert.equal(fixture.visits - initialVisits, wanted.length, 'Export pages must hydrate only their rows, without recomputing earlier balances');
      evidence.export = { rows: wanted.length, hydrationAmountEvaluations: fixture.visits - initialVisits, snapshotAmountEvaluations: initialVisits };
    } finally { fixture.db.exec('ROLLBACK'); snapshot?.close(); }
    assert.equal(fixture.db.prepare("SELECT COUNT(*) AS count FROM sqlite_temp_master WHERE name LIKE 'finance_report_keys_%'").get().count, 0);
    evidence.checks.push('multiple-accounts-reversals-transfers-and-same-time-id-order');
    evidence.checks.push('single-snapshot-export-paging-does-not-repeat-balance-work');
    evidence.checks.push('empty-page-and-rollback-remove-temporary-snapshot');
  } finally { fixture.db.close(); }
  evidence.passed = true;
} catch (error) { evidence.passed = false; evidence.error = { message: error.message, stack: error.stack }; throw error; }
finally {
  evidence.completedAt = new Date().toISOString(); fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(evidence, null, 2) + '\n');
  console.log('FINANCE_LEDGER_PAGE_EVIDENCE ' + path.join(root, 'result.json'));
}
console.log('FINANCE_LEDGER_PAGE_' + (process.argv.includes('--probe') ? 'PROBE' : 'PASS'));
