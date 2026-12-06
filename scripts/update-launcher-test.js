const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { runInstallerHelperTests } = require("./update-installer-helper-test");

const packageVersion = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).version;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-launcher-"));
let testSucceeded = false;
let testFailure = null;
let testCleanupFailure = null;
const dataRoot = path.join(root, "data");
fs.mkdirSync(dataRoot, { recursive: true });
fs.mkdirSync(path.join(root, "launcher", "resources", "app"), { recursive: true });
fs.writeFileSync(path.join(root, "launcher", "BusinessManagerLauncher.exe"), "test-launcher");
fs.writeFileSync(path.join(root, "launcher", "resources", "app", "launcher.js"), "test-launcher");
process.env.BUSINESS_MANAGER_UPDATE_ROOT = root;
process.env.BUSINESS_MANAGER_USER_DATA = dataRoot;
process.env.BUSINESS_MANAGER_LAUNCH_TIMEOUT_MS = "10000";
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "1";
process.env.BUSINESS_MANAGER_LAUNCH_STABILITY_MS = "9000";
const launcher = require("../launcher-src/launcher");
const { markVersionSlot } = require("../src/update-compatibility");
function writeLedger(file,marker,format='1'){
  for(const suffix of ['','-wal','-shm'])fs.rmSync(file+suffix,{force:true});
  const db=new (require('node:sqlite').DatabaseSync)(file);
  try{db.exec('CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT);CREATE TABLE proof(value TEXT)');db.prepare('INSERT INTO app_meta VALUES(?,?)').run('amount_format_version',format);db.prepare('INSERT INTO proof VALUES(?)').run(marker);}finally{db.close();}
}
function ledgerMarker(file){const db=new (require('node:sqlite').DatabaseSync)(file,{readOnly:true});try{return db.prepare('SELECT value FROM proof').get().value;}finally{db.close();}}

