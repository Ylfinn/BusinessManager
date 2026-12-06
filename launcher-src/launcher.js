const fs = require("fs");
const net = require("net");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const MAINTENANCE_PROTOCOL = 3;
const maintenanceJournal=()=>require(fs.existsSync(path.join(__dirname,'maintenance-journal.js'))?'./maintenance-journal':'../src/shared/maintenance-journal');
const contractModule=()=>require(fs.existsSync(path.join(__dirname,'update-data-contract.js'))?'./update-data-contract':'../src/shared/update-data-contract');
const installedProtocol=root=>require(fs.existsSync(path.join(__dirname,'installed-launcher.js'))?'./installed-launcher':'../src/shared/installed-launcher').installedLauncherProtocol(root);
const installedSchemaVersion=root=>require(fs.existsSync(path.join(__dirname,'installed-launcher.js'))?'./installed-launcher':'../src/shared/installed-launcher').installedLauncherSchemaVersion(root);
const ORDER_PRICING_SCHEMA = 19;

const ROOT = path.resolve(process.env.BUSINESS_MANAGER_UPDATE_ROOT || path.join(path.dirname(process.execPath), ".."));
const LAUNCH_TIMEOUT_MS = Math.max(10_000, Number(process.env.BUSINESS_MANAGER_LAUNCH_TIMEOUT_MS || 45_000));
const CONFIGURED_LAUNCH_STABILITY_MS = Number(process.env.BUSINESS_MANAGER_LAUNCH_STABILITY_MS || 15_000);
const LAUNCH_STABILITY_MS = process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES === "1"
  ? Math.max(250, Number.isFinite(CONFIGURED_LAUNCH_STABILITY_MS) ? CONFIGURED_LAUNCH_STABILITY_MS : 15_000)
  : Math.max(15_000, Number.isFinite(CONFIGURED_LAUNCH_STABILITY_MS) ? CONFIGURED_LAUNCH_STABILITY_MS : 15_000);
const VERSIONS_ROOT = path.join(ROOT, "versions");
const LAUNCHER_LOG_DIR = path.join(process.env.BUSINESS_MANAGER_USER_DATA || path.join(process.env.APPDATA || path.join(ROOT, "data"), "business-manager-offline"), "logs");
const LAUNCHER_LOG_PATH = path.join(LAUNCHER_LOG_DIR, "launcher.log");

