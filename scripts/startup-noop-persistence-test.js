const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, '--native'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
(async () => {
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'NGN', native });
  const { store } = f, actor = { actor: 'admin', actorId: 1 };
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, ...actor });
  await action('desktop-sales-rep-save', { name: 'Startup Rep', baseSalary: '0', commissionRate: 0 });
  await action('desktop-customer-save', { name: 'Startup Buyer', salesRep: 'Startup Rep', returnBalance: '0', commissionBalance: '0' });
  let state = await store.loadState();
  const required = Boolean(state.settings.initialAdminSetupRequired);
  await store.persistStartupSecurityInDatabase(state.users, state.users, required);
  state = await store.loadState();
  const digest = () => crypto.createHash('sha256').update(fs.readFileSync(f.file)).digest('hex');
  const editFixture = edit => {
    const db = new f.SQL.Database(fs.readFileSync(f.file));
    try { edit(db); fs.writeFileSync(f.file, Buffer.from(db.export())); } finally { db.close(); }
  };
  const controlIdentity = await store.initializeStoreWorkerControl();
  editFixture(db => db.run("UPDATE app_meta SET updated_at='2000-01-01 00:00:00' WHERE key='local_operation_schema_version'"));
  const controlMetadata = () => f.readTable('app_meta').sort((left, right) => left.key.localeCompare(right.key));
  const metadataBeforeControlRestart = controlMetadata();
  assert.deepEqual(await store.initializeStoreWorkerControl(), controlIdentity);
  assert.deepEqual(controlMetadata(), metadataBeforeControlRestart,
    'starting an existing worker must preserve schema metadata and its original timestamp');
  const publications = [], rename = fs.renameSync;
  fs.renameSync = function(from, to) {
    if (path.resolve(String(to)) === path.resolve(f.file)) publications.push(String(from));
    return rename.apply(this, arguments);
  };
  try {
    const before = digest();
    await store.loadState();
    assert.equal((await store.persistStartupSecurityInDatabase(state.users, state.users, required)).changed, false);
    assert.equal(publications.length, 0, 'an unchanged startup must not republish the sql.js database');
    if (!native) assert.equal(digest(), before, 'a read-only startup must preserve the physical database bytes');
    assert.equal((await store.persistStartupSecurityInDatabase(state.users, state.users, !required)).changed, true);
    if (!native) assert.equal(publications.length, 1, 'a real initialization-state change must still commit');
    assert.equal((await store.loadState()).settings.initialAdminSetupRequired, !required);

    editFixture(db => db.run("UPDATE customer SET name_key='broken startup key' WHERE name='Startup Buyer'"));
    publications.length = 0;
    await store.loadState();
    assert.equal(f.readTable('customer')[0].name_key, 'startup buyer');
    if (!native) assert.equal(publications.length, 1, 'query-key repairs must be persisted even without a normal business mutation');

    editFixture(db => db.run('DROP INDEX idx_order_item_order_id'));
    publications.length = 0;
    await store.loadState();
    const index = new f.SQL.Database(fs.readFileSync(f.file));
    try { assert.equal(f.rows(index, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name='idx_order_item_order_id'")[0].n, 1); }
    finally { index.close(); }
    if (!native) assert.equal(publications.length, 1, 'additive schema changes made while opening must not be lost');

    editFixture(db => db.run('DELETE FROM app_state'));
    publications.length = 0;
    await store.loadState();
    assert(f.readTable('app_state').length > 0);
    assert.equal(f.readTable('customer')[0].name, 'Startup Buyer', 'missing compatibility snapshots cannot replace authoritative business data');
    if (!native) assert.equal(publications.length, 1, 'a missing compatibility snapshot must still be saved');

    editFixture(db => {
      const user = f.rows(db, 'SELECT * FROM app_user ORDER BY id LIMIT 1')[0];
      db.run('UPDATE app_user SET payload_json=? WHERE id=?', [JSON.stringify({ ...JSON.parse(user.payload_json), password: 'LegacyStartup123' }), user.id]);
    });
    const users = f.readTable('app_user').map(row => JSON.parse(row.payload_json));
    const after = structuredClone(users);
    after[0].password = require('../src/shared/mobile-order').hashPassword('LegacyStartup123');
    publications.length = 0;
    assert.equal((await store.persistStartupSecurityInDatabase(users, after, !required)).changed, true);
    assert.equal(JSON.parse(f.readTable('app_user')[0].payload_json).password, after[0].password);
    if (!native) assert.equal(publications.length, 1, 'legacy password encoding must still be durably persisted');

    const backup = await store.createAutomaticDatabaseBackup('startup-io-test', { force: true });
    const db = new f.SQL.Database(fs.readFileSync(backup.path));
    try {
      assert.equal(f.rows(db, 'PRAGMA quick_check')[0].quick_check, 'ok');
      assert.equal(f.rows(db, 'SELECT name FROM customer')[0].name, 'Startup Buyer');
      assert.equal(JSON.parse(f.rows(db, 'SELECT payload_json FROM app_user ORDER BY id LIMIT 1')[0].payload_json).password, after[0].password);
    } finally { db.close(); }
    console.log('STARTUP_NOOP_PERSISTENCE_PASS', native ? 'native' : 'sqljs', f.root);
  } finally { fs.renameSync = rename; }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
