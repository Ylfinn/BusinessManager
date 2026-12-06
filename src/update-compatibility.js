const fs = require("fs");
const path = require("path");

const UPDATE_LAYOUT_VERSION = 1;
const CURRENT_SCHEMA_VERSION = 17;
const MAX_VERSION_SLOTS = 2;
const DEFAULT_BACKUP_RETENTION = 8;
const MAX_BACKUP_RETENTION = 32;
const SLOT_MARKER = ".business-manager-slot.json";
const RELEASE_VERSION = /^\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/;
const pathIdentity = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);

function text(value) {
  return String(value ?? "").trim();
}

function safeSegment(value, fallback = "unknown") {
  const normalized = text(value).replace(/[^a-z0-9._-]+/gi, "-").replace(/^-+|-+$/g, "");
  return normalized.slice(0, 80) || fallback;
}

function versionLabel(value) {
  const normalized = text(value).replace(/^v/i, "");
  return /^\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/.test(normalized)
    ? normalized
    : safeSegment(normalized, "legacy-unknown");
}

function updateRootFromInstallPath(installPath) {
  const resolved = path.resolve(text(installPath));
  const parent = path.dirname(resolved);
  if (path.basename(parent).toLowerCase() === "versions"
    && (RELEASE_VERSION.test(path.basename(resolved)) || /^legacy-unknown-[a-z0-9-]+$/i.test(path.basename(resolved)))) {
    const root = path.dirname(parent), version = path.basename(resolved);
    const marker = readJsonFile(path.join(resolved,SLOT_MARKER));
    const same = value => typeof value === "string" && path.isAbsolute(value) && pathIdentity(value) === pathIdentity(resolved);
    const current = readJsonFile(currentPointerPath(root)), pending = readJsonFile(pendingMarkerPath(root));
    const hasLauncher = fs.existsSync(launcherPath(root));
    const pointer = current && same(current.slot) && current.version === version && (current.layoutVersion === UPDATE_LAYOUT_VERSION || hasLauncher);
    const attempt = pending?.layoutVersion === UPDATE_LAYOUT_VERSION && validateUpdateLayout(root,pending).ok
      && ((same(pending.candidateSlot) && pending.targetVersion === version) || (same(pending.previousSlot) && pending.fromVersion === version));
    let active = false;
    if (hasLauncher) { try { active = same(fs.readFileSync(path.join(root,"active-install-path.txt"),"utf8").trim()); } catch {} }
    if (unlinkedPath(resolved) && (pointer || attempt || active || (marker?.product === "BusinessManager" && marker.layoutVersion === UPDATE_LAYOUT_VERSION && marker.version === version))) return root;
  }
  return resolved;
}

function unlinkedPath(value) {
  const absolute = path.resolve(value);
  let current = path.parse(absolute).root;
  for (const segment of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) return false;
  }
  return true;
}

function validSlotPath(root, slot) {
  const versions = path.join(path.resolve(root), "versions"), resolved = path.resolve(slot);
  return pathIdentity(path.dirname(resolved)) === pathIdentity(versions)
    && RELEASE_VERSION.test(path.basename(resolved)) && unlinkedPath(resolved)
    && (!fs.existsSync(resolved) || pathIdentity(fs.realpathSync(resolved)) === pathIdentity(resolved));
}

function markVersionSlot(root, slot, version) {
  if (!validSlotPath(root, slot) || path.basename(slot) !== versionLabel(version)
    || !fs.existsSync(path.join(slot, "BusinessManager.exe"))) throw new Error("版本槽身份或真实路径无效，不能登记清理标识。");
  writeJsonAtomic(path.join(slot, SLOT_MARKER), { product: "BusinessManager", layoutVersion: UPDATE_LAYOUT_VERSION, version: versionLabel(version) });
}

