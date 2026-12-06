const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5;
const LOG_FILE_NAME = "business-manager.jsonl";
const LOG_FORMAT_VERSION = 2;
const LOG_FORMAT_MARKER = ".diagnostics-format-v2";
const SENSITIVE_KEY = /(?:password|passwd|pwd|token|secret|recovery|api[_-]?key|private[_-]?key|authorization|cookie|credential|answer|device[_-]?key)/i;
const BUSINESS_PAYLOAD_KEY = /^(?:payload|body|state|data|rows|items|orders|returns|customers|goods|salesReps|inventoryMoves|auditLog|financialAdjustments)$/i;
const BUSINESS_IDENTITY_KEY = /^(?:customer|customerName|goodsName|productName|orderNo|returnNo|sampleNo|businessNo|companyName|message|source|stack)$/i;
const SAFE_ERROR_NAMES = new Set([
  "Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "URIError", "EvalError",
  "AggregateError", "AbortError", "SystemError", "NonErrorRejection"
]);

function cleanString(value, maxLength = 4000) {
  return String(value ?? "")
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/([?&](?:token|secret|password|api[_-]?key)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/\b[A-Za-z]:\\Users\\[^\\\r\n]+/gi, "<user-home>")
    .replace(/\/(?:Users|home)\/[^/\r\n]+/g, "<user-home>")
    .slice(0, maxLength);
}

function safeErrorName(value, isError) {
  const name = String(value || (isError ? "Error" : "NonErrorRejection"));
  return SAFE_ERROR_NAMES.has(name) ? name : (isError ? "Error" : "NonErrorRejection");
}

function safeErrorCode(value, fallback = "UNCLASSIFIED_ERROR") {
  const code = String(value || "").trim().toUpperCase();
  return /^[A-Z][A-Z0-9_]{1,127}$/.test(code) ? code : fallback;
}

function projectStackFrames(stack, projectRoot = path.resolve(__dirname, "..")) {
  const root = path.resolve(projectRoot).replaceAll("\\", "/");
  const rootLower = root.toLowerCase();
  const frames = [];
  for (const line of String(stack || "").split(/\r?\n/).slice(1)) {
    const match = line.match(/(?:\(|\s)([^()]+):(\d+):(\d+)\)?\s*$/);
    if (!match) continue;
    let file = match[1].trim().replace(/^file:\/\/\//i, "").replaceAll("\\", "/");
    try { file = decodeURIComponent(file); } catch (_error) {}
    const fileLower = file.toLowerCase();
    if (fileLower !== rootLower && !fileLower.startsWith(`${rootLower}/`)) continue;
    const relative = file.slice(root.length).replace(/^\/+/, "");
    if (!relative || relative.includes("..")) continue;
    frames.push({
      file: relative.slice(0, 260),
      line: Math.max(0, Math.min(10_000_000, Number(match[2]) || 0)),
      column: Math.max(0, Math.min(10_000_000, Number(match[3]) || 0))
    });
    if (frames.length >= 12) break;
  }
  return frames;
}

function safeError(error, options = {}) {
  const isError = error instanceof Error;
  const source = error && typeof error === "object" ? error : {};
  const hmacKey = options.hmacKey || crypto.randomBytes(32);
  const fingerprintMaterial = isError || (error && typeof error === "object")
    ? [source.name, source.code, source.status, source.statusCode, source.message, source.source, source.stack].map((value) => String(value ?? "")).join("\0")
    : String(error ?? "");
  const status = Number(source.status || source.statusCode || 0);
  const result = {
    name: safeErrorName(source.name, isError),
    code: safeErrorCode(source.code, isError ? "UNCLASSIFIED_ERROR" : "NON_ERROR_REJECTION"),
    fingerprint: crypto.createHmac("sha256", hmacKey).update(fingerprintMaterial).digest("hex").slice(0, 32),
    frames: projectStackFrames(source.stack, options.projectRoot)
  };
  if (Number.isInteger(status) && status >= 100 && status <= 599) result.httpStatus = status;
  return result;
}

function sanitize(value, key = "", seen = new WeakSet(), depth = 0, options = {}) {
  if (SENSITIVE_KEY.test(String(key))) return "[REDACTED]";
  if (BUSINESS_PAYLOAD_KEY.test(String(key))) return "[BUSINESS_DATA_REDACTED]";
  if (BUSINESS_IDENTITY_KEY.test(String(key))) return "[BUSINESS_DATA_REDACTED]";
  if (value === null || value === undefined) return value ?? null;
  if (value instanceof Error) return safeError(value, options);
  if (["string", "number", "boolean"].includes(typeof value)) {
    return typeof value === "string" ? cleanString(value) : value;
  }
  if (typeof value !== "object") return cleanString(value);
  if (depth >= 6) return "[MAX_DEPTH]";
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.slice(0, 40).map((item) => sanitize(item, "", seen, depth + 1, options));
  }
  const output = {};
  Object.entries(value).slice(0, 80).forEach(([entryKey, entryValue]) => {
    output[cleanString(entryKey, 128)] = sanitize(entryValue, entryKey, seen, depth + 1, options);
  });
  return output;
}

function rotatedLogPath(logDir, index) {
  return index === 0
    ? path.join(logDir, LOG_FILE_NAME)
    : path.join(logDir, `business-manager.${index}.jsonl`);
}

