const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { uniqueTestDir, removeDir } = require("./test-paths");
const initSqlJs = require("../vendor/sqljs/node_modules/sql.js");
const { assertInstallerWiring } = require("./update-installer-helper-test");

const root = path.resolve(__dirname, "..");
const packageVersion = process.env.BUSINESS_MANAGER_NSIS_TEST_VERSION || JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
const actualSourceVersion = process.env.BUSINESS_MANAGER_UPDATE_SOURCE_VERSION || "0.1.21";
const actualPreviousVersion = process.env.BUSINESS_MANAGER_UPDATE_PREVIOUS_VERSION || "0.1.20";
assert(/^\d+\.\d+\.\d+$/.test(actualSourceVersion) && /^\d+\.\d+\.\d+$/.test(actualPreviousVersion), "Actual installer fixture versions must be explicit version numbers.");
const installer = path.join(root, "dist", "nsis-update-e2e", `BusinessManagerUpdateE2E-Setup-${packageVersion}.exe`);
const electron = path.join(root, "vendor", "test-runner", "node_modules", "electron", "dist", "electron.exe");
const guid = "7f351662-cf5c-47fb-84e6-a6ed95c13407";
const installRegistry = `HKCU\\Software\\${guid}`;
const uninstallRegistry = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${guid}`;
let installerLease=null,installerLeaseUsers=0;
function lockInstallerTests(){
  if(!installerLease){
    const db=new (require('node:sqlite').DatabaseSync)(path.join(os.tmpdir(),'business-manager-nsis-'+guid+'.sqlite'));
    try{db.exec('PRAGMA busy_timeout=120000;BEGIN EXCLUSIVE');installerLease=db;}catch(error){db.close();throw error;}
  }
  installerLeaseUsers++;let closed=false;
  return {close(){if(closed)return;closed=true;if(--installerLeaseUsers===0){installerLease.exec('ROLLBACK');installerLease.close();installerLease=null;}}};
}

function registry(args) {
  return spawnSync("reg.exe", args, { encoding: "utf8", windowsHide: true });
}

function clearRegistry() {
  registry(["delete", installRegistry, "/f"]);
  registry(["delete", uninstallRegistry, "/f"]);
}

function hash(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function dashboardTaskSnapshot() {
  const result = spawnSync("schtasks.exe", ["/Query", "/TN", "BusinessManager Cloud Dashboard", "/XML"], { encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  return { status: result.status, digest: result.status === 0 ? crypto.createHash("sha256").update(result.stdout).digest("hex") : "" };
}

function processExists(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function waitFor(check, timeoutMs = 90_000) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const poll = () => {
      try {
        const result = check();
        if (result) return resolve(result);
      } catch (_error) {}
      if (Date.now() - startedAt >= timeoutMs) return reject(new Error("Timed out waiting for isolated NSIS update state."));
      setTimeout(poll, 250);
    };
    poll();
  });
}

function waitForProcessExit(child, timeoutMs = 90_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timed out waiting ${timeoutMs} ms for isolated NSIS installer to exit.`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function seedDatabase(dataRoot, sourceAppRoot = "") {
  const sourceExecutable = sourceAppRoot ? path.join(sourceAppRoot, "BusinessManager.exe") : electron;
  const result = spawnSync(sourceExecutable, sourceAppRoot ? [] : [root], {
    cwd: root,
    env: {
      ...process.env,
      BUSINESS_MANAGER_PACKAGE_PROBE: "1",
      APPDATA: path.join(dataRoot,'isolated-roaming'),
      BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1",
      BUSINESS_MANAGER_USER_DATA: dataRoot,
      BUSINESS_MANAGER_DISABLE_GPU: "1"
    },
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const probe = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
  const sourceSchemaVersion = Number(probe.health?.schemaVersion);
  assert(Number.isSafeInteger(sourceSchemaVersion) && sourceSchemaVersion > 0, "The source fixture must report its actual database schema.");
  return sourceSchemaVersion;
}

async function scenario(name, failStartup, sourceVersion = "0.1.3", sourceLayout = "root", options = {}) {
  const lease=lockInstallerTests();
  const scenarioRoot = uniqueTestDir(`test-nsis-${name}`, { parent: os.tmpdir() });
  const installRoot = path.join(scenarioRoot, "BusinessManager");
  const dataRoot = path.join(scenarioRoot, "data");
  const stageRoot = path.join(scenarioRoot, "stage");
  let runningSourceProcess = null;
  let unrelatedProcess = null;
  let succeeded=false;
  try {
    clearRegistry();
    fs.mkdirSync(installRoot, { recursive: true });
    const sourceInstallPath = sourceLayout === "slot" ? path.join(installRoot, "versions", sourceVersion) : installRoot;
    fs.mkdirSync(sourceInstallPath, { recursive: true });
    if (options.sourceAppRoot) fs.cpSync(options.sourceAppRoot, sourceInstallPath, { recursive: true });
    else fs.copyFileSync(process.execPath, path.join(sourceInstallPath, "BusinessManager.exe"));
    fs.writeFileSync(path.join(sourceInstallPath, "source-version.txt"), `${sourceVersion}\n`, "utf8");
    if (options.legacyRootFixture) {
      fs.mkdirSync(path.join(sourceInstallPath, "resources", "app"), { recursive: true });
      fs.writeFileSync(path.join(sourceInstallPath, "resources", "app", "package.json"), "{}", "utf8");
    }
    const sourceSchemaVersion = seedDatabase(dataRoot, options.sourceAppRoot || "");
    const databasePath = path.join(dataRoot, "business-manager.sqlite");
    const sourceHash = hash(databasePath);
    if (options.completedUpdateMarker) {
      const priorVersion = options.previousVersion || "0.1.20";
      const priorSlot = path.join(installRoot, "versions", priorVersion);
      fs.mkdirSync(path.join(priorSlot, "resources", "app"), { recursive: true });
      fs.copyFileSync(process.execPath, path.join(priorSlot, "BusinessManager.exe"));
      fs.writeFileSync(path.join(priorSlot, "resources", "app", "package.json"), "{}", "utf8");
      if (!options.sourceAppRoot) {
        fs.mkdirSync(path.join(sourceInstallPath, "resources", "app"), { recursive: true });
        fs.writeFileSync(path.join(sourceInstallPath, "resources", "app", "package.json"), "{}", "utf8");
      }
      const oldLauncher = options.sourceAppRoot && path.join(options.sourceAppRoot, "launcher");
      if (oldLauncher && fs.existsSync(oldLauncher)) fs.cpSync(oldLauncher, path.join(installRoot, "launcher"), { recursive: true });
      else {
        fs.mkdirSync(path.join(installRoot, "launcher"), { recursive: true });
        fs.copyFileSync(process.execPath, path.join(installRoot, "launcher", "BusinessManagerLauncher.exe"));
      }
      const pointer = { layoutVersion: 1, version: sourceVersion, slot: sourceInstallPath, committedAt: new Date().toISOString(), source: "test-committed" };
      fs.writeFileSync(path.join(installRoot, "current.json"), JSON.stringify(pointer));
      fs.writeFileSync(path.join(installRoot, "last-known-good.json"), JSON.stringify(pointer));
      fs.writeFileSync(path.join(installRoot, "active-install-path.txt"), sourceInstallPath);
      fs.writeFileSync(path.join(installRoot, "active-version.txt"), sourceVersion);
      fs.writeFileSync(path.join(installRoot, "pending-update.json"), JSON.stringify({
        layoutVersion: 1, attemptId: `completed-${name}`, state: "committed", fromVersion: priorVersion,
        targetVersion: sourceVersion, previousSlot: priorSlot, candidateSlot: sourceInstallPath, databaseBackupPath: databasePath
      }));
    }
    if (!options.skipRegistry) {
      assert.equal(registry(["add", installRegistry, "/v", "InstallLocation", "/t", "REG_SZ", "/d", installRoot, "/f"]).status, 0);
      assert.equal(registry(["add", uninstallRegistry, "/v", "DisplayVersion", "/t", "REG_SZ", "/d", sourceVersion, "/f"]).status, 0);
      if (options.failingUninstaller) {
        assert.equal(registry(["add", uninstallRegistry, "/v", "UninstallString", "/t", "REG_SZ", "/d", `"${path.join(sourceInstallPath, "BusinessManager.exe")}" /currentuser`, "/f"]).status, 0);
      }
    }
    if (options.internalUpdateMarker) {
      assert(sourceLayout === "slot", "Internal update marker fixture requires a version-slot source.");
      const pointer = { layoutVersion: 1, version: sourceVersion, slot: sourceInstallPath, committedAt: new Date().toISOString(), source: "test-current" };
      fs.writeFileSync(path.join(installRoot, "current.json"), JSON.stringify(pointer), "utf8");
      fs.writeFileSync(path.join(installRoot, "last-known-good.json"), JSON.stringify(pointer), "utf8");
      fs.writeFileSync(path.join(installRoot, "active-install-path.txt"), sourceInstallPath, "utf8");
      fs.writeFileSync(path.join(installRoot, "active-version.txt"), sourceVersion, "utf8");
      fs.writeFileSync(path.join(installRoot, "pending-update.json"), JSON.stringify({
        layoutVersion: 1,
        attemptId: `preexisting-${name}`,
        fromVersion: sourceVersion,
        targetVersion: packageVersion,
        previousSlot: sourceInstallPath,
        candidateSlot: path.join(installRoot, "versions", packageVersion),
        databaseBackupPath: databasePath,
        state: "staged"
      }), "utf8");
      const holdScript = path.join(scenarioRoot, "hold-source-open.js");
      fs.writeFileSync(holdScript, "setInterval(() => {}, 1000);\n", "utf8");
      runningSourceProcess = spawn(path.join(sourceInstallPath, "BusinessManager.exe"), [holdScript], {
        cwd: sourceInstallPath,
        windowsHide: true,
        stdio: "ignore"
      });
      await waitFor(() => processExists(runningSourceProcess.pid), 10_000);
      const unrelatedRoot = `${installRoot}-unrelated`;
      fs.mkdirSync(unrelatedRoot, { recursive: true });
      fs.copyFileSync(process.execPath, path.join(unrelatedRoot, "BusinessManager.exe"));
      unrelatedProcess = spawn(path.join(unrelatedRoot, "BusinessManager.exe"), [holdScript, installRoot], {
        cwd: unrelatedRoot, windowsHide: true, stdio: "ignore"
      });
      await waitFor(() => processExists(unrelatedProcess.pid), 10_000);
    }
    const env = {
      ...process.env,
      APPDATA: path.join(dataRoot,'isolated-roaming'),
      BUSINESS_MANAGER_USER_DATA: dataRoot,
      BUSINESS_MANAGER_UPDATE_TEST_STAGE_ROOT: stageRoot,
      BUSINESS_MANAGER_NSIS_TEST_MODE: "1",
      BUSINESS_MANAGER_DISABLE_GPU: "1",
      BUSINESS_MANAGER_UPDATE_TEST_EXIT_AFTER_READY: failStartup ? "0" : "1",
      BUSINESS_MANAGER_UPDATE_TEST_EXIT_AFTER_READY_MS: failStartup ? "250" : "2500",
      BUSINESS_MANAGER_UPDATE_TEST_FAIL_STARTUP: failStartup ? "1" : "0",
      BUSINESS_MANAGER_LAUNCH_TIMEOUT_MS: "15000",
      BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1",
      BUSINESS_MANAGER_LAUNCH_STABILITY_MS: "1500"
    };
    const installerArgs = ["/S", "/currentuser"];
    if (sourceLayout === "slot") installerArgs.push(`/D=${path.join(installRoot, "versions", packageVersion)}`);
    else if (options.installDir) installerArgs.push(`/D=${installRoot}`);
    const child = spawn(installer, installerArgs, { cwd: root, env, windowsHide: true, stdio: "ignore" });
    const exitCode = await waitForProcessExit(child);
    assert.equal(exitCode, 0, `${name} installer exited with ${exitCode}`);
    const currentPath = path.join(installRoot, "current.json");
    const pendingPath = path.join(installRoot, "pending-update.json");
    const current = await waitFor(() => {
      if (!fs.existsSync(currentPath)) return null;
      const value = JSON.parse(fs.readFileSync(currentPath, "utf8"));
      if (failStartup && value.version === sourceVersion && fs.existsSync(pendingPath)) {
        const pending = JSON.parse(fs.readFileSync(pendingPath, "utf8"));
        if (pending.state === "rolled-back" && pending.targetVersion === packageVersion) return value;
      }
      if (!failStartup && value.version === packageVersion) return value;
      return null;
    });
    assert.equal(current.version, failStartup ? sourceVersion : packageVersion);
    if (options.internalUpdateMarker) {
      assert(!processExists(runningSourceProcess?.pid), "Internal update must stop this installation's old process before file replacement.");
      assert(processExists(unrelatedProcess?.pid), "An unrelated same-name process outside the installation root must remain running.");
    }
    assert(fs.existsSync(path.join(installRoot, "launcher", "BusinessManagerLauncher.exe")));
    const previousSlotName = sourceVersion === "legacy-unknown"
      ? fs.readdirSync(path.join(installRoot, "versions"), { withFileTypes: true })
        .find((entry) => entry.isDirectory() && entry.name.startsWith("legacy-unknown-"))?.name
      : sourceVersion;
    const previousSlot = path.join(installRoot, "versions", previousSlotName || sourceVersion);
    assert(fs.existsSync(path.join(previousSlot, "BusinessManager.exe")));
    if (failStartup) {
      const failedSlot = path.join(installRoot, "versions", packageVersion);
      assert(
        !fs.existsSync(failedSlot) || (
          !fs.existsSync(path.join(failedSlot, "BusinessManager.exe"))
          || fs.existsSync(path.join(failedSlot, ".failed-update.json"))
        ),
        "Failed candidate must be deleted, disabled, or tombstoned before rollback is committed."
      );
      assert.equal(hash(databasePath), sourceHash, "Startup rollback must restore the original database hash.");
      const pending = await waitFor(() => {
        if (!fs.existsSync(pendingPath)) return null;
        const value = JSON.parse(fs.readFileSync(pendingPath, "utf8"));
        return value.state === "rolled-back" ? value : null;
      });
      assert.equal(pending.state, "rolled-back");
      assert.equal(fs.readFileSync(path.join(installRoot, "active-install-path.txt"), "utf8"), previousSlot);
      assert.equal(fs.readFileSync(path.join(installRoot, "active-version.txt"), "utf8"), sourceVersion);
    } else {
      assert(fs.existsSync(path.join(installRoot, "versions", packageVersion, "BusinessManager.exe")));
      const pending = await waitFor(() => {
        if (!fs.existsSync(pendingPath)) return null;
        const value = JSON.parse(fs.readFileSync(pendingPath, "utf8"));
        return value.state === "committed" ? value : null;
      });
      assert.equal(pending.state, "committed");
      assert.equal(pending.sourceManifest?.sourceAppVersion, sourceVersion);
      assert.equal(path.resolve(pending.previousSlot), path.resolve(previousSlot), "A completed earlier marker must not replace the actual previous stable slot.");
      assert.equal(Number(pending.sourceManifest?.sourceSchemaVersion), sourceSchemaVersion, "The update manifest must preserve the detected source database schema.");
      assert.equal(pending.sourceManifest?.databaseQuickCheck, "ok");
      assert.equal(pending.stabilityObservedMs, 1500, "The NSIS candidate must survive the configured post-ready observation before commit.");
      assert(["business-ready", "authorization-gate"].includes(pending.accessMode), "The committed candidate must report an explicit access mode.");
      assert(fs.existsSync(pending.onlineDatabaseBackupPath), "Bootstrap update must retain a verified SQLite online backup in addition to the raw archive.");
      assert(fs.existsSync(pending.rawDatabaseArchivePath), "Bootstrap update must retain the original SQLite file archive.");
      await waitFor(() => !processExists(pending.candidatePid), 30_000);
    }
    console.log(`NSIS_SCENARIO_PASS ${name}`);
    succeeded=true;
    return { name, sourceVersion, sourceSchemaVersion, failStartup, currentVersion: current.version, ...(options.preserve?{scenarioRoot,installRoot,dataRoot,stageRoot}: {}) };
  } finally {
    if (runningSourceProcess && processExists(runningSourceProcess.pid)) {
      try { runningSourceProcess.kill(); } catch (_error) {}
    }
    if (unrelatedProcess && processExists(unrelatedProcess.pid)) {
      try { unrelatedProcess.kill(); } catch (_error) {}
    }
    clearRegistry();
    try {
      if(succeeded&&!options.preserve)removeDir(scenarioRoot, { attempts: 8, delayMs: 250 });
      else console.log('NSIS_EVIDENCE_RETAINED',scenarioRoot);
    } catch (error) {
      if (error?.code !== "EBUSY" && error?.code !== "EPERM" && error?.code !== "EACCES") throw error;
      console.warn(`Deferred isolated NSIS test cleanup for ${scenarioRoot}: ${error.code}`);
    }
    lease.close();
  }
}

async function maintenanceScenario(name, sourceVersion, dataState) {
  const scenarioRoot = uniqueTestDir(`test-nsis-${name}`, { parent: os.tmpdir() });
  const installRoot = path.join(scenarioRoot, "BusinessManager");
  const dataRoot = path.join(scenarioRoot, "data");
  const stageRoot = path.join(scenarioRoot, "stage");
  try {
    clearRegistry();
    fs.mkdirSync(installRoot, { recursive: true });
    fs.copyFileSync(process.execPath, path.join(installRoot, "BusinessManager.exe"));
    seedDatabase(dataRoot);
    const databasePath = path.join(dataRoot, "business-manager.sqlite");
    if (dataState === "pending") {
      const SQL = await initSqlJs({ locateFile: (file) => path.join(root, "vendor", "sqljs", "node_modules", "sql.js", "dist", file) });
      const database = new SQL.Database(fs.readFileSync(databasePath));
      database.run("CREATE TABLE legacy__migration_pending (id INTEGER PRIMARY KEY)");
      fs.writeFileSync(databasePath, Buffer.from(database.export()));
      database.close();
    } else if (dataState === "corrupt") {
      fs.writeFileSync(databasePath, "not-a-sqlite-database", "utf8");
    } else {
      throw new Error(`Unsupported maintenance data state: ${dataState}`);
    }
    const sourceHash = hash(databasePath);
    assert.equal(registry(["add", installRegistry, "/v", "InstallLocation", "/t", "REG_SZ", "/d", installRoot, "/f"]).status, 0);
    assert.equal(registry(["add", uninstallRegistry, "/v", "DisplayVersion", "/t", "REG_SZ", "/d", sourceVersion, "/f"]).status, 0);
    const child = spawn(installer, ["/S", "/currentuser"], {
      cwd: root,
      env: {
        ...process.env,
        BUSINESS_MANAGER_USER_DATA: dataRoot,
        BUSINESS_MANAGER_UPDATE_TEST_STAGE_ROOT: stageRoot,
        BUSINESS_MANAGER_NSIS_TEST_MODE: "1",
        BUSINESS_MANAGER_UPDATE_TEST_EXIT_MAINTENANCE: "1",
        BUSINESS_MANAGER_DISABLE_GPU: "1"
      },
      windowsHide: true,
      stdio: "ignore"
    });
    assert.equal(await waitForProcessExit(child), 0, `${name} installer failed.`);
    const pendingPath = path.join(installRoot, "pending-update.json");
    const pending = await waitFor(() => {
      if (!fs.existsSync(pendingPath)) return null;
      const value = JSON.parse(fs.readFileSync(pendingPath, "utf8"));
      return value.state === "maintenance" ? value : null;
    });
    assert.equal(hash(databasePath), sourceHash, "Maintenance bootstrap must not mutate the source database.");
    assert(!fs.existsSync(path.join(installRoot, "current.json")), "Maintenance bootstrap must not commit the candidate pointer.");
    assert(fs.existsSync(path.join(installRoot, "BusinessManager.exe")), "The original installation must remain available during maintenance.");
    const previousSlot = sourceVersion === "legacy-unknown"
      ? fs.readdirSync(path.join(installRoot, "versions"), { withFileTypes: true })
        .find((entry) => entry.isDirectory() && entry.name.startsWith("legacy-unknown-"))?.name
      : sourceVersion;
    assert(previousSlot, "Maintenance must create a named legacy source slot.");
    assert(fs.existsSync(path.join(installRoot, "versions", previousSlot, "BusinessManager.exe")));
    assert(fs.existsSync(pending.rawDatabaseArchivePath), "Maintenance bootstrap must retain the raw source database archive.");
    if (dataState === "pending") assert(fs.existsSync(pending.onlineDatabaseBackupPath), "Readable pending data must retain a verified online backup.");
    if (dataState === "corrupt") assert(!pending.onlineDatabaseBackupPath || !fs.existsSync(pending.onlineDatabaseBackupPath), "Corrupt data must not be represented as a verified online backup.");
    return { name, sourceVersion, dataState, state: pending.state };
  } finally {
    clearRegistry();
    try { removeDir(scenarioRoot, { attempts: 8, delayMs: 250 }); } catch (error) {
      if (error?.code !== "EBUSY" && error?.code !== "EPERM" && error?.code !== "EACCES") throw error;
      console.warn(`Deferred isolated NSIS test cleanup for ${scenarioRoot}: ${error.code}`);
    }
  }
}

async function main() {
  const lease=lockInstallerTests();
  assertInstallerWiring();
  assert(fs.existsSync(installer), `Missing isolated installer: ${installer}. Run npm.cmd run package:nsis:update-e2e first.`);
  const productionDashboardTask = dashboardTaskSnapshot();
  clearRegistry();
  try {
    const upgrades = [];
    for (const sourceVersion of ["0.1.1", "0.1.3", "0.1.4", "0.1.6"]) {
      upgrades.push(await scenario(`upgrade-${sourceVersion}`, false, sourceVersion));
    }
    upgrades.push(await scenario("upgrade-source-slot-0.1.6", false, "0.1.6", "slot"));
    upgrades.push(await scenario("upgrade-previous-stable-0.1.19", false, "0.1.19", "slot"));
    upgrades.push(await scenario("upgrade-current-stable-0.1.20", false, "0.1.20", "slot"));
    upgrades.push(await scenario(`upgrade-current-stable-${actualSourceVersion}`, false, actualSourceVersion, "slot", {
      sourceAppRoot: process.env.BUSINESS_MANAGER_UPDATE_SOURCE_APP || ""
    }));
    upgrades.push(await scenario(`upgrade-completed-marker-${actualSourceVersion}`, false, actualSourceVersion, "slot", {
      sourceAppRoot: process.env.BUSINESS_MANAGER_UPDATE_SOURCE_APP || "",
      completedUpdateMarker: true, previousVersion: actualPreviousVersion
    }));
    upgrades.push(await scenario("upgrade-internal-with-running-background", false, "0.1.16", "slot", {
      failingUninstaller: true,
      internalUpdateMarker: true
    }));
    upgrades.push(await scenario("upgrade-legacy-root-with-extracted-candidate", false, "legacy-unknown", "root", {
      legacyRootFixture: true,
      installDir: true
    }));
    const maintenance = [
      await maintenanceScenario("maintenance-pending", "0.1.4", "pending"),
      await maintenanceScenario("maintenance-corrupt", "legacy-unknown", "corrupt")
    ];
    const rollback = await scenario("rollback", true, "0.1.3");
    const completedMarkerRollback = await scenario(`rollback-completed-marker-${actualSourceVersion}`, true, actualSourceVersion, "slot", {
      sourceAppRoot: process.env.BUSINESS_MANAGER_UPDATE_SOURCE_APP || "",
      completedUpdateMarker: true, previousVersion: actualPreviousVersion
    });
    console.log(JSON.stringify({ upgrades, maintenance, rollback, completedMarkerRollback }));
    console.log("UPDATE_NSIS_E2E_TEST_PASS");
  } finally {
    clearRegistry();
    assert.deepEqual(dashboardTaskSnapshot(), productionDashboardTask, "NSIS test mode must neither create nor change the production dashboard task.");
    lease.close();
  }
}

module.exports={scenario,waitFor,waitForProcessExit,dashboardTaskSnapshot,clearRegistry,registry,hash,seedDatabase,lockInstallerTests};
if(require.main===module)main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
