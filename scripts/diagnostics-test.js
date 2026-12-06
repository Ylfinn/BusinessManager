const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createDiagnostics, LOG_FORMAT_VERSION, sanitize } = require("../src/diagnostics");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-diagnostics-"));

try {
  const legacyLogDir = path.join(tempRoot, "logs");
  fs.mkdirSync(legacyLogDir, { recursive: true });
  fs.writeFileSync(path.join(legacyLogDir, "business-manager.jsonl"), "legacy raw customer SECRET CUSTOMER\n", "utf8");
  const sanitized = sanitize({
    password: "password-value-must-not-leak",
    apiKey: "api-key-value-must-not-leak",
    nested: { recoveryCode: "recovery-value-must-not-leak" },
    payload: { customerName: "business-name-must-not-leak" },
    harmless: "visible"
  });
  assert.strictEqual(sanitized.password, "[REDACTED]");
  assert.strictEqual(sanitized.apiKey, "[REDACTED]");
  assert.strictEqual(sanitized.nested.recoveryCode, "[REDACTED]");
  assert.strictEqual(sanitized.payload, "[BUSINESS_DATA_REDACTED]");
  assert.strictEqual(sanitized.harmless, "visible");

  const diagnostics = createDiagnostics({
    userDataPath: tempRoot,
    appVersion: "9.8.7-test",
    sessionId: "diagnostic-test-session",
    maxBytes: 1400,
    maxFiles: 3
  });
  for (let index = 0; index < 40; index += 1) {
    diagnostics.write("info", "rotation-probe", {
      index,
      message: `probe-${index}-${"x".repeat(80)}`,
      token: "token-value-must-not-leak",
      data: { orderNo: "SO-PRIVATE-001" }
    });
  }
  assert(!fs.readFileSync(path.join(legacyLogDir, "business-manager.jsonl"), "utf8").includes("SECRET CUSTOMER"), "Legacy v1 logs must be purged on first v2 startup.");
  const error = new Error("Customer QUEEN BEAUTY, goods RAREGEN STW, order SO-PRIVATE-001 failed");
  error.code = "DIAGNOSTIC_TEST";
  error.status = 503;
  error.stack = `Error: Customer QUEEN BEAUTY order SO-PRIVATE-001 failed\n    at internal (${path.join(__dirname, "..", "src", "main.js")}:160:3)\n    at C:\\Users\\private-user\\secret-project\\app.js:1:1`;
  diagnostics.error("test-error", error, { privateKey: "private-key-value-must-not-leak" });
  diagnostics.error("test-error-repeat", error);

  const logFiles = fs.readdirSync(diagnostics.logDir).filter((name) => name.endsWith(".jsonl"));
  assert(logFiles.length >= 2 && logFiles.length <= 3, "logs should rotate within the configured file count");
  const combined = logFiles.map((name) => fs.readFileSync(path.join(diagnostics.logDir, name), "utf8")).join("\n");
  [
    "token-value-must-not-leak",
    "SO-PRIVATE-001",
    "QUEEN BEAUTY",
    "RAREGEN STW",
    "private-key-value-must-not-leak",
    "private-user",
    "Customer QUEEN BEAUTY"
  ].forEach((secret) => assert(!combined.includes(secret), `diagnostic logs leaked ${secret}`));
  assert(combined.includes("[REDACTED]"), "sensitive values should be visibly redacted");
  assert(combined.includes("[BUSINESS_DATA_REDACTED]"), "business payloads should be redacted");
  const errorRecords = diagnostics.readRecords().filter((record) => record.event.startsWith("test-error"));
  assert.strictEqual(errorRecords.length, 2);
  assert.strictEqual(errorRecords[0].formatVersion, LOG_FORMAT_VERSION);
  assert.strictEqual(errorRecords[0].details.error.code, "DIAGNOSTIC_TEST");
  assert.strictEqual(errorRecords[0].details.error.httpStatus, 503);
  assert.strictEqual(errorRecords[0].details.error.fingerprint, errorRecords[1].details.error.fingerprint, "The same session must group identical failures.");
  assert.deepStrictEqual(errorRecords[0].details.error.frames[0], { file: "src/main.js", line: 160, column: 3 });
  assert(!Object.hasOwn(errorRecords[0].details.error, "message") && !Object.hasOwn(errorRecords[0].details.error, "stack"));

  const exportPath = path.join(tempRoot, "diagnostics-export.json");
  const result = diagnostics.exportReport(exportPath, {
    electronVersion: "43.0.0",
    nodeVersion: "24.0.0",
    databaseHealth: {
      ok: true,
      engine: "native",
      schemaVersion: 7,
      tableCounts: { sales_order: 10 },
      rows: [{ orderNo: "SO-PRIVATE-EXPORT" }],
      appState: { customers: ["PRIVATE"] }
    }
  });
  assert.strictEqual(result.path, exportPath);
  const report = JSON.parse(fs.readFileSync(exportPath, "utf8"));
  assert.deepStrictEqual(Object.keys(report).sort(), ["databaseHealth", "exportedAt", "formatVersion", "logs", "reportType", "version"]);
  assert.strictEqual(report.formatVersion, 2);
  assert.strictEqual(report.databaseHealth.tableCounts.sales_order, 10);
  assert(!JSON.stringify(report).includes("SO-PRIVATE-EXPORT"), "diagnostic export must not include business rows");
  assert(!JSON.stringify(report).includes("QUEEN BEAUTY") && !JSON.stringify(report).includes("RAREGEN STW"), "Diagnostic exports must not contain error PII.");
  assert(!Object.prototype.hasOwnProperty.call(report.databaseHealth, "rows"));
  assert(!Object.prototype.hasOwnProperty.call(report.databaseHealth, "appState"));

  const preloadSource = fs.readFileSync(path.join(__dirname, "..", "src", "preload.js"), "utf8");
  const rendererSource = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "app.js"), "utf8");
  const mainSource = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
  assert(preloadSource.includes("app:export-diagnostics"));
  assert(preloadSource.includes("app:renderer-diagnostic"));
  assert(rendererSource.includes('window.addEventListener("error"'));
  assert(rendererSource.includes('window.addEventListener("unhandledrejection"'));
  assert(mainSource.includes('diagnostics.write("error", "database-health-failed"'), "Unhealthy database checks must be recorded.");
  assert(mainSource.includes('runOperationalTask("cloud", "initialize"'), "Cloud service startup failures must be recorded.");
  assert(mainSource.includes('runOperationalTask("cloud", "manual-backup"'), "Manual cloud failures must be recorded.");
  assert(mainSource.includes('runOperationalTask("update", "background-check"'), "Background update failures must be recorded.");
  assert(mainSource.includes('runOperationalTask("update", "download"'), "Manual update failures must be recorded.");

  console.log("DIAGNOSTICS_TEST_PASS");
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
