const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const {
  expectedSchemaObjects,
  expectedColumns,
  parsePendingMigrations,
  classifyIntegrityState,
  assertCompleteInventory,
  verifyDashboardSchema
} = require("./apply-cloud-d1-migrations");

const root = path.resolve(__dirname, "..");
const workerRoot = path.join(root, "cloud", "worker");
const wrangler = path.join(workerRoot, "node_modules", "wrangler", "bin", "wrangler.js");
const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-cloud-integrity-"));
const migrationRoot = path.join(runtimeRoot, "migrations");
const persistRoot = path.join(runtimeRoot, "state");
const configPath = path.join(runtimeRoot, "wrangler.jsonc");

function run(args, expectSuccess = true) {
  const startedAt = Date.now();
  const phase = args.slice(0, 3).join(' ');
  console.log(JSON.stringify({ event: 'd1-start', phase, startedAt: new Date(startedAt).toISOString(), parentPid: process.pid }));
  const result = spawnSync(process.execPath, [wrangler, ...args, "--config", configPath], {
    cwd: runtimeRoot,
    encoding: "utf8",
    windowsHide: true
  });
  console.log(JSON.stringify({ event: 'd1-close', phase, childPid: result.pid, durationMs: Date.now() - startedAt,
    status: result.status, signal: result.signal, error: result.error?.message }));
  if (expectSuccess) assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  else assert.notEqual(result.status, 0, "The command was expected to fail.");
  return result;
}

function execute(sql, expectSuccess = true) {
  return run(["d1", "execute", "integrity-db", "--local", "--persist-to", persistRoot, "--command", sql], expectSuccess);
}

function query(sql) {
  const result = run(["d1", "execute", "integrity-db", "--local", "--persist-to", persistRoot, "--command", sql, "--json"]);
  const parsed = JSON.parse(result.stdout);
  return parsed[0]?.results || [];
}

