const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const projectRoot = path.resolve(__dirname, "..");
const matrixRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-update-history-"));
const executableOverride = String(process.env.BUSINESS_MANAGER_HISTORY_PROBE_EXECUTABLE || "").trim();
const executable = executableOverride || path.join(projectRoot, "vendor", "test-runner", "node_modules", "electron", "dist", "electron.exe");
const executableArgs = executableOverride ? [] : [projectRoot];
const seed = require("../src/shared/seed-data");
const initSqlJs = require("../vendor/sqljs/node_modules/sql.js");

function digest(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

async function writeLegacyDatabase(SQL, directory, schemaVersion, options = {}) {
  fs.mkdirSync(directory, { recursive: true });
  const databasePath = path.join(directory, "business-manager.sqlite");
  const db = new SQL.Database();
  db.run("CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)");
  db.run("INSERT INTO app_state (key, value, updated_at) VALUES ('state', $value, '2026-01-01T00:00:00.000Z')", { $value: JSON.stringify(seed) });
  if (schemaVersion > 0) {
    db.run("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT)");
    db.run("INSERT INTO schema_migrations (version, applied_at) VALUES ($version, '2026-01-01T00:00:00.000Z')", { $version: schemaVersion });
  }
  if (options.appMeta) {
    db.run("CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    for (const [key, value] of Object.entries(options.appMeta)) db.run("INSERT INTO app_meta (key, value) VALUES ($key, $value)", { $key: key, $value: String(value) });
  }
  if (options.pendingTable) db.run(`CREATE TABLE ${options.pendingTable} (id INTEGER PRIMARY KEY)`);
  fs.writeFileSync(databasePath, Buffer.from(db.export()));
  db.close();
  return databasePath;
}

function runProbe(name, sourceDirectory, expectedExit, expectedClassification, expectedSchemaBefore = null) {
  const probeDirectory = path.join(matrixRoot, `${name}-probe`);
  fs.cpSync(sourceDirectory, probeDirectory, { recursive: true });
  const reportPath = path.join(matrixRoot, `${name}-report.json`);
  const sourceFiles = fs.readdirSync(sourceDirectory).filter((entry) => /\.(?:sqlite|json)$/i.test(entry));
  const hashes = Object.fromEntries(sourceFiles.map((entry) => [entry, digest(path.join(sourceDirectory, entry))]));
  const result = spawnSync(executable, [...executableArgs, "--update-probe", probeDirectory, reportPath], {
    cwd: projectRoot,
    env: { ...process.env, BUSINESS_MANAGER_USER_DATA: probeDirectory },
    encoding: "utf8",
    windowsHide: true,
    timeout: 45_000
  });
  assert.equal(result.status, expectedExit, `${name} exit mismatch\nstdout=${result.stdout}\nstderr=${result.stderr}`);
  assert(fs.existsSync(reportPath), `${name} did not write a preflight report.`);
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  assert.equal(report.classification, expectedClassification, `${name} classification mismatch: ${JSON.stringify(report)}`);
  if (expectedSchemaBefore !== null) assert.equal(Number(report.sourceBeforeMigration?.schemaVersion), Number(expectedSchemaBefore), `${name} source schema mismatch.`);
  for (const [entry, hash] of Object.entries(hashes)) {
    assert.equal(digest(path.join(sourceDirectory, entry)), hash, `${name} modified the protected source ${entry}.`);
  }
  return { report, probeDirectory };
}

async function main() {
  assert(fs.existsSync(executable), `Missing Electron/package probe executable: ${executable}`);
  const SQL = await initSqlJs({ locateFile: (file) => path.join(projectRoot, "vendor", "sqljs", "node_modules", "sql.js", "dist", file) });

  for (let schemaVersion = 0; schemaVersion <= 17; schemaVersion += 1) {
    const directory = path.join(matrixRoot, `schema-${schemaVersion}-source`);
    await writeLegacyDatabase(SQL, directory, schemaVersion);
    const result = runProbe(`schema-${schemaVersion}`, directory, 0, "pass", schemaVersion);
    assert.equal(Number(result.report.schemaVersion), 17, `schema ${schemaVersion} did not migrate to 17.`);
  }

  const historicalPrograms = [
    ["0.1.1", 9], ["0.1.2", 9], ["0.1.3", 11],
    ["0.1.4", 11], ["0.1.5", 15], ["0.1.6", 15]
  ];
  for (const [version, schemaVersion] of historicalPrograms) {
    const directory = path.join(matrixRoot, `app-${version}-source`);
    await writeLegacyDatabase(SQL, directory, schemaVersion);
    const result = runProbe(`app-${version}`, directory, 0, "pass", schemaVersion);
    assert.equal(Number(result.report.schemaVersion), 17);
  }

  const jsonOnly = path.join(matrixRoot, "json-only-source");
  fs.mkdirSync(jsonOnly, { recursive: true });
  fs.writeFileSync(path.join(jsonOnly, "business-manager.json"), `${JSON.stringify(seed)}\n`, "utf8");
  runProbe("json-only", jsonOnly, 0, "pass", 0);

  const mixed = path.join(matrixRoot, "mixed-source");
  await writeLegacyDatabase(SQL, mixed, 11);
  fs.writeFileSync(path.join(mixed, "business-manager.json"), `${JSON.stringify(seed)}\n`, "utf8");
  const mixedResult = runProbe("mixed", mixed, 0, "pass", 11);
  assert.equal(mixedResult.report.sourceBeforeMigration.sourceDataFormat, "mixed");

  const dirtySnapshot = path.join(matrixRoot, "dirty-snapshot-source");
  await writeLegacyDatabase(SQL, dirtySnapshot, 15, { appMeta: { app_state_snapshot_dirty: "1" } });
  runProbe("dirty-snapshot", dirtySnapshot, 0, "pass", 15);

  const pending = path.join(matrixRoot, "pending-source");
  await writeLegacyDatabase(SQL, pending, 15, { pendingTable: "legacy__migration_pending" });
  runProbe("pending", pending, 2, "manual-repair-required", 15);

  const invariant = path.join(matrixRoot, "invariant-source");
  const invariantDatabase = await writeLegacyDatabase(SQL, invariant, 15);
  const invariantDb = new SQL.Database(fs.readFileSync(invariantDatabase));
  invariantDb.run("PRAGMA foreign_keys = OFF");
  invariantDb.run("CREATE TABLE update_probe_parent (id INTEGER PRIMARY KEY)");
  invariantDb.run("CREATE TABLE update_probe_child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES update_probe_parent(id))");
  invariantDb.run("INSERT INTO update_probe_child (id, parent_id) VALUES (1, 999)");
  fs.writeFileSync(invariantDatabase, Buffer.from(invariantDb.export()));
  invariantDb.close();
  runProbe("fatal-invariant", invariant, 1, "fatal-invariant-error");

  const corrupt = path.join(matrixRoot, "corrupt-source");
  fs.mkdirSync(corrupt, { recursive: true });
  fs.writeFileSync(path.join(corrupt, "business-manager.sqlite"), "not-a-sqlite-database", "utf8");
  runProbe("corrupt", corrupt, 3, "corrupt-database");

  const unknown = path.join(matrixRoot, "unknown-source");
  fs.mkdirSync(unknown, { recursive: true });
  // Empty input completes during Electron's ready microtask. Repeated early
  // exits catch native teardown races without accepting a crash exit code.
  for (let attempt = 0; attempt < 24; attempt += 1) {
    runProbe(`unknown-${attempt}`, unknown, 3, "corrupt-database");
  }

  console.log("UPDATE_HISTORY_MATRIX_TEST_PASS");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  fs.rmSync(matrixRoot, { recursive: true, force: true });
});
