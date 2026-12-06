const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { app } = require("electron");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const root = process.env.BUSINESS_MANAGER_USER_DATA;
const crashMode = process.argv.find((value) => value.startsWith("--crash-writer="))?.split("=")[1] || "";

async function runCrashWriter(mode) {
  const Database = require(path.join(__dirname, "..", "vendor", "native-sqlite", "node_modules", "better-sqlite3"));
  const dbPath = path.join(root, "business-manager.sqlite");
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = FULL");
  db.exec("BEGIN IMMEDIATE");
  db.prepare("INSERT INTO app_meta(key,value) VALUES('durability_crash_probe',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(mode === "committed" ? "committed" : "uncommitted");
  if (mode === "committed") db.exec("COMMIT");
  fs.writeSync(1, JSON.stringify({ type: "durability-crash-checkpoint", mode, phase: mode === "committed" ? "committed" : "inserted" }) + "\n");
  process.exit(mode === "committed" ? 92 : 91);
}

async function run() {
  if (crashMode) return runCrashWriter(crashMode);
  const {
    checkpointDatabaseForShutdown,
    createAutomaticDatabaseBackup,
    databaseHealthCheck,
    getSqliteStorePath,
    inspectDatabaseIntegrity,
    loadState
  } = require("../src/store");
  const {
    isUncleanSession,
    markSessionActive,
    markSessionClean,
    markSessionFailed,
    markSessionRecovering,
    readSessionMarker
  } = require("../src/session-marker");

  await loadState();
  const health = await databaseHealthCheck();
  assert(health.ok, `Fresh durability fixture should be healthy: ${health.issues?.join("; ")}`);
  assert(Number(health.pragmas?.synchronous) === 2, "Native SQLite connections must use synchronous=FULL.");

  const active = markSessionActive(root, { appVersion: "test" });
  assert(isUncleanSession(readSessionMarker(root)), "An active session marker should be treated as unclean after a crash.");
  const clean = markSessionClean(root, active, { closeReason: "test" });
  assert(clean.status === "clean" && !isUncleanSession(readSessionMarker(root)), "A normal controlled exit should atomically mark the session clean.");
  const recovering = markSessionRecovering(root, clean, { appVersion: "test" });
  const failed = markSessionFailed(root, recovering, { phase: "test", errorCode: "TEST", errorMessage: "simulated" });
  assert(failed.status === "failed" && isUncleanSession(readSessionMarker(root)), "Recovery failures must remain visible to the next startup.");

  const child = (mode) => {
    const result = spawnSync(process.execPath, [__filename, `--crash-writer=${mode}`], {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, BUSINESS_MANAGER_USER_DATA: root, BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1", BUSINESS_MANAGER_DISABLE_GPU: "1" },
      encoding: "utf8", windowsHide: true, timeout: 15000
    });
    assert(!result.error, `Crash writer ${mode} failed to launch: ${result.error?.message || ""}`);
    assert(result.status === (mode === "committed" ? 92 : 91), `Crash writer ${mode} did not reach its dedicated abrupt exit: ${result.status}`);
    const checkpoints = String(result.stdout || "").split(/\r?\n/).flatMap(line => { try { return [JSON.parse(line)]; } catch (_error) { return []; } });
    const reached = checkpoints.find(value => value?.type === "durability-crash-checkpoint" && value.mode === mode);
    assert(reached?.phase === (mode === "committed" ? "committed" : "inserted"), `Crash writer ${mode} did not report the actual SQLite write checkpoint.`);
    return result;
  };
  child("uncommitted");
  const Database = require(path.join(__dirname, "..", "vendor", "native-sqlite", "node_modules", "better-sqlite3"));
  const dbPath = getSqliteStorePath();
  let probe = new Database(dbPath);
  let row = probe.prepare("SELECT value FROM app_meta WHERE key='durability_crash_probe'").get();
  probe.close();
  assert(!row, "An interrupted uncommitted transaction must roll back completely.");

  child("committed");
  probe = new Database(dbPath);
  row = probe.prepare("SELECT value FROM app_meta WHERE key='durability_crash_probe'").get();
  probe.prepare("DELETE FROM app_meta WHERE key='durability_crash_probe'").run();
  probe.close();
  assert(row?.value === "committed", "A committed FULL+WAL transaction must survive an abrupt process termination.");

  const integrity = await inspectDatabaseIntegrity({ full: true });
  assert(integrity.ok, `Integrity check should pass after simulated crashes: ${integrity.issues?.join("; ")}`);
  const backup = await createAutomaticDatabaseBackup("durability-test", { force: true });
  assert(backup.path && fs.existsSync(backup.path) && fs.statSync(backup.path).size > 0, "Recovery backup should be a real non-empty SQLite file.");
  const checkpoint = await checkpointDatabaseForShutdown();
  assert(checkpoint.ok, `Shutdown checkpoint should finish with a healthy database: ${checkpoint.issues?.join("; ")}`);
  console.log("DURABILITY_TEST_PASS");
}

app.whenReady().then(run).then(() => app.exit(0)).catch((error) => {
  console.error(error.stack || error);
  app.exit(1);
});
