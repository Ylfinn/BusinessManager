'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  }); process.exit(result.status ?? 1);
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-performance-test-'));
process.env.BUSINESS_MANAGER_PERFORMANCE_DIR = root;
if (!process.argv.includes('--native')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const trace = require('../src/performance-trace');
const Database = require('../src/store/sqlite-driver').getNativeDatabase();
const forbidden = 'PRIVATE-credentials-business-content-never-in-timing';
(async () => {
  await trace.run('real-sql', { requestId: 'one', method: 'queryDatabaseList', module: 'orderManage' }, async () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE record(id INTEGER PRIMARY KEY,secret TEXT,amount INTEGER)');
      const insert = db.prepare('INSERT INTO record(secret,amount) VALUES(?,?)');
      insert.run(forbidden, 10); insert.run(forbidden, 20);
      assert.equal(db.prepare('SELECT amount FROM record WHERE id=?').get(1).amount, 10);
      assert.deepEqual(db.prepare('SELECT amount FROM record ORDER BY id').all().map(row => row.amount), [10, 20]);
      for (const row of db.prepare('SELECT amount FROM record ORDER BY id').iterate()) { assert.equal(row.amount, 10); break; }
      db.exec('BEGIN'); insert.run(forbidden, 30); db.exec('ROLLBACK');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM record').get().n, 2);
      await trace.measureAsync('executeMs', async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    } finally { db.close(); }
  });
  await assert.rejects(trace.run('failure', { requestId: 'two' }, async () => {
    throw Object.assign(new Error(forbidden), { code: 'TEST_EXPECTED', outcome: 'not-committed' });
  }), error => error.code === 'TEST_EXPECTED');
  await Promise.all(['parallel-a','parallel-b'].map((name, index) => trace.run(name, { requestId: name }, async () => {
    await new Promise(resolve => setTimeout(resolve, index * 3));
    const db = new Database(':memory:'); try { assert.equal(db.prepare('SELECT 1 AS n').get().n, 1); } finally { db.close(); }
  })));
  await trace.run('bounded', { requestId: 'many-groups' }, async () => {
    const db = new Database(':memory:');
    try { for (let index = 0; index < 140; index++) db.prepare('SELECT ' + index + ' AS n ORDER BY n').get(); }
    finally { db.close(); }
  });
  const body = fs.readdirSync(root).filter(file => file.endsWith('.jsonl')).map(file => fs.readFileSync(path.join(root, file), 'utf8')).join('');
  assert(!body.includes(forbidden), 'Timing evidence must not contain parameters, returned business values or error messages');
  const rows = body.trim().split('\n').map(JSON.parse), first = rows.find(row => row.name === 'real-sql');
  assert.equal(first.sqlCalls, 10); assert.equal(first.sqlRows, 5); assert.equal(first.sqlChanges, 3);
  assert(first.stages.openMs >= 0 && first.stages.prepareMs >= 0 && first.stages.executeMs > 0);
  assert(first.durationMs >= first.sqlMs); assert(first.sql.every(row => /^[a-f0-9]{20}$/.test(row.hash)));
  assert.equal(rows.find(row => row.name === 'failure').errorCode, 'TEST_EXPECTED');
  assert.equal(rows.find(row => row.name === 'failure').outcome, 'not-committed');
  const parallel = rows.filter(row => row.kind === 'span' && row.name.startsWith('parallel'));
  assert.deepEqual(parallel.map(row => row.name).sort(), ['parallel-a', 'parallel-b']);
  assert(parallel.every(row => row.sqlCalls === 1 && row.sqlRows === 1));
  const bounded = rows.find(row => row.kind === 'span' && row.name === 'bounded');
  assert.equal(bounded.sqlCalls, 140); assert.equal(bounded.sql.length, 128); assert.equal(bounded.sqlOverflowCalls, 12);
  assert.equal(rows.filter(row => row.kind === 'sql-start' && row.requestId === 'many-groups').length, 140);
  assert(rows.filter(row => row.kind === 'sql-start').every(row => !('sql' in row) && !('params' in row) && /^[a-f0-9]{20}$/.test(row.hash)));
  console.log('PERFORMANCE_TRACE_PASS', root);
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
