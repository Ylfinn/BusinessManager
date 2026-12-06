const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const SESSION_MARKER_FILE = "application-session.json";

function markerPath(rootPath) {
  return path.join(String(rootPath || ""), SESSION_MARKER_FILE);
}

function readSessionMarker(rootPath) {
  const target = markerPath(rootPath);
  if (!fs.existsSync(target)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (_error) {
    return { status: "invalid", markerPath: target };
  }
}

function writeSessionMarker(rootPath, payload = {}) {
  const target = markerPath(rootPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  fs.renameSync(temporary, target);
  return { ...payload, markerPath: target };
}

function createSessionId() {
  return `${Date.now().toString(36)}-${crypto.randomBytes(8).toString("hex")}`;
}

function isUncleanSession(marker = null) {
  if (!marker) return false;
  return String(marker.status || "").toLowerCase() !== "clean";
}

function markSessionActive(rootPath, details = {}) {
  const now = new Date().toISOString();
  return writeSessionMarker(rootPath, {
    version: 1,
    sessionId: String(details.sessionId || createSessionId()),
    status: "active",
    startedAt: String(details.startedAt || now),
    updatedAt: now,
    pid: Number(details.pid || process.pid),
    appVersion: String(details.appVersion || ""),
    previousSessionId: String(details.previousSessionId || ""),
    recoveryBackupPath: String(details.recoveryBackupPath || "")
  });
}

function markSessionRecovering(rootPath, previous = {}, details = {}) {
  const now = new Date().toISOString();
  return writeSessionMarker(rootPath, {
    version: 1,
    sessionId: String(details.sessionId || createSessionId()),
    status: "recovering",
    startedAt: now,
    updatedAt: now,
    pid: Number(details.pid || process.pid),
    appVersion: String(details.appVersion || ""),
    previousSessionId: String(previous?.sessionId || ""),
    previousStatus: String(previous?.status || "unknown")
  });
}

function markSessionClean(rootPath, active = {}, details = {}) {
  const now = new Date().toISOString();
  return writeSessionMarker(rootPath, {
    version: 1,
    sessionId: String(active?.sessionId || details.sessionId || createSessionId()),
    status: "clean",
    startedAt: String(active?.startedAt || details.startedAt || now),
    updatedAt: now,
    closedAt: now,
    pid: Number(active?.pid || details.pid || process.pid),
    appVersion: String(active?.appVersion || details.appVersion || ""),
    closeReason: String(details.closeReason || "user"),
    recoveryBackupPath: String(active?.recoveryBackupPath || details.recoveryBackupPath || "")
  });
}

function markSessionFailed(rootPath, active = {}, details = {}) {
  const now = new Date().toISOString();
  return writeSessionMarker(rootPath, {
    version: 1,
    sessionId: String(active?.sessionId || details.sessionId || createSessionId()),
    status: "failed",
    startedAt: String(active?.startedAt || details.startedAt || now),
    updatedAt: now,
    failedAt: now,
    pid: Number(active?.pid || details.pid || process.pid),
    appVersion: String(active?.appVersion || details.appVersion || ""),
    phase: String(details.phase || "unknown"),
    errorCode: String(details.errorCode || ""),
    errorMessage: String(details.errorMessage || "").slice(0, 1000),
    recoveryBackupPath: String(active?.recoveryBackupPath || details.recoveryBackupPath || "")
  });
}

module.exports = {
  SESSION_MARKER_FILE,
  isUncleanSession,
  markSessionActive,
  markSessionClean,
  markSessionFailed,
  markSessionRecovering,
  markerPath,
  readSessionMarker,
  writeSessionMarker
};