function launcherLog(event, details = {}) {
  const record = {
    timestamp: new Date().toISOString(),
    event: String(event || "launcher-event"),
    pid: process.pid,
    root: ROOT,
    ...details
  };
  try {
    fs.mkdirSync(LAUNCHER_LOG_DIR, { recursive: true });
    if (fs.existsSync(LAUNCHER_LOG_PATH) && fs.statSync(LAUNCHER_LOG_PATH).size > 5 * 1024 * 1024) {
      fs.renameSync(LAUNCHER_LOG_PATH, `${LAUNCHER_LOG_PATH}.1`);
    }
    fs.appendFileSync(LAUNCHER_LOG_PATH, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (_error) {}
}

function showLauncherError(error, context = {}) {
  const message = String(error?.message || error || "启动失败。").trim() || "启动失败。";
  launcherLog("startup-failed", { code: String(error?.code || "LAUNCHER_ERROR"), message, ...context });
  try {
    const electron = require("electron");
    if (electron?.dialog?.showErrorBox) {
      electron.dialog.showErrorBox("BusinessManager 启动失败", `${message}\n\n诊断日志：${LAUNCHER_LOG_PATH}`);
    }
  } catch (_error) {}
}

function readJson(filePath, fallback = null) {
  try { return JSON.parse(fs.readFileSync(filePath, "utf8")); } catch (_error) { return fallback; }
}

function readText(filePath) {
  try { return fs.readFileSync(filePath, "utf8").trim(); } catch (_error) { return ""; }
}

function writeJson(filePath, value) {
  maintenanceJournal().writeMetadataFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function writeText(filePath, value) {
  maintenanceJournal().writeMetadataFileAtomic(filePath, String(value || ""));
}

function markerPath() {
  return path.join(ROOT, "pending-update.json");
}

function pointerPath() {
  return path.join(ROOT, "current.json");
}

function rollbackHistoryDirectory() {
  return path.join(ROOT, "rollback-history");
}

function writeActiveInstall(version, slot) {
  const resolvedSlot = path.resolve(String(slot || ""));
  if (!fs.existsSync(candidateExecutable(resolvedSlot))) throw new Error("活动版本槽不存在，不能写入安装来源指针。");
  writeText(path.join(ROOT, "active-install-path.txt"), resolvedSlot);
  writeText(path.join(ROOT, "active-version.txt"), String(version || "legacy-unknown"));
}

function readPending() {
  const pending = readJson(markerPath(), null);
  return pending && typeof pending === "object" ? pending : null;
}

function readCurrent() {
  const current = readJson(pointerPath(), null);
  return current && typeof current === "object" ? current : null;
}

function lastKnownGoodPath() {
  return path.join(ROOT, "last-known-good.json");
}

function readLastKnownGood() {
  const value = readJson(lastKnownGoodPath(), null);
  return value && typeof value === "object" ? value : null;
}

function normalizeRoot(value) {
  return path.resolve(String(value || ROOT));
}

function candidateExecutableAt(slot) {
  return path.join(path.resolve(String(slot || "")), "BusinessManager.exe");
}

function isValidInstallCandidate(root, installPath) {
  if (!String(installPath || "").trim()) return false;
  const resolvedRoot = normalizeRoot(root);
  const resolved = path.resolve(String(installPath || ""));
  if (!resolved || !isWithin(resolvedRoot, resolved)) return false;
  if (fs.existsSync(path.join(resolved, ".failed-update.json"))) return false;
  if (!fs.existsSync(candidateExecutableAt(resolved))) return false;
  return [
    path.join(resolved, "resources", "app.asar"),
    path.join(resolved, "resources", "app", "package.json")
  ].some((resource) => fs.existsSync(resource));
}

function readPointerAt(root, name) {
  return readJson(path.join(normalizeRoot(root), name), null);
}

function readTextAt(root, name) {
  return readText(path.join(normalizeRoot(root), name));
}

function discoverStableSource(root = ROOT, options = {}) {
  const resolvedRoot = normalizeRoot(root);
  const versionsRoot = path.join(resolvedRoot, "versions");
  const excludedVersions = new Set([
    String(options?.excludeVersion || "").trim(),
    ...(Array.isArray(options?.excludeVersions) ? options.excludeVersions : [])
  ].map((value) => String(value || "").trim()).filter(Boolean));
  const candidates = [];
  const add = (label, installPath, version = "") => {
    if (!String(installPath || "").trim()) return;
    const resolved = path.resolve(String(installPath || ""));
    if (!resolved || candidates.some((entry) => entry.path === resolved)) return;
    if (!isValidInstallCandidate(resolvedRoot, resolved)) return;
    const candidateVersion = String(version || (label === "root" ? "legacy-unknown" : slotVersion(resolved)) || "legacy-unknown").replace(/^v(?=\d)/i,'');
    const sourceVersionValid=/^(?:\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?|legacy-unknown(?:-[0-9A-Za-z._-]+)?)$/.test(candidateVersion);
    if(!sourceVersionValid)throw Object.assign(new Error('安装来源版本标识无效，已停止安装且未删除任何文件。'),{code:'UPDATE_SOURCE_VERSION_INVALID'});
    maintenanceJournal().safePath(resolved);
    if(isWithin(versionsRoot,resolved)&&(path.resolve(path.dirname(resolved))!==path.resolve(versionsRoot)||!versionMatchesSlot(candidateVersion,resolved)))throw Object.assign(new Error('安装来源版本与直属版本槽不一致，已停止安装。'),{code:'UPDATE_SOURCE_VERSION_MISMATCH'});
    if (excludedVersions.has(candidateVersion) || excludedVersions.has(slotVersion(resolved))) return;
    candidates.push({ label, path: resolved, version: candidateVersion });
  };
  const pending = readPointerAt(resolvedRoot, "pending-update.json");
  const current = readPointerAt(resolvedRoot, "current.json");
  const lastKnownGood = readPointerAt(resolvedRoot, "last-known-good.json");
  const pendingState = String(pending?.state || "").trim();
  const activeUpdate = new Set(["staged", "maintenance-required", "maintenance", "ready-to-boot", "booting", "healthy", "rollback-required", "rollback-in-progress"]);
  if (activeUpdate.has(pendingState)) add("pending-previous", pending?.previousSlot, pending?.fromVersion);
  add("current", current?.slot, current?.version);
  add("last-known-good", lastKnownGood?.slot, lastKnownGood?.version);
  add("active-install", readTextAt(resolvedRoot, "active-install-path.txt"), readTextAt(resolvedRoot, "active-version.txt"));
  // A completed marker may remain until the next foreground launch. Its old
  // previousSlot must not replace the version already committed in current.json.
  if (pendingState === "committed") add("pending-committed", pending?.candidateSlot, pending?.targetVersion);
  if (pendingState === "rolled-back") add("pending-rollback", pending?.previousSlot, pending?.fromVersion);
  if (fs.existsSync(versionsRoot)) {
    for (const entry of fs.readdirSync(versionsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      add("versions", path.join(versionsRoot, entry.name), entry.name);
    }
  }
  add("root", resolvedRoot, readTextAt(resolvedRoot, "active-version.txt"));
  if (!candidates.length) return { status: "none", candidateCount: 0, message: "没有找到可验证的旧版本安装。" };
  const preferred = candidates.find((entry) => ["pending-previous", "current", "last-known-good", "active-install", "pending-committed", "pending-rollback"].includes(entry.label));
  if (preferred) return { status: "ok", candidateCount: candidates.length, sourceInstallPath: preferred.path, sourceVersion: preferred.version, sourceOrigin: preferred.label };
  if (candidates.length === 1) return { status: "ok", candidateCount: 1, sourceInstallPath: candidates[0].path, sourceVersion: candidates[0].version, sourceOrigin: candidates[0].label };
  return { status: "ambiguous", candidateCount: candidates.length, message: "找到多个可启动版本，但没有稳定版本指针，不能安全猜测来源版本。" };
}

function writeSourceManifest(filePath, payload) {
  const target = path.resolve(String(filePath || ""));
  if (!target) throw new Error("来源清单路径为空。");
  const lines = [
    "[source]",
    `status=${payload.status || "none"}`,
    `candidateCount=${Number(payload.candidateCount || 0)}`,
    `sourceInstallPath=${payload.sourceInstallPath || ""}`,
    `sourceVersion=${payload.sourceVersion || "legacy-unknown"}`,
    `sourceOrigin=${payload.sourceOrigin || ""}`,
    `requiresBridge=${payload.requiresBridge?'1':'0'}`,
    `requiresPricingTransition=${payload.requiresPricingTransition?'1':'0'}`,
    `launcherProtocol=${Number(payload.launcherProtocol||0)}`,
    `message=${String(payload.message || "").replace(/[\r\n]/g, " ")}`
  ].join("\n") + "\n";
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, lines, { encoding: "utf8", mode: 0o600 });
}

function candidateExecutable(slot) {
  return path.join(path.resolve(String(slot || "")), "BusinessManager.exe");
}

function isWithin(parent, target) {
  const parentPath = process.platform==='win32'?path.resolve(parent).toLowerCase():path.resolve(parent);
  const targetPath = process.platform==='win32'?path.resolve(target).toLowerCase():path.resolve(target);
  return targetPath === parentPath || targetPath.startsWith(`${parentPath}${path.sep}`);
}

function slotVersion(slot) {
  return path.basename(path.resolve(String(slot || "")));
}

function isManagedVersionSlot(slot, expectedVersion = '') {
  return maintenanceJournal().managedVersionSlot(ROOT, slot, expectedVersion);
}

function protectedVersionSlots(extra = []) {
  const pending = readPending();
  return [path.dirname(process.execPath), readCurrent()?.slot, readLastKnownGood()?.slot,
    readText(path.join(ROOT, 'active-install-path.txt')), pending?.previousSlot,
    pending?.sourceInstallPath, pending?.sourceManifest?.sourceInstallPath,
    ...(!['rolled-back','rollback-in-progress'].includes(pending?.state) ? [pending?.candidateSlot] : []), ...extra]
    .filter(value => typeof value === 'string' && value.trim()).map(value => maintenanceJournal().databaseKey(path.resolve(value)));
}

function removeManagedVersionSlot(slot, protectedSlots = []) {
  return maintenanceJournal().removeManagedVersionSlot(ROOT, slot, protectedVersionSlots(protectedSlots));
}

function versionMatchesSlot(expectedVersion, slot) {
  const expected = String(expectedVersion || "").trim();
  const actual = slotVersion(slot);
  return !expected || actual === expected || actual === "legacy-previous" || actual.startsWith("legacy-unknown");
}

function validateSlot(slot, expectedVersion = "") {
  const resolved = path.resolve(String(slot || ""));
  const expected = String(expectedVersion || "").trim();
  if (!resolved || !isWithin(VERSIONS_ROOT, resolved) || resolved === path.resolve(VERSIONS_ROOT)) {
    return { ok: false, code: "SLOT_OUTSIDE_VERSIONS", slot: resolved };
  }
  if (!versionMatchesSlot(expected, resolved)) {
    return { ok: false, code: "SLOT_VERSION_MISMATCH", slot: resolved, expectedVersion: expected, actualVersion: slotVersion(resolved) };
  }
  if (!fs.existsSync(candidateExecutable(resolved))) return { ok: false, code: "SLOT_EXECUTABLE_MISSING", slot: resolved };
  if (fs.existsSync(failedCandidateMarker(resolved))) return { ok: false, code: "SLOT_DISABLED", slot: resolved };
  return { ok: true, slot: resolved, version: slotVersion(resolved) };
}

function validatePendingLayout(pending) {
  if (!pending || typeof pending !== "object") return { ok: true };
  const candidate = path.resolve(String(pending.candidateSlot || ""));
  const previous = path.resolve(String(pending.previousSlot || ""));
  const source = path.resolve(String(pending.sourceInstallPath || pending.sourceManifest?.sourceInstallPath || ""));
  const targetVersion = String(pending.targetVersion || "").trim();
  if (!candidate || candidate === previous) return { ok: false, code: "CANDIDATE_EQUALS_PREVIOUS" };
  if (source && candidate === source) return { ok: false, code: "CANDIDATE_EQUALS_SOURCE" };
  const candidateCheck = validateSlot(candidate, targetVersion);
  if (!candidateCheck.ok) return candidateCheck;
  const previousCheck = validateSlot(previous, "");
  if (!previousCheck.ok) return { ok: false, code: "PREVIOUS_SLOT_INVALID", detail: previousCheck };
  return { ok: true, candidate, previous, targetVersion };
}

function maintenanceLockPath(attemptId) {
  const safe = String(attemptId || "maintenance").replace(/[^a-z0-9._-]+/gi, "-").slice(0, 80) || "maintenance";
  return path.join(ROOT, `.maintenance-${safe}.lock.json`);
}

function processIsAlive(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return false;
  try { process.kill(Number(pid), 0); return true; } catch (_error) { return false; }
}

function candidateProcessIdentity(pid) {
  if (!Number.isSafeInteger(Number(pid)) || Number(pid) <= 0) return null;
  try {
    if (process.platform === 'win32') {
      const command = `[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $p=Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}'; if($p -and $p.ExecutablePath -and $p.CreationDate){@{pid=[int]$p.ProcessId;executable=$p.ExecutablePath;created=$p.CreationDate.ToUniversalTime().Ticks.ToString()}|ConvertTo-Json -Compress}`;
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, encoding: 'utf8', timeout: 10000 });
      return result.status === 0 && result.stdout.trim() ? JSON.parse(result.stdout.trim()) : null;
    }
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ');
    return { pid: Number(pid), executable: fs.realpathSync(`/proc/${pid}/exe`), created: stat[19] };
  } catch { return null; }
}

function sameCandidateProcess(expected, actual, target) {
  return expected && actual && expected.pid === actual.pid && expected.created === actual.created
    && maintenanceJournal().databaseKey(expected.executable) === maintenanceJournal().databaseKey(actual.executable)
    && maintenanceJournal().databaseKey(actual.executable) === maintenanceJournal().databaseKey(target);
}

async function resumeLiveCandidate(pending) {
  const readyPromise = waitForReady(pipeName(pending.attemptId), pending.attemptId, pending.targetVersion);
  const child = new (require('node:events').EventEmitter)();
  child.pid = pending.candidatePid; child.exitCode = null;
  const monitor = setInterval(() => {
    if (!processIsAlive(child.pid)) { child.exitCode = 1; child.emit('exit', 1, null); }
  }, 200);
  try {
    const ready = await Promise.race([readyPromise, new Promise((_, reject) => child.once('exit', () => reject(new Error('候选进程已退出。'))))]);
    validateCandidateReady(ready, child);
    const operation = prepareUpdateCommit(pending, ready);
    const stability = await observeProcessStability(child, ready);
    if (!sameCandidateProcess(pending.candidateProcess, candidateProcessIdentity(child.pid), candidateExecutable(pending.candidateSlot))) throw new Error('候选进程身份已变化。');
    commitUpdateDatabase(pending, operation);
    finishCommittedUpdate(pending, operation, { resumedObservation: true, stabilityObservedMs: stability.observedMs });
    return { ok: true, reused: true, resumedObservation: true, pid: child.pid, ready, stability };
  } finally { clearInterval(monitor); readyPromise.cancel?.(); }
}

function acquireMaintenanceLock(attemptId) {
  const lockPath = maintenanceLockPath(attemptId);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      // O_EXCL is important here: two rapid desktop clicks must not both
      // observe an absent lock and launch two maintenance windows.
      const descriptor = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(descriptor, `${JSON.stringify({
          pid: process.pid,
          role: "launcher-reservation",
          attemptId: String(attemptId || ""),
          startedAt: new Date().toISOString()
        })}\n`, "utf8");
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
      return { acquired: true, lockPath, pid: process.pid };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const existing = readJson(lockPath, null);
      if (existing?.pid && processIsAlive(existing.pid)) {
        return { acquired: false, lockPath, pid: Number(existing.pid) };
      }
      // A launcher can be terminated after reserving the lock. Only remove
      // locks whose owner is definitely gone, then retry the exclusive create.
      try { fs.rmSync(lockPath, { force: true }); } catch (_error) {}
    }
  }
  return { acquired: false, lockPath, pid: 0 };
}