function copyLegacyInstallToSlot(sourcePath, slotPath, executableName = path.basename(process.execPath)) {
  const source=path.resolve(sourcePath),target=path.resolve(slotPath),root=path.dirname(path.dirname(target));
  if (!unlinkedPath(source) || !validSlotPath(root,target)) throw new Error("旧程序或版本槽路径无效，不能复制。");
  if (pathIdentity(source)===pathIdentity(target)) return target;
  if (fs.existsSync(target)) {
    const marker=readJsonFile(path.join(target,SLOT_MARKER));
    if (marker?.product==="BusinessManager" && marker.layoutVersion===UPDATE_LAYOUT_VERSION && marker.version===path.basename(target)
      && fs.existsSync(path.join(target,executableName))) return target;
    throw new Error("目标版本目录已存在但身份无法确认，已保留原目录，请先检查更新状态。");
  }
  fs.mkdirSync(path.dirname(target),{recursive:true});
  const temporary=`${target}.staging-${require("crypto").randomUUID()}`;
  fs.mkdirSync(temporary);
  try {
    // Copy entries, not source itself: a flat installation's version directory
    // is beneath source and fs.cp rejects copying a directory into itself.
    for(const entry of fs.readdirSync(source,{withFileTypes:true})) {
      if (["versions","launcher"].includes(entry.name.toLowerCase())) continue;
      fs.cpSync(path.join(source,entry.name),path.join(temporary,entry.name),{recursive:true,force:false,errorOnExist:true,
        filter: entryPath => {if(!unlinkedPath(entryPath))throw new Error("旧程序包含目录联接或符号链接，已停止复制。");return true;}});
    }
    if(!fs.existsSync(path.join(temporary,executableName)))throw new Error("旧版本槽校验失败：未找到业务程序可执行文件。");
    fs.renameSync(temporary,target);
    return target;
  } finally {if(fs.existsSync(temporary)&&unlinkedPath(temporary))fs.rmSync(temporary,{recursive:true,force:true});}
}

function versionSlotPath(updateRoot, version) {
  return path.join(path.resolve(updateRoot), "versions", versionLabel(version));
}

function pathInside(parent, target) {
  const parentPath = path.resolve(parent);
  const targetPath = path.resolve(target);
  return targetPath === parentPath || targetPath.startsWith(`${parentPath}${path.sep}`);
}

function validateUpdateLayout(updateRoot, value = {}) {
  const root = path.resolve(updateRoot);
  const versions = path.join(root, "versions");
  const candidateSlot = path.resolve(text(value.candidateSlot || ""));
  const previousSlot = path.resolve(text(value.previousSlot || ""));
  const sourceInstallPath = text(value.sourceInstallPath || value.sourceManifest?.sourceInstallPath)
    ? path.resolve(text(value.sourceInstallPath || value.sourceManifest?.sourceInstallPath)) : "";
  const targetVersion = versionLabel(value.targetVersion);
  const fail = (code, message) => ({ ok: false, code, message, root, versions, candidateSlot, previousSlot, sourceInstallPath, targetVersion });
  if (![root, candidateSlot, previousSlot, ...(sourceInstallPath ? [sourceInstallPath] : [])].every(unlinkedPath)) return fail("UPDATE_LINKED_PATH", "更新路径不能经过符号链接或目录联接。");
  if (!pathInside(versions, candidateSlot) || candidateSlot === versions) return fail("CANDIDATE_OUTSIDE_VERSIONS", "候选版本槽必须位于 versions 目录下。");
  if (!pathInside(versions, previousSlot) || previousSlot === versions) return fail("PREVIOUS_OUTSIDE_VERSIONS", "上一稳定版本槽必须位于 versions 目录下。");
  if (path.basename(candidateSlot) !== targetVersion) return fail("CANDIDATE_VERSION_MISMATCH", "候选版本槽目录与目标版本不一致。");
  if (candidateSlot === previousSlot) return fail("CANDIDATE_EQUALS_PREVIOUS", "候选版本槽不能与上一稳定版本槽相同。");
  if (sourceInstallPath && candidateSlot === sourceInstallPath) return fail("CANDIDATE_EQUALS_SOURCE", "候选版本槽不能覆盖来源安装目录。");
  return { ok: true, root, versions, candidateSlot, previousSlot, sourceInstallPath, targetVersion };
}

function launcherPath(updateRoot) {
  return path.join(path.resolve(updateRoot), "launcher", "BusinessManagerLauncher.exe");
}

function pendingMarkerPath(updateRoot) {
  return path.join(path.resolve(updateRoot), "pending-update.json");
}

function currentPointerPath(updateRoot) {
  return path.join(path.resolve(updateRoot), "current.json");
}

function updateBackupDirectory(userDataPath) {
  return path.join(path.resolve(userDataPath), "backups", "updates");
}

function readJsonFile(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (_error) {
    return fallback;
  }
}