async function checkpointContentionRegression() {
  const { DatabaseSync } = require('node:sqlite');
  const journal = require('../src/shared/maintenance-journal');
  const source = fs.readFileSync(path.join(__dirname, '..', 'launcher-src', 'launcher.js'), 'utf8');
  const begin = 'function prepareUpdateCommit(', end = 'function commitUpdateDatabase(';
  assert.equal(source.split(begin).length, 2);
  assert.equal(source.split(end).length, 2);
  const body = source.slice(source.indexOf(begin), source.indexOf(end));
  const readerCode = `
    const fs=require('node:fs'),{DatabaseSync}=require('node:sqlite');
    const [file,ready,go,release,mode]=process.argv.slice(1),db=new DatabaseSync(file,{readOnly:true});
    const wait=()=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
    try {
      db.exec('BEGIN');
      if(db.prepare('SELECT COUNT(*) n FROM proof').get().n!==1)throw Error('Reader snapshot missing');
      fs.writeFileSync(ready,'ready',{flag:'wx'});
      const deadline=Date.now()+15000;
      while(!fs.existsSync(go)&&!fs.existsSync(release)){if(Date.now()>deadline)throw Error('Reader start timed out');wait();}
      const started=Date.now();
      while(!fs.existsSync(release)&&!(mode==='transient'&&Date.now()-started>=400)){
        if(Date.now()>deadline)throw Error('Reader release timed out');wait();
      }
      db.exec('ROLLBACK');
    } finally { db.close(); }
  `;
  for (const mode of ['transient', 'persistent']) {
    const directory = path.join(root, 'checkpoint-' + mode);
    fs.mkdirSync(directory);
    const file = path.join(directory, 'business-manager.sqlite');
    const ready = path.join(directory, 'reader.ready'), go = path.join(directory, 'reader.go');
    const release = path.join(directory, 'reader.release'), backup = path.join(directory, 'before.json');
    const slot = path.join(directory, 'candidate');
    fs.mkdirSync(slot);
    fs.writeFileSync(path.join(slot, 'BusinessManager.exe'), 'checkpoint-test-candidate');
    fs.writeFileSync(backup, '{}');
    const writer = new DatabaseSync(file);
    let reader, exited, failure, result, checkpointError, elapsedMs, stderr = '';
    try {
      writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE proof(value TEXT); INSERT INTO proof VALUES(\'before\'); PRAGMA wal_checkpoint(TRUNCATE);');
      reader = spawn(process.execPath, ['-e', readerCode, file, ready, go, release, mode], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      reader.stderr.on('data', bytes => { stderr += bytes; });
      exited = new Promise(resolve => {
        reader.once('error', error => resolve({ error }));
        reader.once('exit', (code, signal) => resolve({ code, signal }));
      });
      const deadline = Date.now() + 10000;
      while (!fs.existsSync(ready)) {
        if (reader.exitCode !== null || reader.signalCode !== null || Date.now() > deadline) throw Error('Checkpoint reader did not become ready: ' + stderr);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      writer.prepare('INSERT INTO proof VALUES(?)').run('committed-in-wal');
      assert(fs.statSync(file + '-wal').size > 0);
      const context = require('node:vm').createContext({ require, fs, path, ROOT: directory, MAINTENANCE_PROTOCOL: 3,
        dataRoot: () => directory, maintenanceJournal: () => journal, candidateExecutable: launcher.candidateExecutable });
      require('node:vm').runInContext(body + '\nthis.prepareActual=prepareUpdateCommit;', context);
      fs.writeFileSync(go, 'go', { flag: 'wx' });
      const started = Date.now();
      try { result = context.prepareActual({ attemptId: 'checkpoint-' + mode, candidateSlot: slot, previousSlot: path.join(directory, 'previous'),
        databaseBackupPath: '', legacyJsonBackupPath: backup, sourceManifest: {}, targetDataContract: {} }, { writeFenceProtocol: 3 }); }
      catch (error) { checkpointError = error; }
      elapsedMs = Date.now() - started;
      if (mode === 'transient') {
        assert.equal(checkpointError, undefined);
        assert.equal(result.stage, 'health-pending');
        assert.equal(journal.readOperations(file).length, 1);
        assert.equal(journal.hashFile(file), result.candidateHash);
        assert.equal(fs.statSync(file + '-wal').size, 0);
      } else {
        assert(checkpointError);
        assert.equal(checkpointError.message, '数据库正在读取，不能封存更新候选。');
        assert.equal(journal.readOperations(file).length, 0);
        assert(elapsedMs >= 4500 && elapsedMs < 10000, 'Persistent reads must be refused after the bounded wait');
      }
      assert.equal(writer.prepare('SELECT COUNT(*) n FROM proof').get().n, 2);
    } catch (error) { failure = error; }
    finally {
      fs.writeFileSync(release, 'release');
      try { writer.close(); } catch (error) { failure ||= error; }
      if (reader) {
        let timer;
        const outcome = await Promise.race([exited, new Promise(resolve => { timer = setTimeout(() => resolve({ timedOut: true }), 10000); })]);
        clearTimeout(timer);
        if (outcome.timedOut) { reader.kill(); await exited; }
        try { assert.deepEqual(outcome, { code: 0, signal: null }, stderr); } catch (error) { failure ||= error; }
      }
    }
    if (failure) throw failure;
  }
}

async function main() {
  await checkpointContentionRegression();
  const backup = path.join(root, "before.sqlite");
  const active = path.join(dataRoot, "business-manager.sqlite");
  writeLedger(backup, "before-update");
  writeLedger(active, "candidate-write");
  launcher.restoreDatabase(backup);
  assert.equal(ledgerMarker(active), "before-update");
  assert(!fs.existsSync(`${active}-wal`));
  assert(!fs.existsSync(`${active}-shm`));
  assert.throws(() => launcher.restoreDatabase(path.join(root, "missing.sqlite")), /备份不存在/);
  assert.equal(ledgerMarker(active), "before-update", "A missing rollback backup must never delete the active database.");
  for (const contract of [{sourceManifest:{sourceAmountFormatVersion:2}}, {targetDataContract:{amountFormatVersion:2}},
    {sourceManifest:{sourceAmountFormatVersion:3}}, {moneyMigration:{state:'health-pending'}}]) {
    const pending={attemptId:'v2-preserve',databaseBackupPath:backup,...contract};
    writeLedger(active,'v2-new-transactions','2');
    const writer=new (require('node:sqlite').DatabaseSync)(active);
    try {
      writer.exec('PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0');
      writer.prepare('UPDATE proof SET value=?').run('v2-new-transactions-in-wal');
      const beforeMain=fs.readFileSync(active),beforeWal=fs.readFileSync(active+'-wal');
      assert(beforeWal.length>0,'The V2 refusal fixture must have a real committed WAL');
      assert.throws(()=>launcher.restoreBusinessData(pending),{code:'UPDATE_DATABASE_ROLLBACK_REQUIRES_REVIEW'});
      assert.throws(()=>launcher.rollbackPending(pending),{code:'UPDATE_DATABASE_ROLLBACK_REQUIRES_REVIEW'});
      assert.equal(JSON.parse(fs.readFileSync(path.join(root,'pending-update.json'),'utf8')).state,'recovery-required');
      assert.throws(()=>launcher.recoverInvalidPending(pending,{code:'INVALID_TEST'}),{code:'UPDATE_DATABASE_ROLLBACK_REQUIRES_REVIEW'});
      assert.deepEqual(fs.readFileSync(active),beforeMain);
      assert.deepEqual(fs.readFileSync(active+'-wal'),beforeWal);
      assert.equal(writer.prepare('SELECT value FROM proof').get().value,'v2-new-transactions-in-wal');
    } finally { writer.close(); }
  }
  fs.rmSync(path.join(root,'pending-update.json'));
  writeLedger(active,'new-money-transactions','2');const sealed=fs.readFileSync(active);
  assert.throws(()=>launcher.restoreBusinessData({databaseBackupPath:backup}),{code:'UPDATE_DATABASE_ROLLBACK_REQUIRES_REVIEW'},'missing manifest fields must not authorize restoring a legacy image over physical V2');
  assert.throws(()=>launcher.restoreDatabase(backup),{code:'UPDATE_DATABASE_ROLLBACK_REQUIRES_REVIEW'});
  assert.deepEqual(fs.readFileSync(active),sealed);
  writeLedger(active,'old-format-ready-for-rollback');
  launcher.restoreDatabase(backup);
  assert.equal(launcher.candidateExecutable(path.join(root, "versions", packageVersion)), path.join(root, "versions", packageVersion, "BusinessManager.exe"));
  assert.match(launcher.pipeName("attempt/unsafe"), /business-manager-update-attempt-unsafe/);
  assert.throws(() => launcher.validateCandidateReady({ pid: 22, accessMode: "business-ready", authorizationState: "active", windowVisible: true }, { pid: 11 }), /实际进程不匹配/);
  assert.throws(() => launcher.validateCandidateReady({ pid: 11, accessMode: "authorization-gate", authorizationState: "active", windowVisible: true }, { pid: 11 }), /门禁状态无效/);
  assert.equal(launcher.validateCandidateReady({ pid: 11, accessMode: "authorization-gate", authorizationState: "device-action-required", windowVisible: true }, { pid: 11 }), true);
  const lockAttempt = "maintenance-lock-race";
  const firstLock = launcher.acquireMaintenanceLock(lockAttempt);
  assert.equal(firstLock.acquired, true, "The first maintenance launch must reserve the lock.");
  const secondLock = launcher.acquireMaintenanceLock(lockAttempt);
  assert.equal(secondLock.acquired, false, "A concurrent maintenance launch must reuse the existing lock.");
  assert.equal(secondLock.pid, process.pid);
  assert.equal(launcher.releaseMaintenanceLock(firstLock.lockPath, process.pid), true);
  fs.writeFileSync(launcher.maintenanceLockPath(lockAttempt), JSON.stringify({ pid: 999999, role: "maintenance-process" }));
  const recoveredLock = launcher.acquireMaintenanceLock(lockAttempt);
  assert.equal(recoveredLock.acquired, true, "A lock owned by a dead process must be recoverable.");
  launcher.transferMaintenanceLock(recoveredLock.lockPath, lockAttempt, process.pid, process.pid);
  assert.equal(JSON.parse(fs.readFileSync(recoveredLock.lockPath, "utf8")).role, "maintenance-process");
  assert.equal(launcher.releaseMaintenanceLock(recoveredLock.lockPath, process.pid), true);
  const versions = path.join(root, "versions");
  for (const name of ["0.1.6", packageVersion]) {
    const slot = path.join(versions, name);
    fs.mkdirSync(slot, { recursive: true });
    fs.copyFileSync(process.execPath, path.join(slot, "BusinessManager.exe"));
    markVersionSlot(root,slot,name);
    const timestamp = Date.now() - ({ "0.1.6": 2000, [packageVersion]: 1000 }[name]);
    fs.utimesSync(slot, new Date(timestamp), new Date(timestamp));
  }
  fs.mkdirSync(path.join(versions, "0.1.6", "resources", "app"), { recursive: true });
  fs.writeFileSync(path.join(versions, "0.1.6", "resources", "app", "package.json"), "{}", "utf8");
  assert.equal(launcher.validatePendingLayout({
    targetVersion: packageVersion,
    previousSlot: path.join(versions, "0.1.6"),
    candidateSlot: path.join(versions, packageVersion)
  }).ok, true);
  assert.equal(launcher.validatePendingLayout({
    targetVersion: packageVersion,
    previousSlot: path.join(versions, "0.1.6"),
    candidateSlot: path.join(versions, "0.1.6")
  }).ok, false);
  fs.writeFileSync(path.join(root, "last-known-good.json"), JSON.stringify({ version: "0.1.6", slot: path.join(versions, "0.1.6") }));
  fs.rmSync(path.join(root, "current.json"), { force: true });
  const discovered = launcher.discoverStableSource(root);
  assert.equal(discovered.status, "ok", "Source discovery must accept a valid version slot even when current.json is missing.");
  assert.equal(discovered.sourceInstallPath, path.join(versions, "0.1.6"));
  fs.mkdirSync(path.join(versions, packageVersion, "resources", "app"), { recursive: true });
  fs.writeFileSync(path.join(versions, packageVersion, "resources", "app", "package.json"), "{}", "utf8");
  fs.rmSync(path.join(root, "last-known-good.json"), { force: true });
  fs.rmSync(path.join(root, "active-install-path.txt"), { force: true });
  fs.rmSync(path.join(root, "active-version.txt"), { force: true });
  const ambiguous = launcher.discoverStableSource(root);
  assert.equal(ambiguous.status, "ambiguous", "Multiple runnable slots without a stable pointer must stop rather than select by mtime.");
  const legacyDiscoveryRoot = path.join(root, "legacy-root-discovery");
  fs.mkdirSync(path.join(legacyDiscoveryRoot, "versions", packageVersion), { recursive: true });
  fs.mkdirSync(path.join(legacyDiscoveryRoot, "resources", "app"), { recursive: true });
  fs.mkdirSync(path.join(legacyDiscoveryRoot, "versions", packageVersion, "resources", "app"), { recursive: true });
  fs.copyFileSync(process.execPath, path.join(legacyDiscoveryRoot, "BusinessManager.exe"));
  fs.copyFileSync(process.execPath, path.join(legacyDiscoveryRoot, "versions", packageVersion, "BusinessManager.exe"));
  fs.writeFileSync(path.join(legacyDiscoveryRoot, "resources", "app", "package.json"), "{}", "utf8");
  fs.writeFileSync(path.join(legacyDiscoveryRoot, "versions", packageVersion, "resources", "app", "package.json"), "{}", "utf8");
  const legacyRoot = launcher.discoverStableSource(legacyDiscoveryRoot, { excludeVersion: packageVersion });
  assert.equal(legacyRoot.status, "ok", "Source discovery must ignore the freshly extracted target slot when the legacy root is still the current install.");
  assert.equal(legacyRoot.sourceInstallPath, legacyDiscoveryRoot);
  assert.equal(legacyRoot.sourceVersion, "legacy-unknown");
  const originalWorkingDirectory = process.cwd();
  try {
    process.chdir(legacyDiscoveryRoot);
    const insideLegacyRoot = launcher.discoverStableSource(legacyDiscoveryRoot, { excludeVersion: packageVersion });
    assert.equal(insideLegacyRoot.sourceOrigin, "root", "Missing pointers must not resolve to the installer's working directory.");
    assert.equal(insideLegacyRoot.sourceVersion, "legacy-unknown", "An install folder name is not a verified application version.");
  } finally { process.chdir(originalWorkingDirectory); }
  const completedRoot = path.join(root, "completed-update-discovery");
  const completedSlots = {};
  for (const version of ["0.1.20", "0.1.21", "0.1.22"]) {
    const slot = completedSlots[version] = path.join(completedRoot, "versions", version);
    fs.mkdirSync(path.join(slot, "resources", "app"), { recursive: true });
    fs.writeFileSync(path.join(slot, "BusinessManager.exe"), "discovery-fixture");
    fs.writeFileSync(path.join(slot, "resources", "app", "package.json"), "{}");
  }
  const completedMarker = { state: "committed", fromVersion: "0.1.20", previousSlot: completedSlots["0.1.20"], targetVersion: "0.1.21", candidateSlot: completedSlots["0.1.21"] };
  fs.writeFileSync(path.join(completedRoot, "pending-update.json"), JSON.stringify(completedMarker));
  fs.writeFileSync(path.join(completedRoot, "current.json"), JSON.stringify({ version: "0.1.21", slot: completedSlots["0.1.21"] }));
  assert.equal(launcher.discoverStableSource(completedRoot, { excludeVersion: "0.1.22" }).sourceVersion, "0.1.21", "A committed marker must not select the older rollback slot.");
  fs.rmSync(path.join(completedRoot, "current.json"));
  assert.equal(launcher.discoverStableSource(completedRoot, { excludeVersion: "0.1.22" }).sourceVersion, "0.1.21", "The committed candidate may recover a missing current pointer.");
  fs.writeFileSync(path.join(completedRoot, "current.json"), JSON.stringify({ version: "0.1.22", slot: completedSlots["0.1.22"] }));
  assert.equal(launcher.discoverStableSource(completedRoot).sourceVersion, "0.1.22", "An older completed marker must never supersede a newer current pointer.");
  fs.writeFileSync(path.join(completedRoot, "pending-update.json"), JSON.stringify({ ...completedMarker, state: "staged", previousSlot: completedSlots["0.1.21"], fromVersion: "0.1.21", candidateSlot: completedSlots["0.1.22"], targetVersion: "0.1.22" }));
  assert.equal(launcher.discoverStableSource(completedRoot).sourceVersion, "0.1.21", "An unfinished update must still preserve its previous stable slot.");
  fs.writeFileSync(path.join(root, "last-known-good.json"), JSON.stringify({ version: "0.1.6", slot: path.join(versions, "0.1.6") }));
  assert.equal(launcher.recoverStablePointer(null).version, "0.1.6");
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "current.json"), "utf8")).slot, path.join(versions, "0.1.6"), "A missing current pointer must recover from last-known-good.");
  const normalSlot = path.join(versions, "0.1.6");
  const readyPreload = path.join(root, "ready-candidate.js");
  fs.writeFileSync(readyPreload, [
    "const net = require('net');",
    "const socket = net.createConnection(process.env.BUSINESS_MANAGER_UPDATE_PIPE);",
    "socket.once('connect', () => socket.end(JSON.stringify({ type: 'ready', attemptId: process.env.BUSINESS_MANAGER_UPDATE_ATTEMPT, version: process.env.BUSINESS_MANAGER_UPDATE_EXPECTED_VERSION, pid: process.pid, accessMode: 'authorization-gate', authorizationState: 'device-action-required', windowVisible: true, checks: ['startup', 'cloud_gate'] })));",
    "setTimeout(() => process.exit(0), 10000);"
  ].join("\n"), "utf8");
  const previousNodeOptions = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--require=${readyPreload}`;
  try {
    fs.writeFileSync(path.join(root, "current.json"), JSON.stringify({ version: "0.1.6", slot: normalSlot }));
    fs.rmSync(path.join(root, "pending-update.json"), { force: true });
    const normalStart = await launcher.launch();
    assert.equal(normalStart.ok, true, "A desktop shortcut launch must wait for and receive the startup ready handshake.");
    assert.equal(normalStart.ready?.type, "ready");
    assert.equal(normalStart.ready?.accessMode, "authorization-gate", "An authorization gate is a valid visible application start.");
    assert.equal(normalStart.stability?.observedMs, 0, "A committed shortcut launch must not run another update observation window.");
    await launcher.stopCandidate({pid:normalStart.ready.pid,exitCode:null});
  } finally {
    if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previousNodeOptions;
  }
  writeLedger(active, "candidate-write-again");
  fs.writeFileSync(path.join(root, "current.json"), JSON.stringify({ version: "0.1.6", slot: path.join(versions, "0.1.6") }));
  fs.writeFileSync(path.join(root, "pending-update.json"), JSON.stringify({
    attemptId: "candidate-exits",
    state: "staged",
    fromVersion: "0.1.6",
    targetVersion: packageVersion,
    previousSlot: path.join(versions, "0.1.6"),
    candidateSlot: path.join(versions, packageVersion),
    databaseBackupPath: backup
  }));
  await assert.rejects(launcher.launch(), error => Boolean(error.restoreError), 'An unsealed changed database cannot be rolled back merely because the candidate exited.');
  assert.equal(ledgerMarker(active), 'candidate-write-again');
  const refused=JSON.parse(fs.readFileSync(path.join(root,'pending-update.json'),'utf8'));
  assert.equal(refused.state,'recovery-required');
  // Start a separate unchanged-image case after preserving the negative case.
  fs.copyFileSync(backup,active);
  fs.writeFileSync(path.join(root,'pending-update.json'),JSON.stringify({...refused,state:'staged'}));
  const rolledBack = await launcher.launch();
  assert.equal(rolledBack.rolledBack, true, "A candidate that exits before ready must roll back.");
  assert.equal(ledgerMarker(active), "before-update");
  assert(!fs.existsSync(path.join(versions, packageVersion)), "A failed candidate slot should be removed after its process stops.");
  assert.equal(fs.readFileSync(path.join(root, "active-install-path.txt"), "utf8"), path.join(versions, "0.1.6"));
  assert.equal(fs.readFileSync(path.join(root, "active-version.txt"), "utf8"), "0.1.6");
  const rollbackRecord = path.join(root, "rollback-history", "candidate-exits.json");
  assert(fs.existsSync(rollbackRecord), "A completed rollback must retain an independent backup-reference record.");
  assert.equal(JSON.parse(fs.readFileSync(rollbackRecord, "utf8")).databaseBackupPath, backup);
  await new Promise((resolve) => setTimeout(resolve, 1000));

  const delayedExitSlot = path.join(versions, packageVersion);
  fs.mkdirSync(delayedExitSlot, { recursive: true });
  fs.copyFileSync(process.execPath, path.join(delayedExitSlot, "BusinessManager.exe"));
  markVersionSlot(root,delayedExitSlot,packageVersion);
  const delayedExitPreload = path.join(root, "ready-then-exit-candidate.js");
  fs.writeFileSync(delayedExitPreload, [
    "const net = require('net');",
    "const socket = net.createConnection(process.env.BUSINESS_MANAGER_UPDATE_PIPE);",
    "socket.once('connect', () => socket.end(JSON.stringify({ type: 'ready', writeFenceProtocol: 3, attemptId: process.env.BUSINESS_MANAGER_UPDATE_ATTEMPT, version: process.env.BUSINESS_MANAGER_UPDATE_EXPECTED_VERSION, pid: process.pid, accessMode: 'authorization-gate', authorizationState: 'device-action-required', windowVisible: true, checks: ['startup', 'cloud_gate'] })));",
    "setTimeout(() => process.exit(0), 8000);"
  ].join("\n"), "utf8");
  writeLedger(active, "candidate-ready-then-exit-write");
  fs.writeFileSync(path.join(root, "pending-update.json"), JSON.stringify({
    attemptId: "candidate-ready-then-exits",
    state: "staged",
    fromVersion: "0.1.6",
    targetVersion: packageVersion,
    previousSlot: path.join(versions, "0.1.6"),
    candidateSlot: delayedExitSlot,
    databaseBackupPath: backup
  }));
  process.env.NODE_OPTIONS = `--require=${delayedExitPreload}`;
  const delayedExitStartedAt = Date.now();
  const delayedExitRollback = await launcher.launch();
  if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = previousNodeOptions;
  assert.equal(delayedExitRollback.rolledBack, true, "A candidate that reports ready and exits eight seconds later must roll back.");
  assert(Date.now() - delayedExitStartedAt >= 7500, "The delayed-exit fixture must exercise the post-ready observation window.");
  assert.equal(ledgerMarker(active), "before-update", "A post-ready candidate exit must restore the pre-update database.");
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "current.json"), "utf8")).version, "0.1.6", "A post-ready exit must not commit the candidate pointer.");
  assert(!fs.existsSync(delayedExitSlot), "A candidate that exits during stability observation must be removed or disabled.");

  const lockedSlot = path.join(versions, packageVersion);
  fs.mkdirSync(lockedSlot, { recursive: true });
  fs.writeFileSync(path.join(lockedSlot, "BusinessManager.exe"), "locked-candidate");
  markVersionSlot(root,lockedSlot,packageVersion);
  const originalRemove = fs.rmSync;
  const originalRename = fs.renameSync;
  fs.rmSync = (target, options) => {
    if (path.resolve(target) === path.resolve(lockedSlot)) {
      const error = new Error("simulated scanner lock");
      error.code = "EBUSY";
      throw error;
    }
    return originalRemove(target, options);
  };
  fs.renameSync = (source, destination) => {
    if (path.resolve(source) === path.resolve(lockedSlot)) {
      const error = new Error("simulated scanner directory lock");
      error.code = "EBUSY";
      throw error;
    }
    return originalRename(source, destination);
  };
  try {
    assert.equal(launcher.removeFailedCandidate({ attemptId: "locked-candidate", candidateSlot: lockedSlot, previousSlot: path.join(versions, "0.1.6") }), false);
  } finally {
    fs.rmSync = originalRemove;
    fs.renameSync = originalRename;
  }
  assert(fs.existsSync(launcher.candidateExecutable(lockedSlot)), "A locked candidate is retained instead of forcing deletion.");
  assert(fs.existsSync(launcher.failedCandidateMarker(lockedSlot)), "A deferred candidate cleanup must leave a tombstone.");
  launcher.cleanupFailedCandidates();
  assert(!fs.existsSync(lockedSlot), "A tombstoned failed candidate should be removed once its lock is released.");

  const hangingSlot = path.join(versions, packageVersion);
  fs.mkdirSync(hangingSlot, { recursive: true });
  fs.copyFileSync(process.execPath, path.join(hangingSlot, "BusinessManager.exe"));
  markVersionSlot(root,hangingSlot,packageVersion);
  const hangingPreload = path.join(root, "hang-candidate.js");
  // The slot contains a copied Node runtime in this unit fixture, so the
  // runtime path does not include the package version. Gate the hang on an
  // inherited test-only environment variable instead of guessing from a
  // filesystem path; this makes the ready-timeout assertion deterministic.
  fs.writeFileSync(hangingPreload, `if (process.env.BUSINESS_MANAGER_TEST_HANG_CANDIDATE === '1' && process.env.BUSINESS_MANAGER_UPDATE_EXPECTED_VERSION === '${packageVersion}') setInterval(() => {}, 1000);\n`, "utf8");
  fs.copyFileSync(backup, active);
  fs.writeFileSync(path.join(root, "pending-update.json"), JSON.stringify({
    attemptId: "candidate-timeout",
    state: "staged",
    fromVersion: "0.1.6",
    targetVersion: packageVersion,
    previousSlot: path.join(versions, "0.1.6"),
    candidateSlot: hangingSlot,
    databaseBackupPath: backup
  }));
  process.env.NODE_OPTIONS = `--require=${hangingPreload}`;
  process.env.BUSINESS_MANAGER_TEST_HANG_CANDIDATE = "1";
  const timeoutStartedAt = Date.now();
  const timedOut = await launcher.launch();
  delete process.env.NODE_OPTIONS;
  delete process.env.BUSINESS_MANAGER_TEST_HANG_CANDIDATE;
  assert.equal(timedOut.rolledBack, true, "A candidate that never reports ready must time out and roll back.");
  assert(Date.now() - timeoutStartedAt >= 9000, "The timeout rollback should wait for the ready deadline.");
  assert.equal(ledgerMarker(active), "before-update");
  assert(!fs.existsSync(hangingSlot), "The timed-out candidate process must stop before its slot is removed.");
  await new Promise((resolve) => setTimeout(resolve, 1000));

  for (const name of ["0.1.4", packageVersion]) {
    const slot = path.join(versions, name);
    fs.mkdirSync(slot, { recursive: true });
    fs.writeFileSync(path.join(slot, "BusinessManager.exe"), name);
    markVersionSlot(root,slot,name);
    const timestamp = Date.now() - ({ "0.1.4": 3000, [packageVersion]: 1000 }[name]);
    fs.utimesSync(slot, new Date(timestamp), new Date(timestamp));
  }
  const previousTimestamp = Date.now() - 2000;
  markVersionSlot(root,path.join(versions,"0.1.6"),"0.1.6");
  fs.utimesSync(path.join(versions, "0.1.6"), new Date(previousTimestamp), new Date(previousTimestamp));
  launcher.cleanupCommittedLayout({ slot: process.platform === "win32" ? path.join(versions, packageVersion).toUpperCase() : path.join(versions, packageVersion) });
  assert(!fs.existsSync(path.join(versions, "0.1.4")), "Only the current and previous stable slots should remain.");
  assert(fs.existsSync(path.join(versions, "0.1.6")) && fs.existsSync(path.join(versions, packageVersion)));

  // test:all runs this independent PowerShell helper suite in its own bounded
  // step. A direct launcher-test invocation still exercises the complete set.
  if (!process.argv.includes("--installer-helper-separate")) await runInstallerHelperTests();
  if (!process.argv.includes("--unit-only")) {
    const prepare = spawnSync(process.execPath, [path.join(__dirname, "prepare-launcher.js")], { cwd: path.join(__dirname, ".."), encoding: "utf8" });
    assert.equal(prepare.status, 0, prepare.stderr || prepare.stdout);
    const packagedRoot = path.join(root, "packaged-runtime");
    const packagedSlot = path.join(packagedRoot, "versions", packageVersion);
    fs.mkdirSync(packagedSlot, { recursive: true });
    fs.copyFileSync(process.execPath, path.join(packagedSlot, "BusinessManager.exe"));
    const packagedLauncher = path.join(__dirname, "..", "build", "generated", "launcher", "BusinessManagerLauncher.exe");
    const packaged = spawnSync(packagedLauncher, ["--prepare-fresh", packageVersion, packagedSlot], {
      env: { ...process.env, BUSINESS_MANAGER_UPDATE_ROOT: packagedRoot },
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000
    });
    assert.equal(packaged.status, 0, packaged.stderr || packaged.stdout);
    assert.equal(JSON.parse(fs.readFileSync(path.join(packagedRoot, "current.json"), "utf8")).version, packageVersion, "The packaged launcher runtime must run independently.");
    assert.equal(fs.readFileSync(path.join(packagedRoot, "active-install-path.txt"), "utf8"), packagedSlot);
    assert(fs.existsSync(path.join(packagedRoot, "last-known-good.json")), "The launcher must retain a recovery pointer for damaged current.json.");
  }
  assert(fs.existsSync(path.join(dataRoot, "logs", "launcher.log")), "Launcher diagnostics must honor the isolated data root.");
  testSucceeded = true;
}

function describeTestFailure(error) {
  return { code: error?.code, message: error?.message ?? String(error), stack: error?.stack };
}

main().catch((error) => {
  testFailure = describeTestFailure(error);
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  if (testSucceeded) {
    try {
      assert(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
          fs.rmSync(root, { recursive: true, force: true });
          break;
        } catch (error) {
          if (attempt === 9) throw error;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
    } catch (error) {
      testCleanupFailure = describeTestFailure(error);
      console.error(error);
      process.exitCode = 1;
    }
  }
  if (testSucceeded && !testCleanupFailure) {
    console.log("UPDATE_LAUNCHER_TEST_PASS");
    return;
  }
  try {
    fs.writeFileSync(path.join(root, 'failed-test.json'), JSON.stringify({passed:false,error:testFailure,cleanupError:testCleanupFailure},null,2)+'\n');
  } catch (error) {
    console.error('UPDATE_LAUNCHER_FAILURE_EVIDENCE_ERROR',error);
  }
  console.error('UPDATE_LAUNCHER_FAILED_FIXTURE',root);
});