function rotateLogs(logDir, maxFiles) {
  const oldest = rotatedLogPath(logDir, maxFiles - 1);
  if (fs.existsSync(oldest)) fs.rmSync(oldest, { force: true });
  for (let index = maxFiles - 2; index >= 0; index -= 1) {
    const source = rotatedLogPath(logDir, index);
    if (!fs.existsSync(source)) continue;
    fs.renameSync(source, rotatedLogPath(logDir, index + 1));
  }
}

function initializeDiagnosticFormat(logDir) {
  fs.mkdirSync(logDir, { recursive: true });
  const markerPath = path.join(logDir, LOG_FORMAT_MARKER);
  let current = "";
  try { current = fs.readFileSync(markerPath, "utf8").trim(); } catch (_error) {}
  if (current !== String(LOG_FORMAT_VERSION)) {
    for (const name of fs.readdirSync(logDir)) {
      if (/^business-manager(?:\.\d+)?\.jsonl$/.test(name)) fs.rmSync(path.join(logDir, name), { force: true });
    }
    fs.writeFileSync(markerPath, `${LOG_FORMAT_VERSION}\n`, { encoding: "utf8", mode: 0o600 });
  }
}

function databaseHealthSummary(health = {}) {
  return sanitize({
    ok: health.ok === true,
    engine: health.engine || "",
    schemaVersion: health.schemaVersion || 0,
    relationalAuthoritative: health.relationalAuthoritative === true,
    foreignKeyViolationCount: Number(health.foreignKeyViolationCount || 0),
    missingIndexes: Array.isArray(health.missingIndexes) ? health.missingIndexes.slice(0, 100) : [],
    tableCounts: health.tableCounts && typeof health.tableCounts === "object" ? health.tableCounts : {},
    issueCount: Array.isArray(health.issues) ? health.issues.length : 0
  });
}

function createDiagnostics(options = {}) {
  const logDir = path.join(String(options.userDataPath || ""), "logs");
  const maxBytes = Math.max(1024, Number(options.maxBytes || DEFAULT_MAX_BYTES));
  const maxFiles = Math.max(1, Math.min(20, Number(options.maxFiles || DEFAULT_MAX_FILES)));
  const appVersion = cleanString(options.appVersion || "unknown", 128);
  const sessionId = cleanString(options.sessionId || crypto.randomUUID(), 128);
  const fingerprintKey = crypto.randomBytes(32);
  const projectRoot = path.resolve(options.projectRoot || path.join(__dirname, ".."));
  const now = typeof options.now === "function" ? options.now : () => new Date();
  initializeDiagnosticFormat(logDir);

  function write(level, event, details = {}) {
    try {
      const record = {
        formatVersion: LOG_FORMAT_VERSION,
        timestamp: now().toISOString(),
        level: ["debug", "info", "warn", "error"].includes(level) ? level : "info",
        event: cleanString(event || "unknown", 160),
        appVersion,
        sessionId,
        details: sanitize(details, "", new WeakSet(), 0, { hmacKey: fingerprintKey, projectRoot })
      };
      let line = `${JSON.stringify(record)}\n`;
      if (Buffer.byteLength(line, "utf8") > Math.min(maxBytes, 256 * 1024)) {
        record.details = { truncated: true, reason: "diagnostic-record-too-large" };
        line = `${JSON.stringify(record)}\n`;
      }
      const activePath = rotatedLogPath(logDir, 0);
      const currentSize = fs.existsSync(activePath) ? fs.statSync(activePath).size : 0;
      if (currentSize > 0 && currentSize + Buffer.byteLength(line, "utf8") > maxBytes) rotateLogs(logDir, maxFiles);
      fs.appendFileSync(activePath, line, { encoding: "utf8", mode: 0o600 });
      return record;
    } catch (_error) {
      return null;
    }
  }

  function error(event, value, context = {}) {
    return write("error", event, { error: safeError(value, { hmacKey: fingerprintKey, projectRoot }), context });
  }

  function readRecords() {
    const records = [];
    for (let index = maxFiles - 1; index >= 0; index -= 1) {
      const filePath = rotatedLogPath(logDir, index);
      if (!fs.existsSync(filePath)) continue;
      const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean);
      lines.forEach((line) => {
        try {
          const record = JSON.parse(line);
          if (record?.formatVersion === LOG_FORMAT_VERSION) records.push(sanitize(record, "", new WeakSet(), 0, { hmacKey: fingerprintKey, projectRoot }));
        } catch (_error) { /* ignore partial crash records */ }
      });
    }
    return records;
  }

  function exportReport(filePath, options = {}) {
    const report = {
      formatVersion: LOG_FORMAT_VERSION,
      exportedAt: now().toISOString(),
      reportType: "technical-diagnostics",
      version: {
        app: appVersion,
        electron: cleanString(options.electronVersion || "", 128),
        node: cleanString(options.nodeVersion || "", 128)
      },
      databaseHealth: databaseHealthSummary(options.databaseHealth || {}),
      logs: readRecords()
    };
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(report, null, 2), { encoding: "utf8", mode: 0o600 });
    return { path: filePath, recordCount: report.logs.length };
  }

  return {
    logDir,
    logPath: rotatedLogPath(logDir, 0),
    sessionId,
    write,
    error,
    readRecords,
    exportReport
  };
}

module.exports = {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_FILES,
  LOG_FORMAT_VERSION,
  createDiagnostics,
  databaseHealthSummary,
  projectStackFrames,
  sanitize,
  safeError
};
