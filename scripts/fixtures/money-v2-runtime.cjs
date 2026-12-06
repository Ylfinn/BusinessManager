const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), Module = require("node:module");
const { MONEY_V2_TARGET } = require('../../src/shared/money-contract');

async function createMoneyV2RuntimeFixture({ currency = "USD", native = false, completeOnboarding = false, beforeMigration = null, schemaVersion = MONEY_V2_TARGET.databaseSchemaVersion } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-money-v2-runtime-"));
  process.env.BUSINESS_MANAGER_USER_DATA = root;
  process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = native ? "0" : "1";
  process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "1";
  process.env.BUSINESS_MANAGER_V2_RUNTIME_TEST = "1";
  const old = Module._load;
  Module._load = function (name, ...args) { return name === "electron" ? { app: { getPath: () => root } } : old.call(this, name, ...args); };
  const store = require("../../src/store");
  let state = await store.loadState();
  await store.mutateActionInDatabase("desktop-onboarding-start", { mode: "new", actor: "admin" });
  state = await store.loadState();
  const code = state.configs.find(row => row.code === "currency_code");
  await store.mutateActionInDatabase("desktop-system-record-save", { entity: "configs", ...code, value: currency, actor: "admin" });
  const draft = await store.mutateCustomerCommissionInDatabase("desktop-commission-preset-apply", { mode: "disabled", actor: "admin" });
  await store.mutateCustomerCommissionInDatabase("desktop-commission-setup-confirm", { versionId: draft.versionId, confirmed: true, actor: "admin" });
  if (completeOnboarding) {
    const company = state.configs.find(row => row.code === "company_name");
    await store.mutateActionInDatabase("desktop-system-record-save", { entity: "configs", ...company, value: "V2 Test Company", actor: "admin" });
    await store.mutateActionInDatabase("desktop-onboarding-progress", { stepId: "company", status: "completed", actor: "admin" });
    await store.mutateActionInDatabase("desktop-onboarding-complete", { teachingSkipped: true, actor: "admin" });
  }
  const migrationOptions=beforeMigration ? await beforeMigration(store) : {};
  const backup = await store.queryBusinessBackupSnapshot();
  const plan = require("../../src/store/money-migration").planMoneyMigration(backup, { confirmSingleCurrencyLegacy: true, ...migrationOptions });
  assert.equal(plan.canConvert, true, JSON.stringify(plan.issues));
  const SQL = await require("../../vendor/sqljs/node_modules/sql.js")();
  const file = store.getSqliteStorePath();
  const db = new SQL.Database(fs.readFileSync(file));
  const rows = (db, sql, params = {}) => {
    const query = db.prepare(sql);
    try { query.bind(params); const result = []; while (query.step()) result.push(query.getAsObject()); return result; }
    finally { query.free(); }
  };
  try {
    db.run("BEGIN");
    require("../../src/store/money-v2-schema").prepareMoneyV2Schema(db, rows, {schemaVersion});
    const tables = Object.assign({}, ...Object.values(plan.proposedBackup.snapshot.modules).map(module => module.tables));
    // A fresh fixture has no historical statistics; real candidates must run
    // the V2 summary rebuild and source/target checks before activation.
    for (const table of plan.proposedBackup.snapshot.migration.derivedTablesToRebuild) tables[table] = [];
    require("../../src/store/business-backup").restoreSnapshotTables(db, rows, tables);
    require("../../src/store/money-v2-schema").completeMoneyV2DerivedMetadata(db,rows);
    const data = plan.proposedBackup.snapshot.data;
    data.settings.amountFormatVersion = 2;
    for (const [key, value] of Object.entries({ amount_format_version: "2", relational_schema_version: String(schemaVersion),
      settings_json: JSON.stringify(data.settings), ledger_generation: `fixture-${path.basename(root)}` })) {
      db.run("INSERT INTO app_meta(key,value) VALUES($key,$value) ON CONFLICT(key) DO UPDATE SET value=excluded.value", { $key: key, $value: value });
    }
    db.run('INSERT INTO schema_migrations(version) VALUES($version)', { $version: schemaVersion });
    db.run("UPDATE app_state SET value=$value", { $value: JSON.stringify(data) });
    if(schemaVersion===18) {
      const scalar=(db,sql,params,fallback)=>Object.values(rows(db,sql,params)[0] || {})[0] ?? fallback;
      require('../../src/store/money-format').sealLegacyMoneyReader(db,scalar);
      const maintenance=require('../../src/store/money-maintenance'),generation=scalar(db,"SELECT value FROM app_meta WHERE key='ledger_generation'");
      const taskId=require('node:crypto').randomUUID();
      maintenance.installCandidateWriteBarrier(db,rows,{taskId,generation,sourceDatabaseHash:'a'.repeat(64),sourceSnapshotHash:backup.snapshot.checksum,
        sourceRevision:scalar(db,'SELECT revision FROM dashboard_revision WHERE id=1'),confirmationHash:plan.fingerprint});
      maintenance.markHealthPending(db,rows,{taskId,generation});
      const control=maintenance.readControl(db,rows);
      maintenance.activateAfterAcknowledgement(db,rows,{taskId,generation,nonce:control.activation_nonce},()=>{});
      db.run("INSERT INTO app_meta(key,value) VALUES('money_migration_status','active') ON CONFLICT(key) DO UPDATE SET value='active'");
    }
    db.run("COMMIT");
    assert.deepEqual(rows(db, "PRAGMA foreign_key_check"), []);
    fs.writeFileSync(file, Buffer.from(db.export()));
  } finally { db.close(); }
  if(beforeMigration)await store.rebuildDatabaseSummaries();
  return { store, root, file, SQL, rows, readTable(table) {
    const read = new SQL.Database(fs.readFileSync(file));
    try { return rows(read, `SELECT * FROM ${table}`); } finally { read.close(); }
  } };
}

module.exports = { createMoneyV2RuntimeFixture };