function writeJsonAtomic(filePath, value) {
  const target = path.resolve(filePath);
  require('./shared/maintenance-journal').writeMetadataFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`);
  return target;
}

function readCurrentPointer(updateRoot) {
  const value = readJsonFile(currentPointerPath(updateRoot), null);
  if (!value || typeof value !== "object") return null;
  const slot = text(value.slot);
  const version = text(value.version);
  if (!slot || !version || !path.isAbsolute(slot)) return null;
  return {
    layoutVersion: Number(value.layoutVersion || UPDATE_LAYOUT_VERSION),
    version,
    slot,
    committedAt: text(value.committedAt),
    source: text(value.source || "launcher")
  };
}

function readPendingUpdate(updateRoot) {
  const value = readJsonFile(pendingMarkerPath(updateRoot), null);
  if (!value || typeof value !== "object") return null;
  const state = text(value.state);
  const allowed = new Set(["staged", "maintenance-required", "maintenance", "ready-to-boot", "booting", "healthy", "committed", "rollback-required", "rollback-in-progress", "rolled-back", "recovery-required"]);
  if (!allowed.has(state)) return null;
  const absolutePath = (value) => text(value) ? path.resolve(text(value)) : "";
  return {
    ...value,
    attemptId: safeSegment(value.attemptId, "unknown-attempt"),
    state,
    fromVersion: versionLabel(value.fromVersion),
    targetVersion: versionLabel(value.targetVersion),
    candidateSlot: absolutePath(value.candidateSlot),
    previousSlot: absolutePath(value.previousSlot),
    databaseBackupPath: absolutePath(value.databaseBackupPath),
    onlineDatabaseBackupPath: absolutePath(value.onlineDatabaseBackupPath),
    rawDatabaseArchivePath: absolutePath(value.rawDatabaseArchivePath),
    legacyJsonBackupPath: absolutePath(value.legacyJsonBackupPath)
  };
}

function writePendingUpdate(updateRoot, value) {
  const layout = validateUpdateLayout(updateRoot, value);
  if (!layout.ok) {
    const error = new Error(layout.message);
    error.code = layout.code;
    throw error;
  }
  const absolutePath = (entry) => text(entry) ? path.resolve(text(entry)) : "";
  const payload = {
    layoutVersion: UPDATE_LAYOUT_VERSION,
    ...value,
    attemptId: safeSegment(value.attemptId, "unknown-attempt"),
    state: text(value.state || "staged"),
    fromVersion: versionLabel(value.fromVersion),
    targetVersion: versionLabel(value.targetVersion),
    candidateSlot: absolutePath(value.candidateSlot),
    previousSlot: absolutePath(value.previousSlot),
    databaseBackupPath: absolutePath(value.databaseBackupPath),
    onlineDatabaseBackupPath: absolutePath(value.onlineDatabaseBackupPath),
    rawDatabaseArchivePath: absolutePath(value.rawDatabaseArchivePath),
    legacyJsonBackupPath: absolutePath(value.legacyJsonBackupPath),
    updatedAt: new Date().toISOString()
  };
  return writeJsonAtomic(pendingMarkerPath(updateRoot), payload);
}

function writeCurrentPointer(updateRoot, value) {
  const payload = {
    layoutVersion: UPDATE_LAYOUT_VERSION,
    version: versionLabel(value.version),
    slot: path.resolve(text(value.slot)),
    committedAt: text(value.committedAt) || new Date().toISOString(),
    source: text(value.source || "launcher")
  };
  if (!payload.slot || !fs.existsSync(payload.slot)) throw new Error("更新版本槽不存在，不能提交当前版本指针。");
  return writeJsonAtomic(currentPointerPath(updateRoot), payload);
}

function removePendingUpdate(updateRoot) {
  try { fs.rmSync(pendingMarkerPath(updateRoot), { force: true }); } catch (_error) {}
}

function detectJsonDataFormat({ sqlitePath = "", jsonPath = "" } = {}) {
  const hasSqlite = Boolean(sqlitePath && fs.existsSync(sqlitePath) && fs.statSync(sqlitePath).size > 0);
  const hasJson = Boolean(jsonPath && fs.existsSync(jsonPath) && fs.statSync(jsonPath).size > 0);
  if (hasSqlite && hasJson) return "mixed";
  if (hasSqlite) return "sqlite";
  if (hasJson) return "legacy-json";
  return "unknown";
}

function detectDatabaseSource({ appVersion = "", installPath = "", sqlitePath = "", jsonPath = "", schemaVersion = 0, quickCheck = "", pendingMigration = false, relationalAuthoritative = false, amountFormatVersion, moneyMigrationStatus = "", ledgerGeneration = "", pendingMigrationKeys = [], pendingRepairCounts = {} } = {}) {
  const sourceSchemaVersion = Number.isFinite(Number(schemaVersion)) ? Math.max(0, Number(schemaVersion)) : 0;
  const dataFormat = detectJsonDataFormat({ sqlitePath, jsonPath });
  const normalizedQuickCheck = text(quickCheck).toLowerCase();
  const version = versionLabel(appVersion || "legacy-unknown");
  let classification = "pass";
  const issues = [];
  const format = amountFormatVersion === undefined && sourceSchemaVersion <= CURRENT_SCHEMA_VERSION ? 1 : Number(amountFormatVersion);
  if (dataFormat === "unknown") {
    classification = "corrupt-database";
    issues.push("未找到可识别的 SQLite 或旧 JSON 业务数据。");
  }
  if (normalizedQuickCheck && normalizedQuickCheck !== "ok") {
    classification = "corrupt-database";
    issues.push(`SQLite quick_check 未通过：${quickCheck}`);
  }
  if (pendingMigration || moneyMigrationStatus === "candidate-review") {
    if(classification === "pass") classification = "manual-repair-required";
    issues.push("数据库存在尚未完成的迁移记录。");
  }
  if (!Number.isInteger(sourceSchemaVersion) || sourceSchemaVersion>19 || ![1,2].includes(format)
    || (format===2 && ![18,19].includes(sourceSchemaVersion)) || (format===1 && sourceSchemaVersion>17)) {
    if(classification!=="corrupt-database") classification="unsupported-data-format";
    issues.push("数据库结构与金额格式组合不受支持，不能猜测金额单位或降级读取。");
  }
  if (dataFormat !== "sqlite" || !relationalAuthoritative) {
    issues.push("数据库仍包含旧 JSON 或关系表尚未成为权威数据源。");
  }
  return {
    sourceAppVersion: version,
    sourceSchemaVersion,
    sourceAmountFormatVersion: Number.isInteger(format) ? format : null,
    moneyMigrationStatus: text(moneyMigrationStatus),
    ledgerGeneration: text(ledgerGeneration),
    pendingMigrationKeys: Array.isArray(pendingMigrationKeys) ? pendingMigrationKeys.map(text) : [],
    pendingRepairCounts: {...pendingRepairCounts},
    sourceDataFormat: dataFormat,
    sourceInstallPath: path.resolve(text(installPath || process.cwd())),
    databasePath: path.resolve(text(sqlitePath || "")),
    databaseQuickCheck: normalizedQuickCheck || "unknown",
    relationalAuthoritative: relationalAuthoritative === true,
    pendingMigration: pendingMigration === true,
    classification,
    issues
  };
}

function retentionCandidates(updateRoot, currentPointer, pending) {
  const versionsDirectory = path.join(path.resolve(updateRoot), "versions");
  if (!fs.existsSync(versionsDirectory)) return [];
  const entries = fs.readdirSync(versionsDirectory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ name: entry.name, path: path.join(versionsDirectory, entry.name) }))
    .sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
  const protectedPaths = new Set([
    path.resolve(currentPointer?.slot || ""),
    path.resolve(pending?.candidateSlot || ""),
    path.resolve(pending?.previousSlot || "")
  ]);
  return entries.filter((entry) => !protectedPaths.has(path.resolve(entry.path)));
}

function pruneVersionSlots(updateRoot, { currentPointer = readCurrentPointer(updateRoot), pending = readPendingUpdate(updateRoot), maxSlots = MAX_VERSION_SLOTS, protectedPaths: extraProtected = [] } = {}) {
  if (!unlinkedPath(updateRoot)
    || (fs.existsSync(currentPointerPath(updateRoot)) && !currentPointer)
    || (fs.existsSync(pendingMarkerPath(updateRoot)) && !pending)) return [];
  if (currentPointer && (currentPointer.layoutVersion && currentPointer.layoutVersion !== UPDATE_LAYOUT_VERSION
    || !currentPointer.version || path.basename(currentPointer.slot || "") !== versionLabel(currentPointer.version))) return [];
  if (pending && (!pending.candidateSlot || !pending.previousSlot || !validateUpdateLayout(updateRoot, pending).ok)) return [];
  const references = [currentPointer?.slot, pending?.candidateSlot, pending?.previousSlot].filter(Boolean);
  if (references.some(slot => !validSlotPath(updateRoot, slot))) return [];
  const protectedPaths = new Set([
    ...references, ...extraProtected, pending?.sourceManifest?.sourceInstallPath, path.dirname(process.execPath)
  ].filter(Boolean).map(pathIdentity));
  const versionsDirectory = path.join(path.resolve(updateRoot), "versions");
  if (!fs.existsSync(versionsDirectory)) return [];
  const entries = fs.readdirSync(versionsDirectory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && validSlotPath(updateRoot, path.join(versionsDirectory, entry.name)))
    .map((entry) => {
      const slotPath = path.join(versionsDirectory, entry.name);
      const stat = fs.statSync(slotPath);
      return { name: entry.name, path: slotPath, mtimeMs: stat.mtimeMs };
    })
    .filter(entry => {
      const marker = readJsonFile(path.join(entry.path, SLOT_MARKER));
      return marker?.product === "BusinessManager" && marker.layoutVersion === UPDATE_LAYOUT_VERSION && marker.version === entry.name
        && fs.existsSync(path.join(entry.path, "BusinessManager.exe")) && !fs.existsSync(path.join(entry.path, ".failed-update"));
    })
    .sort((left, right) => right.mtimeMs - left.mtimeMs);
  const keep = new Set(entries.slice(0, Math.max(1, Number(maxSlots) || MAX_VERSION_SLOTS)).map((entry) => path.resolve(entry.path)));
  const removed = [];
  for (const entry of entries) {
    const resolved = path.resolve(entry.path);
    if (protectedPaths.has(pathIdentity(resolved)) || keep.has(resolved) || !validSlotPath(updateRoot, resolved)) continue;
    try {
      if (require('./shared/maintenance-journal').removeManagedVersionSlot(updateRoot, resolved, [...protectedPaths])) removed.push(resolved);
    } catch { return removed; }
  }
  return removed;
}

function pruneUpdateBackups(userDataPath, { protectedPaths = [], retention = DEFAULT_BACKUP_RETENTION, maxBytes = 1024 * 1024 * 1024 } = {}) {
  const directory = updateBackupDirectory(userDataPath);
  if (!fs.existsSync(directory)) return [];
  const groupKey = (value) => path.basename(text(value))
    .replace(/(?:-preflight)?\.json$/i, "")
    .replace(/\.sqlite(?:-wal|-shm)?$/i, "")
    .replace(/-(?:online|raw|ready)$/i, "");
  const protectedSet = new Set((Array.isArray(protectedPaths) ? protectedPaths : [protectedPaths])
    .map(groupKey).filter(Boolean));
  const entries = fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /(?:\.sqlite(?:-wal|-shm)?|\.json|\.manifest)$/i.test(entry.name))
    .map((entry) => {
      const filePath = path.join(directory, entry.name);
      const stat = fs.statSync(filePath);
      return { path: filePath, group: groupKey(entry.name), size: stat.size, mtimeMs: stat.mtimeMs };
    })
    .sort((left, right) => right.mtimeMs - left.mtimeMs);
  const groups = [];
  for (const entry of entries) if (entry.group && !groups.includes(entry.group)) groups.push(entry.group);
  const keep = new Set(groups.slice(0, Math.min(MAX_BACKUP_RETENTION, Math.max(1, Number(retention) || DEFAULT_BACKUP_RETENTION))));
  for (const group of protectedSet) keep.add(group);
  const removed = [];
  for (const entry of entries) {
    if (keep.has(entry.group)) continue;
    const resolved = path.resolve(entry.path);
    fs.rmSync(resolved, { force: true });
    removed.push(resolved);
  }
  return removed;
}

module.exports = {
  SLOT_MARKER,
  markVersionSlot,
  copyLegacyInstallToSlot,
  UPDATE_LAYOUT_VERSION,
  CURRENT_SCHEMA_VERSION,
  MAX_VERSION_SLOTS,
  DEFAULT_BACKUP_RETENTION,
  safeSegment,
  versionLabel,
  updateRootFromInstallPath,
  versionSlotPath,
  validateUpdateLayout,
  launcherPath,
  pendingMarkerPath,
  currentPointerPath,
  updateBackupDirectory,
  readJsonFile,
  writeJsonAtomic,
  readCurrentPointer,
  readPendingUpdate,
  writePendingUpdate,
  writeCurrentPointer,
  removePendingUpdate,
  detectJsonDataFormat,
  detectDatabaseSource,
  retentionCandidates,
  pruneVersionSlots,
  pruneUpdateBackups
};
