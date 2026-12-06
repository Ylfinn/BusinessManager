const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  detectDatabaseSource,
  detectJsonDataFormat,
  versionLabel,
  writeCurrentPointer,
  readCurrentPointer,
  writePendingUpdate,
  validateUpdateLayout,
  readPendingUpdate,
  pruneVersionSlots,
  markVersionSlot,
  updateRootFromInstallPath,
  copyLegacyInstallToSlot,
  pruneUpdateBackups,
  updateBackupDirectory,
  removePendingUpdate
} = require("../src/update-compatibility");

const packageVersion = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).version;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-update-compat-"));

function mkdir(name) {
  const directory = path.join(root, name);
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

try {
  assert.equal(versionLabel("v0.1.4"), "0.1.4");
  const nestedRoot = path.join(root, "versions", "公司 安装");
  assert.equal(updateRootFromInstallPath(nestedRoot), nestedRoot);
  const nestedSlot=path.join(nestedRoot,"versions",packageVersion);
  fs.mkdirSync(nestedSlot,{recursive:true});fs.writeFileSync(path.join(nestedSlot,"BusinessManager.exe"),"test");
  assert.equal(updateRootFromInstallPath(nestedSlot),nestedSlot,"A numeric flat installation is not disposable without layout evidence.");
  fs.writeFileSync(path.join(nestedSlot,"keep-install-content.txt"),"preserve original");
  const copied=path.join(nestedSlot,"versions",packageVersion);
  copyLegacyInstallToSlot(nestedSlot,copied,"BusinessManager.exe");
  assert.equal(fs.readFileSync(path.join(copied,"keep-install-content.txt"),"utf8"),"preserve original");
  assert(fs.existsSync(path.join(nestedSlot,"keep-install-content.txt")));
  markVersionSlot(nestedRoot,nestedSlot,packageVersion);
  assert.equal(updateRootFromInstallPath(nestedSlot), nestedRoot);
  assert.equal(versionLabel("not a version"), "not-a-version");
  assert.equal(detectJsonDataFormat({}), "unknown");

  const sqlitePath = path.join(root, "business-manager.sqlite");
  const jsonPath = path.join(root, "business-manager.json");
  fs.writeFileSync(sqlitePath, "sqlite");
  fs.writeFileSync(jsonPath, "json");
  assert.equal(detectJsonDataFormat({ sqlitePath, jsonPath }), "mixed");

  const manual = detectDatabaseSource({
    appVersion: "0.1.4",
    installPath: root,
    sqlitePath,
    jsonPath,
    schemaVersion: 9,
    quickCheck: "ok",
    pendingMigration: true,
    relationalAuthoritative: false
  });
  assert.equal(manual.sourceAppVersion, "0.1.4");
  assert.equal(manual.sourceSchemaVersion, 9);
  assert.equal(manual.sourceDataFormat, "mixed");
  assert.equal(manual.classification, "manual-repair-required");
  const sourceInput={sqlitePath,jsonPath,schemaVersion:17,quickCheck:'ok',relationalAuthoritative:true};
  assert.equal(detectDatabaseSource({...sourceInput,pendingMigration:true,quickCheck:'corrupt'}).classification,'corrupt-database','manual repair consent must never override corruption');
  assert.equal(detectDatabaseSource({...sourceInput,schemaVersion:18}).classification,'unsupported-data-format','schema alone cannot infer minor units');
  assert.equal(detectDatabaseSource({...sourceInput,schemaVersion:18,amountFormatVersion:1}).classification,'unsupported-data-format');
  assert.equal(detectDatabaseSource({...sourceInput,schemaVersion:19,amountFormatVersion:2}).classification,'pass');
  assert.equal(detectDatabaseSource({...sourceInput,schemaVersion:20,amountFormatVersion:2}).classification,'unsupported-data-format','unknown future schemas must remain blocked');
  const v2Source=detectDatabaseSource({...sourceInput,schemaVersion:18,amountFormatVersion:2,ledgerGeneration:'generation-test',moneyMigrationStatus:'candidate-review',pendingMigrationKeys:['money-review']});
  assert.equal(v2Source.classification,'manual-repair-required');
  assert.equal(v2Source.sourceAmountFormatVersion,2);assert.equal(v2Source.ledgerGeneration,'generation-test');
  assert.deepEqual(v2Source.pendingMigrationKeys,['money-review']);

  const updateRoot = mkdir("install");
  const versions = path.join(updateRoot, "versions");
  fs.mkdirSync(versions, { recursive: true });
  for (const [index, version] of ["0.1.3", "0.1.4", packageVersion].entries()) {
    const slot = path.join(versions, version);
    fs.mkdirSync(slot, { recursive: true });
    fs.writeFileSync(path.join(slot, "BusinessManager.exe"), version);
    markVersionSlot(updateRoot, slot, version);
    const timestamp = Date.now() - (2 - index) * 10000;
    fs.utimesSync(slot, new Date(timestamp), new Date(timestamp));
  }
  const previousSlot = path.join(versions, "0.1.4");
  for (const name of ["unknown", ".quarantine", "9.9.9"]) {
    const directory = path.join(versions, name); fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "BusinessManager.exe"), "not a registered slot");
  }
  const candidateSlot = path.join(versions, packageVersion);
  assert.equal(validateUpdateLayout(updateRoot, { targetVersion: packageVersion, previousSlot, candidateSlot }).ok, true);
  assert.equal(validateUpdateLayout(updateRoot, { targetVersion: packageVersion, previousSlot, candidateSlot: previousSlot }).code, "CANDIDATE_VERSION_MISMATCH");
  assert.equal(validateUpdateLayout(updateRoot, { targetVersion: packageVersion, previousSlot, candidateSlot, sourceInstallPath: candidateSlot }).code, "CANDIDATE_EQUALS_SOURCE");
  writeCurrentPointer(updateRoot, { version: "0.1.4", slot: previousSlot });
  writePendingUpdate(updateRoot, {
    attemptId: "attempt-1",
    state: "booting",
    fromVersion: "0.1.4",
    targetVersion: packageVersion,
    previousSlot,
    candidateSlot,
    databaseBackupPath: path.join(root, "before.sqlite")
  });
  assert.equal(readCurrentPointer(updateRoot).version, "0.1.4");
  assert.equal(readPendingUpdate(updateRoot).state, "booting");
  const removedWhilePending = pruneVersionSlots(updateRoot, { maxSlots: 1 });
  assert(!removedWhilePending.some((entry) => entry === path.resolve(previousSlot) || entry === path.resolve(candidateSlot)));
  assert(removedWhilePending.includes(path.resolve(path.join(versions, "0.1.3"))));
  for (const name of ["unknown", ".quarantine", "9.9.9"]) assert(fs.existsSync(path.join(versions, name)));
  removePendingUpdate(updateRoot);
  pruneVersionSlots(updateRoot, { maxSlots: 1 });

  const backupDirectory = updateBackupDirectory(root);
  fs.mkdirSync(backupDirectory, { recursive: true });
  for (let index = 0; index < 10; index += 1) {
    const file = path.join(backupDirectory, `backup-${index}.sqlite`);
    fs.writeFileSync(file, "x");
    const timestamp = Date.now() - index * 1000;
    fs.utimesSync(file, new Date(timestamp), new Date(timestamp));
  }
  const protectedBackup = path.join(backupDirectory, "backup-9.sqlite");
  fs.writeFileSync(path.join(backupDirectory, "backup-9-online.sqlite"), "online");
  const removedBackups = pruneUpdateBackups(root, { retention: 8, protectedPaths: [protectedBackup] });
  assert(removedBackups.length >= 1);
  assert(fs.existsSync(protectedBackup));
  assert(fs.existsSync(path.join(backupDirectory, "backup-9-online.sqlite")), "Raw and online files from a protected attempt must be retained as one backup group.");
  console.log("UPDATE_COMPATIBILITY_TEST_PASS");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