try {
  const auditMigration=require("./apply-cloud-d1-migrations");
  assert.equal(auditMigration.classifyAuditMigration({}),"absent");
  const auditInventory={schema:[...auditMigration.expectedAuditObjects],columns:[...auditMigration.expectedAuditColumns],triggers:Object.fromEntries(auditMigration.auditTriggerDefinitions())};
  assert.equal(auditMigration.classifyAuditMigration(auditInventory),"complete");
  assert.equal(auditMigration.classifyAuditMigration({...auditInventory,columns:auditInventory.columns.slice(1)}),"partial");
  assert.equal(auditMigration.classifyAuditMigration({...auditInventory,triggers:{...auditInventory.triggers,trg_backup_upload_release_status:"old trigger"}}),"partial");
  assert.deepEqual(parsePendingMigrations(`
    Migrations to be applied:
    0007_backup_integrity.sql
    0008_future.sql
    0007_backup_integrity.sql
  `), ["0007_backup_integrity.sql", "0008_future.sql"]);
  assert.equal(classifyIntegrityState({ schema: [], columns: [] }), "absent");
  assert.equal(classifyIntegrityState({ schema: [expectedSchemaObjects[0]], columns: [] }), "partial");
  const completeInventory = { schema: [...expectedSchemaObjects], columns: [...expectedColumns] };
  assert.equal(classifyIntegrityState(completeInventory), "complete");
  assert.doesNotThrow(() => assertCompleteInventory(completeInventory));
  assert.throws(() => assertCompleteInventory({ schema: [], columns: [] }), /结构校验失败/);

  fs.mkdirSync(migrationRoot, { recursive: true });
  fs.writeFileSync(path.join(runtimeRoot, "worker.js"), "export default {};\n", "utf8");
  fs.writeFileSync(configPath, JSON.stringify({
    name: "business-manager-cloud-integrity-test",
    main: "./worker.js",
    compatibility_date: "2026-07-19",
    d1_databases: [{ binding: "DB", database_name: "integrity-db", database_id: "00000000-0000-0000-0000-000000000000", migrations_dir: "./migrations" }]
  }, null, 2), "utf8");
  for (let index = 1; index <= 6; index += 1) {
    const name = fs.readdirSync(path.join(workerRoot, "migrations")).find((file) => file.startsWith(String(index).padStart(4, "0")));
    fs.copyFileSync(path.join(workerRoot, "migrations", name), path.join(migrationRoot, name));
  }
  run(["d1", "migrations", "apply", "integrity-db", "--local", "--persist-to", persistRoot]);
  execute(`
    INSERT INTO account (id, username, username_key, auth_salt, password_hash, recovery_hash, status, created_at, updated_at, unlicensed_expires_at)
      VALUES ('a1', 'owner', 'owner', 'salt', 'password', 'recovery', 'active', '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z');
    INSERT INTO account_license (account_id, status, perpetual, expires_at, max_devices, cloud_quota_bytes, features_json, update_channel, last_duration_unit, last_duration_value, version, updated_at)
      VALUES ('a1', 'active', 0, '2027-07-01T00:00:00.000Z', 2, 1000, '["backup"]', 'stable', 'year', 1, 1, '2026-07-01T00:00:00.000Z');
    INSERT INTO device (id, account_id, install_id, name, platform, arch, app_version, public_key_jwk, status, activated_at, last_seen_at)
      VALUES ('d1', 'a1', 'install-000000000001', 'PC', 'win32', 'x64', '1.0.0', '{}', 'active', '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z');
    INSERT INTO backup_upload (id, account_id, device_id, local_date, app_version, schema_version, original_bytes, expected_bytes, chunk_count, wrapped_key, key_version, object_prefix, status, created_at, expires_at)
      VALUES ('u1', 'a1', 'd1', '2026-07-01', '1.0.0', 6, 300, 300, 1, 'wrapped', 'backup-v1', 'prefix/upload', 'uploading', '2026-07-01T00:00:00.000Z', '2027-07-01T00:00:00.000Z');
    INSERT INTO cloud_backup (id, account_id, device_id, local_date, app_version, schema_version, original_bytes, stored_bytes, chunk_count, wrapped_key, key_version, manifest_json, object_prefix, health_status, retained_class, created_at)
      VALUES ('b1', 'a1', 'd1', '2026-07-02', '1.0.0', 6, 400, 400, 1, 'wrapped', 'backup-v1', '{}', 'prefix/backup', 'healthy', 'daily', '2026-07-02T00:00:00.000Z');
    INSERT INTO restore_token (id, account_id, backup_id, token_hash, purpose, expires_at, created_at)
      VALUES ('r1', 'a1', 'b1', 'hash', 'seller-package', '2027-07-01T00:00:00.000Z', '2026-07-02T00:00:00.000Z');
  `);
  fs.copyFileSync(path.join(workerRoot, "migrations", "0007_backup_integrity.sql"), path.join(migrationRoot, "0007_backup_integrity.sql"));
  run(["d1", "migrations", "apply", "integrity-db", "--local", "--persist-to", persistRoot]);

  assert.deepEqual(query("SELECT committed_bytes, reserved_bytes FROM account_backup_usage WHERE account_id = 'a1'"), [
    { committed_bytes: 400, reserved_bytes: 300 }
  ]);
  assert.equal(query("SELECT protocol_version FROM restore_token WHERE id = 'r1'")[0].protocol_version, 1, "Historical restore packages must remain V1.");
  assert(query("PRAGMA table_info(backup_object_cleanup)").length > 0, "The persistent R2 cleanup queue must exist after upgrade.");

  const quotaFailure = execute(`INSERT INTO backup_upload
    (id, account_id, device_id, local_date, app_version, schema_version, original_bytes, expected_bytes, chunk_count, wrapped_key, key_version, object_prefix, status, created_at, expires_at)
    VALUES ('u2', 'a1', 'd1', '2026-07-03', '1.0.0', 6, 400, 400, 1, 'wrapped', 'backup-v1', 'prefix/upload-2', 'uploading', '2026-07-03T00:00:00.000Z', '2027-07-01T00:00:00.000Z')`, false);
  assert(`${quotaFailure.stdout}\n${quotaFailure.stderr}`.includes("CLOUD_QUOTA_EXCEEDED"));
  execute("UPDATE backup_upload SET status = 'aborted' WHERE id = 'u1'");
  assert.equal(query("SELECT reserved_bytes FROM account_backup_usage WHERE account_id = 'a1'")[0].reserved_bytes, 0);
  execute("UPDATE cloud_backup SET cleanup_requested_at = '2026-07-30T00:00:00.000Z' WHERE id = 'b1'");
  assert.equal(query("SELECT committed_bytes FROM account_backup_usage WHERE account_id = 'a1'")[0].committed_bytes, 0);

  for (const name of fs.readdirSync(path.join(workerRoot, "migrations")).filter((file) => /^\d{4}_.*\.sql$/.test(file) && file > "0007_backup_integrity.sql")) {
    fs.copyFileSync(path.join(workerRoot, "migrations", name), path.join(migrationRoot, name));
  }
  run(["d1", "migrations", "apply", "integrity-db", "--local", "--persist-to", persistRoot]);
  let dashboardInventory;
  verifyDashboardSchema("local", "integrity-db", (_environment, _database, sql) => {
    for (const statement of sql.split(";").filter((part) => part.trim())) {
      assert((statement.match(/\bUNION\s+ALL\b/gi) || []).length < 5, "D1 schema verification must respect the five-term compound SELECT limit.");
    }
    dashboardInventory = JSON.parse(run(["d1", "execute", "integrity-db", "--local", "--persist-to", persistRoot, "--command", sql, "--json"]).stdout);
    return dashboardInventory;
  });
  assert.throws(() => verifyDashboardSchema("local", "integrity-db", () => dashboardInventory.map((result) => ({
    ...result, results: (result.results || []).filter((row) => row.value !== "dashboard_sales_projection_state.daily_from")
  }))), /dashboard_sales_projection_state.daily_from/, "Missing projection columns in later statement results must still fail verification.");

  console.log("CLOUD_INTEGRITY_TEST_PASS");
} finally {
  fs.rmSync(runtimeRoot, { recursive: true, force: true });
}