function transferMaintenanceLock(lockPath, attemptId, pid, parentPid = process.pid) {
  const current = readJson(lockPath, null);
  if (Number(current?.pid || 0) !== Number(parentPid || 0)) {
    throw new Error("维护锁已被其它启动请求接管。");
  }
  writeJson(lockPath, {
    pid: Number(pid || 0),
    parentPid: Number(parentPid || 0),
    role: "maintenance-process",
    attemptId: String(attemptId || ""),
    startedAt: current?.startedAt || new Date().toISOString(),
    transferredAt: new Date().toISOString()
  });
  return { lockPath, pid: Number(pid || 0) };
}

function releaseMaintenanceLock(lockPath, pid) {
  const current = readJson(lockPath, null);
  if (current && Number(pid || 0) !== Number(current.pid || 0)) return false;
  try { fs.rmSync(lockPath, { force: true }); return true; } catch (_error) { return false; }
}

function failedCandidateMarker(slot) {
  return path.join(path.resolve(String(slot || "")), ".failed-update.json");
}

function dataRoot() {
  return path.resolve(process.env.BUSINESS_MANAGER_USER_DATA || path.join(process.env.APPDATA || ROOT, "business-manager-offline"));
}

const UPDATE_COMMIT_KEY='maintenance_update_commit_id';
function updateCommitMarker(file){
  if(!fs.existsSync(file))return null;
  let db, marker = null, failure, stage = 'open';
  const readFailure = cause => Object.assign(new Error('无法读取更新提交标记，已保留当前账本，请稍后重试或进入维护核对。', { cause }), {
    code: 'UPDATE_COMMIT_MARKER_READ_FAILED', stage, sqliteCode: cause?.code || '', sqliteMessage: cause?.message || ''
  });
  try {
    db = new (require('node:sqlite').DatabaseSync)(file, { readOnly: true });
    stage = 'query';
    db.exec('PRAGMA busy_timeout=5000');
    const metadata = db.prepare("SELECT type FROM sqlite_master WHERE name='app_meta' COLLATE NOCASE").get();
    if (metadata) {
      if (metadata.type !== 'table') throw new Error('更新提交元数据结构无效。');
      marker = db.prepare('SELECT value FROM app_meta WHERE key=?').get(UPDATE_COMMIT_KEY)?.value || null;
    }
  } catch (cause) {
    failure = readFailure(cause);
  } finally {
    stage = 'close';
    try { db?.close(); }
    catch (closeError) {
      if (failure) failure.closeError = closeError;
      else failure = readFailure(closeError);
    }
  }
  if (failure) throw failure;
  return marker;
}
function prepareUpdateCommit(pending,ready){
  if(ready.writeFenceProtocol!==MAINTENANCE_PROTOCOL)throw Object.assign(new Error('候选程序没有提供当前安全写入能力，不能开放经营。'),{code:'UPDATE_WRITE_FENCE_REQUIRED'});
  const journal=maintenanceJournal(),databasePath=path.join(dataRoot(),'business-manager.sqlite');
  if(pending.journalOperationId){
    const existing=journal.readOperations(databasePath).find(row=>row.id===pending.journalOperationId&&row.attemptId===pending.attemptId);
    if(!existing)throw Error('更新协调记录缺失。');
    return existing;
  }
  const checkpoint=new (require('node:sqlite').DatabaseSync)(databasePath);
  try{checkpoint.exec('PRAGMA busy_timeout=5000');if(checkpoint.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy)throw Error('数据库正在读取，不能封存更新候选。');}finally{checkpoint.close();}
  const jsonOnly=!pending.databaseBackupPath||!fs.existsSync(pending.databaseBackupPath);
  const backupPath=jsonOnly?pending.legacyJsonBackupPath:pending.databaseBackupPath;
  if(!backupPath||!fs.existsSync(backupPath))throw Error('更新前业务备份缺失，不能确认更新。');
  const operation=journal.prepareOperation(databasePath,{id:require('node:crypto').randomUUID(),kind:'update',attemptId:pending.attemptId,
    sourceHash:journal.hashFile(backupPath),candidateHash:journal.hashFile(databasePath),backupPath,pathVersion:1,
    installRoot:ROOT,previousSlot:pending.previousSlot,candidateSlot:pending.candidateSlot,fromVersion:pending.fromVersion,targetVersion:pending.targetVersion,
    sourceDataFormat:jsonOnly?'legacy-json':'sqlite',sourceRevision:pending.sourceManifest?.revision??null,
    sourceGeneration:pending.sourceManifest?.ledgerGeneration||'',sourceDataContract:pending.sourceManifest||null,targetDataContract:pending.targetDataContract||null,
    candidateExecutableHash:journal.hashFile(candidateExecutable(pending.candidateSlot)),
    candidateArchiveHash:fs.existsSync(path.join(pending.candidateSlot,'resources','app.asar'))?journal.hashFile(path.join(pending.candidateSlot,'resources','app.asar')):null,
    readyEvidence:ready,candidateProcess:pending.candidateProcess||null});
  return journal.transition(databasePath,operation.id,'health-pending');
}
function commitUpdateDatabase(pending,operation){
  const journal=maintenanceJournal(),file=path.join(dataRoot(),'business-manager.sqlite');
  if(updateCommitMarker(file)===operation.id)return journal.transition(file,operation.id,'committed');
  const current=journal.readOperations(file).find(row=>row.id===operation.id);
  if(!current||current.stage!=='health-pending'||journal.hashFile(file)!==current.candidateHash)throw Error('更新候选账本已变化，不能推断提交状态。');
  journal.transition(file,operation.id,'health-pending',{commitIntent:true});
  const db=new (require('node:sqlite').DatabaseSync)(file);
  try{db.exec('BEGIN IMMEDIATE');db.prepare('INSERT INTO app_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(UPDATE_COMMIT_KEY,operation.id);db.exec('COMMIT');}
  finally{db.close();}
  return journal.transition(file,operation.id,'committed');
}

function finishCommittedUpdate(pending, operation, details = {}) {
  const journal = maintenanceJournal(), file = path.join(dataRoot(), 'business-manager.sqlite');
  if (updateCommitMarker(file) !== operation.id) throw new Error('数据库提交证据不一致，不能切换活动版本。');
  const slot = journal.safePath(operation.candidateSlot);
  if (!validateSlot(slot, operation.targetVersion).ok || !isManagedVersionSlot(slot, operation.targetVersion)
    || journal.databaseKey(operation.installRoot) !== journal.databaseKey(ROOT)
    || !operation.candidateExecutableHash || journal.hashFile(candidateExecutable(slot)) !== operation.candidateExecutableHash
    || (operation.candidateArchiveHash && journal.hashFile(path.join(slot, 'resources', 'app.asar')) !== operation.candidateArchiveHash)) {
    throw new Error('已提交账本对应的程序无法验证，已保留当前账本，请进入维护恢复。');
  }
  if (operation.stage !== 'committed') operation = journal.transition(file, operation.id, 'committed');
  writeActiveInstall(operation.targetVersion, slot);
  const pointer = { layoutVersion: 1, version: operation.targetVersion, slot, committedAt: new Date().toISOString(), source: 'launcher-committed-journal' };
  writeJson(pointerPath(), pointer);
  writeJson(lastKnownGoodPath(), pointer);
  const completed = { candidatePid: operation.readyEvidence?.pid, candidateProcess: operation.candidateProcess,
    ...pending, ...details, attemptId: operation.attemptId, targetVersion: operation.targetVersion,
    fromVersion: operation.fromVersion, candidateSlot: slot, previousSlot: operation.previousSlot,
    journalOperationId: operation.id, writeFenceProtocol: MAINTENANCE_PROTOCOL, state: 'committed' };
  writeJson(markerPath(), completed);
  journal.transition(file, operation.id, 'committed', { installationFinalized: true });
  return completed;
}

function recoverCommittedUpdate(pending) {
  const file = path.join(dataRoot(), 'business-manager.sqlite'), journal = maintenanceJournal();
  const records = journal.readOperations(file).filter(row => row.kind === 'update');
  const operation = pending ? updateOperationFor(pending) : records.at(-1);
  if (!operation || (!pending && operation.installationFinalized === true)) return pending;
  const committed = updateCommitMarker(file) === operation.id;
  if (!committed) {
    if (operation.stage === 'committed') throw new Error('账本与已提交更新记录冲突，禁止自动回滚或启动旧版。');
    if (!pending && !['restored', 'committed'].includes(operation.stage)) {
      return { attemptId: operation.attemptId, fromVersion: operation.fromVersion, targetVersion: operation.targetVersion,
        candidateSlot: operation.candidateSlot, previousSlot: operation.previousSlot, journalOperationId: operation.id,
        sourceManifest: operation.sourceDataContract, targetDataContract: operation.targetDataContract,
        databaseBackupPath: operation.sourceDataFormat === 'sqlite' ? operation.backupPath : '',
        legacyJsonBackupPath: operation.sourceDataFormat === 'legacy-json' ? operation.backupPath : '',
        candidatePid: operation.readyEvidence?.pid, candidateProcess: operation.candidateProcess, state: 'healthy' };
    }
    return pending;
  }
  return finishCommittedUpdate(pending || {}, operation, { recoveredCommit: true });
}

function restoreDatabase(backupPath) {
  const sourceValue = String(backupPath || "").trim();
  const source = sourceValue ? path.resolve(sourceValue) : "";
  const destination = path.join(dataRoot(), "business-manager.sqlite");
  if (!source || !fs.existsSync(source)) throw new Error("更新回滚数据库备份不存在，拒绝删除当前数据库。");
  assertLegacyRollbackImage(destination);
  assertLegacyRollbackImage(source);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.rollback-${process.pid}-${Date.now()}.tmp`;
  fs.copyFileSync(source, temporary);
  fs.renameSync(temporary, destination);
  for (const suffix of ["-wal", "-shm"]) {
    const companion = `${source}${suffix}`;
    fs.rmSync(`${destination}${suffix}`, { force: true });
    if (fs.existsSync(companion)) fs.copyFileSync(companion, `${destination}${suffix}`);
  }
}

function assertLegacyRollbackImage(file){
  let db;
  try{
    if(!fs.existsSync(file)||fs.lstatSync(file).isSymbolicLink())throw Error('账本文件缺失或路径异常');
    const {DatabaseSync}=require('node:sqlite');
    const hasWal=fs.existsSync(file+'-wal')&&fs.statSync(file+'-wal').size>0;
    db=new DatabaseSync(hasWal?file:require('node:url').pathToFileURL(file).href+'?immutable=1',{readOnly:true});
    if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')throw Error('账本完整性无法验证');
    if(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('money_migration_control','money_v2_schema_migrations')").get().n)throw Error('发现金额升级控制记录');
    const meta=db.prepare("SELECT type FROM sqlite_master WHERE name='app_meta'").get();
    if(meta){
      if(meta.type!=='table')throw Error('金额元数据类型异常');
      const rows=db.prepare("SELECT value,typeof(value) AS kind FROM app_meta WHERE key='amount_format_version'").all();
      if(rows.length&&(rows.length!==1||rows[0].kind!=='text'||rows[0].value!=='1'))throw Error('金额格式不是已知旧格式');
    }
  }catch(cause){throw Object.assign(new Error('无法确认这是可由旧版本恢复的账本，已保留当前文件；请使用兼容版本进入维护核对。',{cause}),{code:'UPDATE_DATABASE_ROLLBACK_REQUIRES_REVIEW'});}
  finally{db?.close();}
}

function updateOperationFor(pending) {
  const file=path.join(dataRoot(),'business-manager.sqlite');
  const operations=maintenanceJournal().readOperations(file).filter(row=>row.kind==='update');
  const byAttempt=operations.find(row=>row.attemptId===pending?.attemptId);
  const byId=pending?.journalOperationId?operations.find(row=>row.id===pending.journalOperationId):null;
  if((byId&&byId.attemptId!==pending?.attemptId)||(byId&&byAttempt&&byId.id!==byAttempt.id))throw Object.assign(new Error('更新任务引用与独立协调记录冲突。'),{code:'UPDATE_DATABASE_ROLLBACK_REQUIRES_REVIEW'});
  return byId||byAttempt||null;
}
function assertAutomaticDatabaseRollbackAllowed(pending) {
  const current=path.join(dataRoot(),'business-manager.sqlite'),journal=maintenanceJournal();
  const record=updateOperationFor(pending),commitId=updateCommitMarker(current);
  const deny=()=>{throw Object.assign(new Error('无法证明更新未提交且没有新写入，已保留当前账本和旧备份，请进入维护核对。'),{code:'UPDATE_DATABASE_ROLLBACK_REQUIRES_REVIEW'});};
  if(pending?.state==='committed'||record?.stage==='committed'||(record&&commitId===record.id))deny();
  if(record){
    if(!fs.existsSync(record.backupPath)||journal.hashFile(record.backupPath)!==record.sourceHash)deny();
    const currentHash=fs.existsSync(current)?journal.hashFile(current):null;
    if(record.sourceDataFormat==='legacy-json'&&currentHash===null){
      const original=path.join(dataRoot(),'business-manager.json');
      if(!fs.existsSync(original)||journal.hashFile(original)!==record.sourceHash)deny();
      return record;
    }
    if(!currentHash||!([record.candidateHash,record.sourceHash].includes(currentHash)))deny();
    if(['-wal','-journal'].some(suffix=>fs.existsSync(current+suffix)&&fs.statSync(current+suffix).size>0))deny();
    assertLegacyRollbackImage(current);
    if(record.sourceDataFormat==='sqlite')assertLegacyRollbackImage(record.backupPath);
    return record;
  }
  // A lost pending reference cannot erase a committed operation. Before a
  // candidate supplies a sealed image, only an unchanged original is proof.
  const backup=String(pending?.databaseBackupPath||'').trim();
  if(!backup||!fs.existsSync(backup)||!fs.existsSync(current)||journal.hashFile(current)!==journal.hashFile(backup)
    ||['-wal','-journal'].some(suffix=>fs.existsSync(current+suffix)&&fs.statSync(current+suffix).size>0))deny();
  assertLegacyRollbackImage(current);assertLegacyRollbackImage(backup);
  const sourceFormat=pending?.sourceManifest?.sourceAmountFormatVersion??pending?.sourceCompatibility?.sourceAmountFormatVersion;
  if((sourceFormat!=null&&Number(sourceFormat)!==1)||pending?.moneyMigration)deny();
  return null;
}

function restoreBusinessData(pending) {
  const operation=assertAutomaticDatabaseRollbackAllowed(pending);
  if(operation&&!pending.journalOperationId)pending={...pending,journalOperationId:operation.id};
  const databaseBackup = String(pending?.databaseBackupPath || "").trim();
  if (databaseBackup&&operation?.sourceDataFormat!=='legacy-json') restoreDatabase(databaseBackup);
  const jsonSourceValue = String(pending?.legacyJsonBackupPath || "").trim();
  const jsonSource = jsonSourceValue ? path.resolve(jsonSourceValue) : "";
  const jsonDestination = path.join(dataRoot(), "business-manager.json");
  if (jsonSource && fs.existsSync(jsonSource)) {
    fs.copyFileSync(jsonSource, jsonDestination);
  }
  if(pending?.journalOperationId){
    const file=path.join(dataRoot(),'business-manager.sqlite'),journal=maintenanceJournal();
    const record=journal.readOperations(file).find(row=>row.id===pending.journalOperationId);
    if(record?.sourceDataFormat==='legacy-json'&&fs.existsSync(file)){
      const preserved=path.join(path.dirname(record.backupPath),'failed-candidate-'+record.id+'.sqlite');
      if(fs.existsSync(preserved))throw Error('已存在候选保留文件，请进入维护检查。');
      fs.renameSync(file,preserved);
    }
    journal.transition(file,pending.journalOperationId,'restored');
  }
}

async function stopCandidate(child) {
  if (!child?.pid || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
    const deadline = Date.now() + 5000;
    while (processIsAlive(child.pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // Windows may release the executable image shortly after the process
    // disappears from the process table. Give the loader a bounded grace
    // period before removing or quarantining the candidate slot.
    await new Promise((resolve) => setTimeout(resolve, 150));
  } else {
    try { process.kill(-child.pid, "SIGKILL"); } catch (_error) {
      try { child.kill("SIGKILL"); } catch (_childError) {}
    }
  }
}

function removeFailedCandidate(pending) {
  const candidate = path.resolve(String(pending?.candidateSlot || ""));
  const previous = path.resolve(String(pending?.previousSlot || ""));
  if (!candidate || candidate === ROOT || candidate === previous || path.dirname(candidate) !== VERSIONS_ROOT) return false;
  if (!fs.existsSync(candidate)) return true;
  try { return removeManagedVersionSlot(candidate, [previous, pending?.sourceInstallPath].filter(Boolean)); }
  catch (error) {
    launcherLog('candidate-cleanup-retained', { candidate, message: error.message });
    if (isManagedVersionSlot(candidate, pending.targetVersion) && !protectedVersionSlots([previous]).includes(maintenanceJournal().databaseKey(candidate))) {
      writeJson(failedCandidateMarker(candidate), { attemptId: pending.attemptId, targetVersion: slotVersion(candidate), disabledAt: new Date().toISOString(), reason: 'candidate-cleanup-deferred' });
    }
    return false;
  }
}

function cleanupFailedCandidates() {
  // Old quarantine directories have no verified version-slot identity. Keep
  // them; a name alone is never authority to recursively delete their content.
  const versionsRoot = path.join(ROOT, "versions");
  if (!fs.existsSync(versionsRoot)) return;
  try { maintenanceJournal().safePath(versionsRoot); } catch { return; }
  for (const entry of fs.readdirSync(versionsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const target = path.join(versionsRoot, entry.name);
    if (!fs.existsSync(failedCandidateMarker(target))) continue;
    try { if (!isManagedVersionSlot(target)) return; removeManagedVersionSlot(target); } catch (_error) { return; }
  }
}

function recordRollbackHistory(pending, reason) {
  const directory = rollbackHistoryDirectory();
  fs.mkdirSync(directory, { recursive: true });
  const safeAttempt = String(pending?.attemptId || "unknown").replace(/[^a-z0-9._-]+/gi, "-").slice(0, 80) || "unknown";
  const recordPath = path.join(directory, `${safeAttempt}.json`);
  writeJson(recordPath, {
    attemptId: safeAttempt,
    fromVersion: String(pending?.fromVersion || ""),
    targetVersion: String(pending?.targetVersion || ""),
    databaseBackupPath: String(pending?.databaseBackupPath || ""),
    onlineDatabaseBackupPath: String(pending?.onlineDatabaseBackupPath || ""),
    rawDatabaseArchivePath: String(pending?.rawDatabaseArchivePath || ""),
    legacyJsonBackupPath: String(pending?.legacyJsonBackupPath || ""),
    rollbackAt: new Date().toISOString(),
    failure: String(reason || "")
  });
  const records = fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => ({ path: path.join(directory, entry.name), mtimeMs: fs.statSync(path.join(directory, entry.name)).mtimeMs }))
    .sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const entry of records.slice(8)) {
    try { fs.rmSync(entry.path, { force: true }); } catch (_error) {}
  }
  return recordPath;
}

function rollbackPending(pending, reason = "候选版本未通过启动检查。") {
  try { const operation=assertAutomaticDatabaseRollbackAllowed(pending);if(operation&&!pending.journalOperationId)pending={...pending,journalOperationId:operation.id}; }
  catch(error) {
    writeJson(markerPath(),{...pending,state:'recovery-required',recoveryCode:error.code,failure:error.message,recoveryAt:new Date().toISOString()});
    throw error;
  }
  writeJson(markerPath(), { ...pending, state: "rollback-in-progress", rollbackStartedAt: new Date().toISOString(), failure: reason });
  restoreBusinessData(pending);
  const fallback = candidateExecutable(pending.previousSlot);
  if (!fs.existsSync(fallback)) throw new Error("上一稳定版本不存在，无法自动回滚。");
  const failedCandidateRemoved = removeFailedCandidate(pending);
  writeActiveInstall(pending.fromVersion, pending.previousSlot);
  const rollbackPointer = { layoutVersion: 1, version: pending.fromVersion, slot: pending.previousSlot, committedAt: new Date().toISOString(), source: "launcher-rollback" };
  writeJson(pointerPath(), rollbackPointer);
  writeJson(lastKnownGoodPath(), rollbackPointer);
  const rollbackRecordPath = recordRollbackHistory(pending, reason);
  writeJson(markerPath(), { ...pending, state: "rolled-back", rollbackAt: new Date().toISOString(), failure: reason, failedCandidateRemoved, rollbackRecordPath });
  // Rollback starts the GUI application that the user must continue using.
  // Hiding the Windows process can also hide its first BrowserWindow.
  const rollback = spawn(fallback, [], { cwd: path.dirname(fallback), env: {...process.env,BUSINESS_MANAGER_UPDATE_PENDING:'0',BUSINESS_MANAGER_UPDATE_ATTEMPT:''}, detached: true, stdio: "ignore", windowsHide: false });
  rollback.unref();
  return { ok: false, rolledBack: true, target: fallback, reason };
}

function recoverInvalidPending(pending, layout) {
  assertAutomaticDatabaseRollbackAllowed(pending);
  const previous = path.resolve(String(pending?.previousSlot || ""));
  const previousCheck = validateSlot(previous, "");
  if (!previousCheck.ok) {
    writeJson(markerPath(), {
      ...pending,
      state: "recovery-required",
      recoveryAt: new Date().toISOString(),
      recoveryCode: layout?.code || "INVALID_UPDATE_LAYOUT",
      failure: "没有可验证的上一稳定版本槽。"
    });
    throw new Error("更新布局无效且上一稳定版本不可启动，请打开维护模式导出恢复包。");
  }
  // An invalid pointer is not deletion authority. Retain its candidate path
  // unchanged while restoring only a separately verified database and slot.
  try { restoreBusinessData(pending); } catch (error) {
    writeJson(markerPath(), { ...pending, state: "recovery-required", recoveryAt: new Date().toISOString(), recoveryCode: "DATABASE_RESTORE_FAILED", failure: error.message || String(error) });
    throw error;
  }
  writeActiveInstall(pending.fromVersion || previousCheck.version, previous);
  const recoveryPointer = {
    layoutVersion: 1,
    version: String(pending.fromVersion || previousCheck.version || "legacy-unknown"),
    slot: previous,
    committedAt: new Date().toISOString(),
    source: "launcher-layout-recovery",
    recoveryCode: layout?.code || "INVALID_UPDATE_LAYOUT"
  };
  writeJson(pointerPath(), recoveryPointer);
  writeJson(lastKnownGoodPath(), recoveryPointer);
  writeJson(markerPath(), {
    ...pending,
    state: "rolled-back",
    rollbackAt: new Date().toISOString(),
    failure: `候选版本布局无效，已自动恢复上一稳定版本（${layout?.code || "INVALID_UPDATE_LAYOUT"}）。`,
    failedCandidateRemoved: false
  });
  const child = spawn(candidateExecutable(previous), [], { cwd: previous, env: process.env, detached: true, stdio: "ignore", windowsHide: false });
  child.unref();
  return { ok: false, rolledBack: true, recovered: true, target: candidateExecutable(previous), reason: layout?.code || "INVALID_UPDATE_LAYOUT" };
}

function pipeName(attemptId) {
  const safe = String(attemptId || `${Date.now()}-${process.pid}`).replace(/[^a-z0-9_-]+/gi, "-").slice(0, 80);
  return process.platform === "win32"
    ? `\\\\.\\pipe\\business-manager-update-${safe}`
    : path.join(ROOT, `.business-manager-update-${safe}.sock`);
}

function waitForReady(pipe, expectedAttempt, expectedVersion) {
  let cancel = null;
  const promise = new Promise((resolve, reject) => {
    let settled = false;
    const server = net.createServer((socket) => {
      let body = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => { body += chunk; });
      socket.on("error", () => {});
      socket.on("end", () => {
        if (settled) return;
        let payload;
        try { payload = JSON.parse(body); } catch (_error) { return; }
        if (payload?.type !== "ready" || String(payload.attemptId || "") !== String(expectedAttempt || "") || (expectedVersion && String(payload.version || "") !== String(expectedVersion))) return;
        if (payload.accessMode && !["business-ready", "authorization-gate"].includes(String(payload.accessMode))) {
          settled = true;
          server.close(() => reject(new Error("候选版本返回了无效的授权启动模式。")));
          return;
        }
        if (payload.windowVisible === false) {
          settled = true;
          server.close(() => reject(new Error("候选版本已加载，但主窗口不可见。")));
          return;
        }
        settled = true;
        server.close(() => resolve(payload));
      });
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      server.close(() => reject(new Error("候选版本启动检查超时。")));
    }, LAUNCH_TIMEOUT_MS);
    timer.unref?.();
    cancel = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close(() => {});
    };
    server.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    server.listen(pipe);
  });
  promise.cancel = () => cancel?.();
  return promise;
}

function observeProcessStability(child, ready, durationMs = LAUNCH_STABILITY_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      if (error) reject(error);
      else resolve({
        observedMs: durationMs,
        pid: child.pid,
        accessMode: String(ready?.accessMode || "legacy-ready"),
        authorizationState: String(ready?.authorizationState || "")
      });
    };
    const onError = (error) => finish(error);
    const onExit = (code, signal) => finish(new Error(`BusinessManager 在 ready 后的稳定性观察期内退出（code=${code ?? ""}, signal=${signal || ""}）。`));
    const timer = setTimeout(() => finish(), durationMs);
    child.once("error", onError);
    child.once("exit", onExit);
    if (child.exitCode !== null || child.signalCode) onExit(child.exitCode, child.signalCode);
  });
}

function validateCandidateReady(ready, child) {
  if (Number(ready?.pid || 0) !== Number(child?.pid || 0)) throw new Error("候选版本 ready 握手与实际进程不匹配。");
  if (!["business-ready", "authorization-gate"].includes(String(ready?.accessMode || ""))) throw new Error("候选版本没有报告有效的授权启动模式。");
  if (ready?.windowVisible !== true) throw new Error("候选版本没有报告可见的主窗口。");
  const authorizationState = String(ready?.authorizationState || "");
  if (ready.accessMode === "business-ready" && authorizationState !== "active") throw new Error("候选版本的业务就绪状态与云授权状态不一致。");
  if (ready.accessMode === "authorization-gate" && !["login-required", "license-required", "device-action-required", "configuration-error"].includes(authorizationState)) {
    throw new Error("候选版本的云授权门禁状态无效。");
  }
  return true;
}

function validStableTarget(pointer, label) {
  if (!pointer || typeof pointer !== "object") return null;
  const slot = path.resolve(String(pointer.slot || ""));
  const check = validateSlot(slot, String(pointer.version || ""));
  if (!check.ok) {
    launcherLog("stable-target-invalid", { label, code: check.code, slot, version: String(pointer.version || "") });
    return null;
  }
  return { slot, version: String(pointer.version || check.version || "") };
}

function recoverStablePointer(current) {
  const candidates = [
    { label: "current", pointer: current },
    { label: "last-known-good", pointer: readLastKnownGood() },
    { label: "active-install", pointer: { version: readText(path.join(ROOT, "active-version.txt")), slot: readText(path.join(ROOT, "active-install-path.txt")) } }
  ];
  for (const candidate of candidates) {
    const valid = validStableTarget(candidate.pointer, candidate.label);
    if (!valid) continue;
    if (candidate.label !== "current") {
      writeActiveInstall(valid.version, valid.slot);
      writeJson(pointerPath(), { layoutVersion: 1, version: valid.version, slot: valid.slot, committedAt: new Date().toISOString(), source: `launcher-recovery-${candidate.label}` });
      writeJson(lastKnownGoodPath(), { layoutVersion: 1, version: valid.version, slot: valid.slot, committedAt: new Date().toISOString(), source: `launcher-recovery-${candidate.label}` });
    }
    launcherLog("stable-target-recovered", { label: candidate.label, slot: valid.slot, version: valid.version });
    return valid;
  }
  const discovered = discoverStableSource(ROOT);
  if (discovered.status === "ok" && isWithin(VERSIONS_ROOT, discovered.sourceInstallPath)) {
    const valid = validStableTarget({ slot: discovered.sourceInstallPath, version: discovered.sourceVersion }, "discovered");
    if (valid) {
      writeActiveInstall(valid.version, valid.slot);
      const pointer = { layoutVersion: 1, version: valid.version, slot: valid.slot, committedAt: new Date().toISOString(), source: "launcher-recovery-discovered" };
      writeJson(pointerPath(), pointer);
      writeJson(lastKnownGoodPath(), pointer);
      launcherLog("stable-target-recovered", { label: "discovered", slot: valid.slot, version: valid.version });
      return valid;
    }
  }
  return null;
}

function cleanupCommittedLayout(current, protectedSlots = []) {
  const versionsDirectory = path.join(ROOT, "versions");
  if (!fs.existsSync(versionsDirectory) || fs.lstatSync(versionsDirectory).isSymbolicLink()
    || path.resolve(fs.realpathSync(versionsDirectory)).toLowerCase() !== path.resolve(versionsDirectory).toLowerCase()) return;
  const currentSlot = path.resolve(String(current?.slot || ""));
  const sameSlot = (left, right) => process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
  const protectedPaths = new Set([currentSlot, ...protectedSlots.map((slot) => path.resolve(String(slot || ""))).filter(Boolean)]);
  const entries = fs.readdirSync(versionsDirectory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => /^\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/.test(entry.name))
    .map((entry) => {
      const slot = path.join(versionsDirectory, entry.name);
      const marker = readJson(path.join(slot, ".business-manager-slot.json"));
      return { slot: path.resolve(slot), failed: fs.existsSync(failedCandidateMarker(slot)), hasExecutable: fs.existsSync(candidateExecutable(slot)),
        managed: !fs.lstatSync(slot).isSymbolicLink() && marker?.product === "BusinessManager" && marker.layoutVersion === 1 && marker.version === entry.name,
        mtimeMs: fs.statSync(slot).mtimeMs };
    })
    .filter((entry) => entry.managed && !entry.failed && entry.hasExecutable)
    .sort((left, right) => right.mtimeMs - left.mtimeMs);
  if (!entries.some(entry => sameSlot(entry.slot,currentSlot))) return;
  const previous = [...protectedPaths]
    .map((slot) => entries.find((entry) => sameSlot(entry.slot,slot)))
    .find((entry) => entry && !sameSlot(entry.slot,currentSlot))?.slot
    || entries.find((entry) => !sameSlot(entry.slot,currentSlot))?.slot
    || "";
  if (previous) protectedPaths.add(previous);
  for (const entry of entries) {
    if ([...protectedPaths].some(protectedPath => sameSlot(protectedPath,entry.slot))) continue;
    try { removeManagedVersionSlot(entry.slot, [...protectedPaths]); } catch (_error) { return; }
  }
}

function cleanupUpdateBackups(pending, retention = 8) {
  const backup = String(pending?.databaseBackupPath || "").trim();
  if (!backup) return;
  const directory = path.dirname(path.resolve(backup));
  if (!fs.existsSync(directory)) return;
  const groupKey = (name) => String(name || "")
    .replace(/(?:-preflight)?\.json$/i, "")
    .replace(/\.sqlite(?:-wal|-shm)?$/i, "")
    .replace(/-(?:online|raw|ready)$/i, "");
  const entries = fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /(?:\.sqlite(?:-wal|-shm)?|\.json)$/i.test(entry.name))
    .map((entry) => {
      const file = path.join(directory, entry.name);
      return { file, group: groupKey(entry.name), mtimeMs: fs.statSync(file).mtimeMs };
    })
    .sort((left, right) => right.mtimeMs - left.mtimeMs);
  const groups = [];
  for (const entry of entries) if (entry.group && !groups.includes(entry.group)) groups.push(entry.group);
  const keep = new Set(groups.slice(0, Math.max(1, Number(retention) || 8)));
  keep.add(groupKey(path.basename(backup)));
  const historyDirectory = rollbackHistoryDirectory();
  if (fs.existsSync(historyDirectory)) {
    for (const entry of fs.readdirSync(historyDirectory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const record = readJson(path.join(historyDirectory, entry.name), null);
      for (const referenced of [record?.databaseBackupPath, record?.onlineDatabaseBackupPath, record?.rawDatabaseArchivePath, record?.legacyJsonBackupPath]) {
        const protectedGroup = groupKey(path.basename(String(referenced || "")));
        if (protectedGroup) keep.add(protectedGroup);
      }
    }
  }
  for (const entry of entries) if (!keep.has(entry.group)) {
    try { fs.rmSync(entry.file, { force: true }); } catch (_error) {}
  }
}

async function launch() {
  // Serialize foreground launchers across the whole installation, including
  // the gap before a candidate PID has been written to pending-update.json.
  const owner = acquireMaintenanceLock('foreground-launcher');
  if (!owner.acquired) return { ok: true, reused: true, pendingCommit: true, launcherPid: owner.pid };
  try { return await launchOwned(); }
  finally { releaseMaintenanceLock(owner.lockPath, process.pid); }
}

async function launchOwned() {
  launcherLog("startup-begin", { pendingPath: markerPath(), pointerPath: pointerPath() });
  const launcherRuntime = path.join(ROOT, "launcher");
  if (!fs.existsSync(path.join(launcherRuntime, "BusinessManagerLauncher.exe"))) {
    const error = new Error(`安全启动器文件不存在：${path.join(launcherRuntime, "BusinessManagerLauncher.exe")}`);
    error.code = "LAUNCHER_EXECUTABLE_MISSING";
    throw error;
  }
  if (!fs.existsSync(path.join(launcherRuntime, "resources", "app", "launcher.js"))) {
    const error = new Error(`安全启动器资源不存在：${path.join(launcherRuntime, "resources", "app", "launcher.js")}`);
    error.code = "LAUNCHER_RESOURCE_MISSING";
    throw error;
  }
  if (fs.existsSync(markerPath()) && !readPending()) throw new Error('更新指针损坏，已停止启动和清理，请进入维护恢复。');
  let pending = recoverCommittedUpdate(readPending());
  if (pending?.candidatePid && processIsAlive(pending.candidatePid)) {
    const identity = candidateProcessIdentity(pending.candidatePid);
    if (!sameCandidateProcess(pending.candidateProcess, identity, candidateExecutable(pending.candidateSlot))) {
      throw Object.assign(new Error('上次候选进程仍存在但身份无法验证，请关闭该候选窗口后重试。已保留账本。'), { code: 'UPDATE_PROCESS_REVIEW_REQUIRED' });
    }
    if (pending.state === 'committed') return { ok: true, reused: true, pid: pending.candidatePid, target: candidateExecutable(pending.candidateSlot) };
    // Reconnect to the original fenced process. Restarting it would run
    // unclean-shutdown recovery and invalidate the sealed physical image.
    return resumeLiveCandidate(pending);
  }
  // Recovery must preserve all evidence before deciding which program can
  // safely open the current database.
  if(pending?.state!=='recovery-required') cleanupFailedCandidates();
  const current = readCurrent();
  const pendingLayout = validatePendingLayout(pending);
  if (!pendingLayout.ok && pending?.state !== "committed" && pending?.state !== "rolled-back") {
    return recoverInvalidPending(pending, pendingLayout);
  }
  if (pending?.state === "committed") {
    cleanupCommittedLayout(current);
    cleanupUpdateBackups(pending);
    try { fs.rmSync(markerPath(), { force: true }); } catch (_error) {}
    pending = null;
  }
  if (pending?.state === "rolled-back") {
    const failedCandidateRemoved = removeFailedCandidate(pending);
    cleanupUpdateBackups(pending);
    if (failedCandidateRemoved) try { fs.rmSync(markerPath(), { force: true }); } catch (_error) {}
    pending = null;
  }
  if (pending?.state === "rollback-required" || pending?.state === "rollback-in-progress") return rollbackPending(pending, pending.failure || "更新迁移预检未通过。");
  if (pending?.state === "maintenance-required" || pending?.state === "recovery-required") {
    writeJson(markerPath(), { ...pending, state: "maintenance", maintenanceStartedAt: new Date().toISOString() });
    pending = readPending();
    launcherLog("maintenance-required-promoted", { attemptId: pending?.attemptId || "", candidateSlot: pending?.candidateSlot || "" });
  }
  if (pending?.state === "maintenance") {
    const maintenanceTarget = candidateExecutable(pending.candidateSlot);
    if (!fs.existsSync(maintenanceTarget)) throw new Error("维护工具所在的候选版本不存在。");
    const lock = acquireMaintenanceLock(pending.attemptId);
    if (!lock.acquired) {
      launcherLog("maintenance-reused", { attemptId: pending.attemptId, pid: lock.pid, target: maintenanceTarget });
      return { ok: true, maintenance: true, reused: true, pid: lock.pid, target: maintenanceTarget };
    }
    let child;
    try {
      child = spawn(maintenanceTarget, ["--maintenance", pending.attemptId], {
        cwd: path.dirname(maintenanceTarget),
        env: {
          ...process.env,
          BUSINESS_MANAGER_UPDATE_ROOT: ROOT,
          BUSINESS_MANAGER_UPDATE_ATTEMPT: pending.attemptId,
          BUSINESS_MANAGER_MAINTENANCE_LOCK_PATH: lock.lockPath
        },
        detached: true,
        stdio: "ignore",
        // This is a GUI process. Do not request hidden process startup; a
        // hidden creation flag can make the first maintenance window
        // invisible on some Windows installations.
        windowsHide: false
      });
      transferMaintenanceLock(lock.lockPath, pending.attemptId, child.pid, process.pid);
      launcherLog("maintenance-spawn", { attemptId: pending.attemptId, pid: child.pid, target: maintenanceTarget });
    } catch (error) {
      if (child) stopCandidate(child);
      releaseMaintenanceLock(lock.lockPath, process.pid);
      throw error;
    }
    child.once("exit", () => { releaseMaintenanceLock(lock.lockPath, child.pid); });
    child.once("error", () => { releaseMaintenanceLock(lock.lockPath, child.pid); });
    child.unref();
    return { ok: true, maintenance: true, target: maintenanceTarget };
  }
  const recoveredCurrent = pending ? null : recoverStablePointer(current);
  const targetSlot = pending?.candidateSlot || recoveredCurrent?.slot || current?.slot || path.join(ROOT, "BusinessManager.exe");
  const target = fs.existsSync(targetSlot) && fs.statSync(targetSlot).isFile()
    ? targetSlot
    : candidateExecutable(targetSlot);
  if (!fs.existsSync(target)) {
    const error = new Error(`找不到可启动的 BusinessManager.exe：${target}。请打开维护模式导出诊断报告。`);
    error.code = "BUSINESS_EXECUTABLE_MISSING";
    throw error;
  }
  const attemptId = pending?.attemptId || `startup-${Date.now().toString(36)}-${process.pid}`;
  const version = String(pending?.targetVersion || recoveredCurrent?.version || current?.version || "");
  const pipe = pipeName(attemptId || `${Date.now()}-${process.pid}`);
  const readyPromise = waitForReady(pipe, attemptId, version);
  launcherLog("candidate-spawn", { target, version, attemptId, pendingState: String(pending?.state || "none") });
  const child = spawn(target, [], {
    cwd: path.dirname(target),
    env: {
      ...process.env,
      BUSINESS_MANAGER_UPDATE_ROOT: ROOT,
      BUSINESS_MANAGER_UPDATE_PIPE: pipe,
      BUSINESS_MANAGER_UPDATE_ATTEMPT: attemptId,
      BUSINESS_MANAGER_UPDATE_PENDING: pending ? '1' : '0',
      BUSINESS_MANAGER_UPDATE_EXPECTED_VERSION: version
    },
    detached: true,
    stdio: "ignore",
    // BusinessManager is a GUI process. Hiding the spawned process can also
    // hide its first BrowserWindow on Windows, making a successful ready
    // handshake look like a silent shortcut failure.
    windowsHide: false
  });
  child.once("error", (error) => launcherLog("candidate-spawn-error", { target, version, attemptId, message: error.message || String(error) }));
  if (!pending) {
    try {
      const ready = await Promise.race([
        readyPromise,
        new Promise((_, reject) => {
          child.once("exit", (code, signal) => reject(new Error(`BusinessManager 在启动检查前退出（code=${code ?? ""}, signal=${signal || ""}）。`)));
        })
      ]);
      // Keep compatibility with pre-0.1.12 slots that only sent the legacy
      // ready marker, while strictly validating the richer handshake emitted
      // by current builds during ordinary shortcut launches as well as updates.
      if (ready?.accessMode || ready?.pid || ready?.authorizationState || ready?.windowVisible !== undefined) {
        validateCandidateReady(ready, child);
      }
      const stability = { observedMs: 0, pid: child.pid };
      child.unref();
      launcherLog("startup-ready", { target, version, attemptId, checks: ready.checks || [], ...stability });
      return { ok: true, target, version, ready, stability };
    } catch (error) {
      readyPromise.cancel?.();
      stopCandidate(child);
      error.code ||= "BUSINESS_STARTUP_FAILED";
      throw error;
    }
  }
  pending = { ...pending, candidatePid: child.pid, candidateProcess: candidateProcessIdentity(child.pid) };
  writeJson(markerPath(), { ...pending, state: "booting", bootStartedAt: new Date().toISOString() });
  const childExit = new Promise((_, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => reject(new Error(`候选版本在报告 ready 前退出（code=${code ?? ""}, signal=${signal || ""}）。`)));
  });
  try {
    const ready = await Promise.race([readyPromise, childExit]);
    validateCandidateReady(ready, child);
    const operation=prepareUpdateCommit(pending,ready);
    pending={...pending,journalOperationId:operation.id,writeFenceProtocol:MAINTENANCE_PROTOCOL};
    writeJson(markerPath(),{...pending,state:'healthy',candidatePid:child.pid});
    const stability = await observeProcessStability(child, ready);
    commitUpdateDatabase(pending,operation);
    child.unref();
    pending = finishCommittedUpdate(pending, operation, {
      readyAt: new Date().toISOString(),
      candidatePid: child.pid,
      accessMode: String(ready.accessMode || "legacy-ready"),
      authorizationState: String(ready.authorizationState || ""),
      stabilityObservedMs: stability.observedMs,
      checks: ready.checks || []
    });
    cleanupCommittedLayout({ slot: path.dirname(target) }, [pending.previousSlot]);
    cleanupUpdateBackups(pending);
    return { ok: true, target, version, ready, stability };
  } catch (error) {
    readyPromise.cancel?.();
    launcherLog('candidate-update-failed', { attemptId, candidatePid: child.pid, journalOperationId: pending.journalOperationId || '', code: error.code || '', reason: error.message || String(error) });
    await stopCandidate(child);
    if(!pending.journalOperationId){
      const operation=maintenanceJournal().readOperations(path.join(dataRoot(),'business-manager.sqlite')).find(row=>row.kind==='update'&&row.attemptId===pending.attemptId);
      if(operation)pending={...pending,journalOperationId:operation.id};
    }
    try { return rollbackPending(pending, error.message || String(error)); } catch (restoreError) {
      error.restoreError = restoreError.message || String(restoreError);
      throw error;
    }
  }
}

function commitMoneyActivation({taskDirectory,databasePath,taskId,ownerPid}) {
  const crypto=require('node:crypto'),{DatabaseSync}=require('node:sqlite');
  if(!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(taskId||'')||!Number.isSafeInteger(ownerPid)||ownerPid<=0)throw new Error('金额升级确认身份无效。');
  process.kill(ownerPid,0);
  const safe=value=>{if(typeof value!=='string'||!path.isAbsolute(value))throw Error('金额升级路径无效。');let p=path.parse(value).root;for(const part of path.resolve(value).slice(p.length).split(path.sep).filter(Boolean)){p=path.join(p,part);if(fs.existsSync(p)&&fs.lstatSync(p).isSymbolicLink())throw Error('金额升级路径不能经过链接。');}return path.resolve(value);};
  taskDirectory=safe(taskDirectory);databasePath=safe(databasePath);
  const record=readJson(safe(path.join(taskDirectory,'replacement.json'))),ackPath=safe(path.join(taskDirectory,'launcher-activation.json'));
  if(!record||record.taskId!==taskId||path.resolve(record.databasePath)!==databasePath)throw Error('金额升级任务与数据库不一致。');
  for(const suffix of ['-wal','-shm','-journal'])if(fs.existsSync(safe(databasePath+suffix))&&fs.statSync(databasePath+suffix).size>0)throw Error('数据库仍有未关闭日志，不能确认启用。');
  const db=new DatabaseSync(require('node:url').pathToFileURL(databasePath).href+'?immutable=1',{readOnly:true});let control;
  try{
    control=db.prepare('SELECT * FROM money_migration_control WHERE singleton=1').get();
    if(!control||control.task_id!==taskId||control.ledger_generation!==record.generation||!['health-pending','active'].includes(control.stage))throw Error('数据库不处于可确认的升级阶段。');
    if(db.prepare("SELECT value FROM app_meta WHERE key='amount_format_version'").get()?.value!=='2'
      ||![18,19].includes(record.targetSchemaVersion || 18)
      ||db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()?.version!==(record.targetSchemaVersion || 18)
      ||db.prepare('PRAGMA quick_check').get()?.quick_check!=='ok'||db.prepare('PRAGMA foreign_key_check').all().length)throw Error('数据库金额格式或健康检查失败。');
  }finally{db.close();}
  const previous=readJson(ackPath);
  if(control.stage==='active'){
    if(![2,3].includes(previous?.protocolVersion)||previous.taskId!==taskId||previous.generation!==control.ledger_generation||previous.nonce!==control.activation_nonce)throw Error('已启用账本缺少匹配的启动器确认。');
    return {...previous,protocolVersion:MAINTENANCE_PROTOCOL,ownerPid,committedByPid:previous.ownerPid,resumed:true};
  }
  const databaseHash=maintenanceJournal().hashFile(databasePath);
  if(databaseHash!==record.installedHash)throw Error('健康检查期间数据库发生变化。');
  const acknowledgement={protocolVersion:MAINTENANCE_PROTOCOL,taskId,generation:control.ledger_generation,nonce:control.activation_nonce,databaseHash,ownerPid,acknowledgedAt:new Date().toISOString()};
  maintenanceJournal().writeMetadataFileAtomic(ackPath,JSON.stringify(acknowledgement));return acknowledgement;
}

if (require.main === module) {
  const finish = (stream, payload, code) => {
    stream.write(`${JSON.stringify(payload)}\n`, () => process.exit(code));
  };
  (async () => {
    try {
      const moneyIndex=process.argv.indexOf('--money-commit');
      if(moneyIndex>=0){const [taskDirectory,databasePath,taskId,pid]=process.argv.slice(moneyIndex+1);finish(process.stdout,{ok:true,acknowledgement:commitMoneyActivation({taskDirectory,databasePath,taskId,ownerPid:Number(pid)})},0);return;}
      const prepareIndex = process.argv.indexOf("--prepare-bootstrap");
      const freshIndex = process.argv.indexOf("--prepare-fresh");
      const discoverIndex = process.argv.indexOf("--discover-source");
      const backgroundIndex = process.argv.indexOf("--background-agent");
      if (backgroundIndex >= 0) {
        const current = recoverStablePointer(readCurrent()) || readCurrent();
        const slot = current?.slot || readTextAt(ROOT, "active-install-path.txt");
        const target = candidateExecutable(slot);
        if (!slot || !isValidInstallCandidate(ROOT, slot) || !fs.existsSync(target)) {
          throw new Error("找不到可启动的云端后台代理版本。");
        }
        const child = spawn(target, ["--background-agent"], {
          cwd: path.dirname(target),
          env: { ...process.env, BUSINESS_MANAGER_UPDATE_ROOT: ROOT },
          detached: true,
          stdio: "ignore",
          windowsHide: true
        });
        child.unref();
        finish(process.stdout, { ok: true, backgroundAgent: true, target }, 0);
        return;
      }
      if (discoverIndex >= 0) {
        const outputPath = process.argv[discoverIndex + 1] || path.join(ROOT, "source-manifest.ini");
        const excludeVersion = process.argv[discoverIndex + 2] || process.env.BUSINESS_MANAGER_DISCOVERY_EXCLUDE_VERSION || "";
        const discoveryRoot = process.argv[discoverIndex + 3] || ROOT;
        const discovery = discoverStableSource(discoveryRoot, { excludeVersion });
        const contractPath=path.join(__dirname,'update-data-contract.json');
        if(fs.existsSync(contractPath)){
          discovery.launcherProtocol=installedProtocol(discoveryRoot);
          const contract=contractModule().normalizeDataContract(readJson(contractPath));
          discovery.requiresBridge=discovery.status==='ok'&&discovery.launcherProtocol<contract.minimumLauncherProtocol;
          discovery.requiresPricingTransition=discovery.status==='ok'&&!discovery.requiresBridge&&installedSchemaVersion(discoveryRoot)<contract.schemaVersion;
        }
        writeSourceManifest(outputPath, discovery);
        finish(process.stdout, { ok: discovery.status === "ok", discovery }, discovery.status === "ok" ? 0 : 2);
        return;
      }
      if (freshIndex >= 0) {
        const [version, slot] = process.argv.slice(freshIndex + 1);
        const resolvedSlot = path.resolve(slot);
        if (!fs.existsSync(candidateExecutable(resolvedSlot))) throw new Error("全新安装候选版本不存在。");
        const freshPointer = {
          layoutVersion: 1,
          version,
          slot: resolvedSlot,
          committedAt: new Date().toISOString(),
          source: "fresh-install"
        };
        writeJson(pointerPath(), freshPointer);
        writeJson(lastKnownGoodPath(), freshPointer);
        writeActiveInstall(version, resolvedSlot);
        fs.rmSync(markerPath(), { force: true });
        finish(process.stdout, { ok: true, fresh: true, version, slot: resolvedSlot }, 0);
        return;
      }
      if (prepareIndex >= 0) {
        const [attemptId, fromVersion, targetVersion, previousSlot, candidateSlot, databaseBackupPath, onlineDatabaseBackupPath, legacyJsonBackupPath, sourceDataFormat, state = "staged", preflightReportPath = "", sourceInstallPath = "", sourceDataRoot = ""] = process.argv.slice(prepareIndex + 1);
        const resolvedPreviousSlot = path.resolve(previousSlot);
        const resolvedCandidateSlot = path.resolve(candidateSlot);
        const resolvedBackupPath = databaseBackupPath ? path.resolve(databaseBackupPath) : "";
        if (!targetVersion || !versionMatchesSlot(targetVersion, resolvedCandidateSlot) || slotVersion(resolvedCandidateSlot).startsWith("legacy-")) throw new Error("候选版本槽目录必须与目标版本一致。");
        if (resolvedCandidateSlot === resolvedPreviousSlot) throw new Error("候选版本槽不能与上一稳定版本槽相同。");
        if (sourceInstallPath && resolvedCandidateSlot === path.resolve(sourceInstallPath)) throw new Error("候选版本槽不能覆盖来源安装目录。");
        if (!isWithin(VERSIONS_ROOT, resolvedCandidateSlot) || !isWithin(VERSIONS_ROOT, resolvedPreviousSlot)) throw new Error("版本槽必须位于当前安装根目录的 versions 目录下。");
        if (!fs.existsSync(candidateExecutable(resolvedPreviousSlot))) throw new Error("上一稳定版本槽不存在，不能准备更新。");
        if (!fs.existsSync(candidateExecutable(resolvedCandidateSlot))) throw new Error("候选版本槽不存在，不能准备更新。");
        if (state !== "maintenance" && sourceDataFormat !== "legacy-json" && (!resolvedBackupPath || !fs.existsSync(resolvedBackupPath))) throw new Error("经验证的回滚数据库备份不存在，不能准备更新。");
        fs.rmSync(failedCandidateMarker(resolvedCandidateSlot), { force: true });
        const preflight = preflightReportPath ? readJson(path.resolve(preflightReportPath), null) : null;
        const sourceProbe = preflight?.sourceBeforeMigration || preflight?.source || {};
        const candidateContractPath=path.join(resolvedCandidateSlot,'resources','update-data-contract.json');
        const targetDataContract=fs.existsSync(candidateContractPath)?contractModule().normalizeDataContract(readJson(candidateContractPath)):null;
        if(targetDataContract)contractModule().assertUpgradeCapability(targetDataContract,installedProtocol(ROOT),{dataSchemaCapability:installedSchemaVersion(ROOT)});
        writeJson(markerPath(), {
          layoutVersion: 1,
          attemptId,
          fromVersion,
          targetVersion,
          ...(targetDataContract?{targetDataContract}:{}),
          previousSlot: resolvedPreviousSlot,
          candidateSlot: resolvedCandidateSlot,
          databaseBackupPath: resolvedBackupPath,
          onlineDatabaseBackupPath: onlineDatabaseBackupPath ? path.resolve(onlineDatabaseBackupPath) : "",
          rawDatabaseArchivePath: resolvedBackupPath,
          legacyJsonBackupPath: legacyJsonBackupPath ? path.resolve(legacyJsonBackupPath) : "",
          preflightReportPath: preflightReportPath ? path.resolve(preflightReportPath) : "",
          sourceDataFormat,
          sourceManifest: {
            sourceAppVersion: fromVersion,
            sourceSchemaVersion: Number(sourceProbe.schemaVersion || 0),
            sourceAmountFormatVersion: sourceProbe.amountFormatVersion ?? null,
            moneyMigrationStatus: String(sourceProbe.moneyMigrationStatus || ''),
            ledgerGeneration: String(sourceProbe.ledgerGeneration || ''),
            sourceDataFormat,
            sourceInstallPath: sourceInstallPath ? path.resolve(sourceInstallPath) : "",
            databasePath: sourceDataRoot ? path.resolve(sourceDataRoot, "business-manager.sqlite") : "",
            onlineDatabaseBackupPath: onlineDatabaseBackupPath ? path.resolve(onlineDatabaseBackupPath) : "",
            rawDatabaseArchivePath: resolvedBackupPath,
            databaseQuickCheck: String(sourceProbe.quickCheck || "unknown"),
            pendingMigrationKeys: Array.isArray(sourceProbe.pendingMigrationKeys) ? sourceProbe.pendingMigrationKeys : []
          },
          state,
          createdAt: new Date().toISOString()
        });
        finish(process.stdout, { ok: true, prepared: true, attemptId, state }, 0);
        return;
      }
      const result = await launch();
      finish(process.stdout, result, result.ok || result.rolledBack ? 0 : 1);
    } catch (error) {
      showLauncherError(error);
      finish(process.stderr, { ok: false, message: error.message || String(error), restoreError: error.restoreError || "" }, 1);
    }
  })();
}

module.exports = {
  recoverCommittedUpdate,
  finishCommittedUpdate,
  isManagedVersionSlot,
  commitMoneyActivation,
  pipeName,
  restoreDatabase,
  restoreBusinessData,
  rollbackPending,
  stopCandidate,
  removeFailedCandidate,
  cleanupFailedCandidates,
  recordRollbackHistory,
  cleanupCommittedLayout,
  cleanupUpdateBackups,
  validateSlot,
  validatePendingLayout,
  recoverInvalidPending,
  maintenanceLockPath,
  acquireMaintenanceLock,
  transferMaintenanceLock,
  releaseMaintenanceLock,
  recoverStablePointer,
  discoverStableSource,
  writeSourceManifest,
  candidateExecutable,
  failedCandidateMarker,
  writeActiveInstall,
  readPending,
  readCurrent,
  observeProcessStability,
  validateCandidateReady,
  launch
};
