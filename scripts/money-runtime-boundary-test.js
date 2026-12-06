const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os"), Module = require("node:module");
const { spawnSync } = require("node:child_process");
const native = process.argv.includes("--native");
if (native && !process.versions.electron) {
  const child = spawnSync(require("../vendor/test-runner/node_modules/electron"), [__filename, "--native"], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, stdio: "inherit"
  });
  process.exit(child.status ?? 1);
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-money-runtime-"));
process.env.BUSINESS_MANAGER_USER_DATA = root;
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "1";
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = native ? "0" : "1";
const oldLoad = Module._load;
Module._load = function (name, parent, main) {
  return name === "electron" ? { app: { getPath: () => root } } : oldLoad.call(this, name, parent, main);
};
const store = require("../src/store");
const { moneyFormatVersion, sealLegacyMoneyReader } = require("../src/store/money-format");
const { checksum } = require("../src/store/business-backup");
const scalar = (db, sql, params = {}, fallback = null) => {
  const stmt = db.prepare(sql);
  try { stmt.bind(params); return stmt.step() ? Object.values(stmt.getAsObject())[0] : fallback; }
  finally { stmt.free(); }
};
const evidence = { native, cases: [] };
(async () => {
  const SQL = await require("../vendor/sqljs/node_modules/sql.js")();
  const empty = new SQL.Database(); assert.equal(moneyFormatVersion(empty, scalar), 1); empty.close();
  const legacyState = await store.loadState();
  const completeBackup = await store.queryBusinessBackupSnapshot();
  const sign = snapshot => {
    for (const module of Object.values(snapshot.modules)) {
      module.counts = Object.fromEntries(Object.entries(module.tables).map(([table, rows]) => [table, rows.length]));
      module.tables = structuredClone(module.tables);
      module.checksum = checksum(module.tables);
    }
    const { checksum: ignored, ...content } = snapshot;
    snapshot.checksum = checksum(content);
    return snapshot;
  };
  for (const name of ["injected-format", "legacy-container-v2-marker"]) {
    const snapshot = structuredClone(completeBackup.snapshot);
    if (name === "injected-format") snapshot.meta.amount_format_version = "2";
    else {
      snapshot.version = 1;
      snapshot.amountFormatVersion = 2;
      delete snapshot.modules.business.tables.customer_return_account;
      delete snapshot.modules.business.tables.customer_return_account_state;
    }
    sign(snapshot);
    const before = fs.readFileSync(store.getSqliteStorePath());
    await assert.rejects(store.queryBusinessBackupInfo(snapshot), { code: "BACKUP_INTEGRITY_INVALID" });
    await assert.rejects(store.importStateAndAiSnapshot(snapshot.data, snapshot.ai, null, snapshot), { code: "BACKUP_INTEGRITY_INVALID" });
    assert.deepEqual(fs.readFileSync(store.getSqliteStorePath()), before);
    evidence.cases.push(name);
  }
  const databasePath = store.getSqliteStorePath(), original = fs.readFileSync(databasePath);
  const variants = [["unsealed-v2", "2", false], ["sealed-v2", "2", true], ["future", "99", false], ["empty", "", false], ["malformed", "1.0", false], ["marker-lost", null, true], ["broken-meta-value", "2", false], ["meta-view", "2", false], ["null-marker", "1", false], ["duplicate-marker", "1", false]];
  for (const [name, version, sealed] of variants) {
    const db = new SQL.Database(Uint8Array.from(original));
    db.run("INSERT OR REPLACE INTO app_meta(key,value) VALUES('amount_format_version','2')");
    if (sealed) sealLegacyMoneyReader(db, scalar);
    if (version === null) db.run("DELETE FROM app_meta WHERE key='amount_format_version'");
    else db.run("UPDATE app_meta SET value=$value WHERE key='amount_format_version'", { $value: version });
    if (name === "broken-meta-value") db.run("ALTER TABLE app_meta RENAME COLUMN value TO unreadable_value");
    if (name === "meta-view") db.run("ALTER TABLE app_meta RENAME TO untrusted_meta; CREATE VIEW app_meta AS SELECT * FROM untrusted_meta");
    if (["null-marker", "duplicate-marker"].includes(name)) {
      db.run("ALTER TABLE app_meta RENAME TO original_meta; CREATE TABLE app_meta(key TEXT,value TEXT); INSERT INTO app_meta SELECT key,value FROM original_meta");
      if (name === "null-marker") db.run("UPDATE app_meta SET value=NULL WHERE key='amount_format_version'");
      else db.run("INSERT INTO app_meta(key,value) VALUES('amount_format_version','2')");
    }
    const bytes = Buffer.from(db.export()); db.close();
    const source = path.join(root, `${name}.sqlite`); fs.writeFileSync(source, bytes);
    await assert.rejects(store.queryIsolatedDatabaseList(source, { module: "orderMoney" }), { code: "MONEY_FORMAT_UNSUPPORTED" });
    if (native) {
      await assert.rejects(store.restoreDatabaseFileFromBackup(source), { code: "MONEY_FORMAT_UNSUPPORTED" });
      assert.deepEqual(fs.readFileSync(databasePath), original, "restore validation precedes active-ledger replacement");
    }
    assert.deepEqual(fs.readFileSync(source), bytes, "validation cannot modify the source backup");
    // The process already cached a ready schema. A replacement must be checked
    // again, including when emergency JSON fallback is enabled.
    fs.writeFileSync(databasePath, bytes);
    process.env.BUSINESS_MANAGER_ALLOW_JSON_SAVE_FALLBACK = "1";
    await assert.rejects(store.loadState(), { code: "MONEY_FORMAT_UNSUPPORTED" });
    await assert.rejects(store.loadState(true), { code: "MONEY_FORMAT_UNSUPPORTED" });
    await assert.rejects(store.saveState(legacyState), { code: "MONEY_FORMAT_UNSUPPORTED" });
    await assert.rejects(store.mutateActionInDatabase("desktop-customer-save", { name: "Rejected Money Format", returnBalance: 0 }), { code: "MONEY_FORMAT_UNSUPPORTED" });
    assert.deepEqual(fs.readFileSync(databasePath), bytes, "rejection cannot write schema or business data");
    assert.equal(fs.existsSync(store.getJsonStorePath()), false, "an incompatible ledger cannot silently fall back to an older JSON book");
    fs.writeFileSync(databasePath, original);
    delete process.env.BUSINESS_MANAGER_ALLOW_JSON_SAVE_FALLBACK;
    evidence.cases.push(name);
  }
  assert.ok((await store.queryDatabaseList({ module: "orderMoney" })).rows.length >= 0);
  const reseeded = await store.loadState(true);
  assert.equal(reseeded.customers.length, legacyState.customers.length, "supported isolated reset still works after schema caching");
  evidence.passed = true;
  console.log(`MONEY_RUNTIME_BOUNDARY_PASS ${native ? "native" : "sqljs"}`);
})().catch(error => { evidence.error = error.stack; console.error(error.stack); process.exitCode = 1; }).finally(() => {
  fs.writeFileSync(path.join(root, "results.json"), JSON.stringify(evidence, null, 2));
  console.log(`Evidence: ${root}`);
});
