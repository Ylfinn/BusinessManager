"use strict";

// Run the actual coordinator with memory-only filesystem and cloud adapters.
// These cases need no database engine, Worker, network, browser or real delete.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const vm = require("node:vm");
const { Readable, Writable } = require("node:stream");

const actualSourcePath = path.join(__dirname, "..", "src", "cloud-backup.js");
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

function fixture(source, sourcePath, failUpload) {
  const root = path.resolve("C:/synthetic-cloud-backup-cleanup-independent");
  const sourceBackup = path.join(root, "backup.sqlite");
  const files = new Map([[sourceBackup, Buffer.concat([Buffer.from("SQLite format 3\0"), crypto.randomBytes(8192)])]]);
  const calls = { health: 0, localBackup: 0, requests: [], removals: [], progress: [], logs: [] };
  const encryptionKeys = [];
  let failCleanup = true, uploadFailureRemaining = failUpload, day = "2026-11-07";
  const owned = (target) => {
    const resolved = path.resolve(String(target));
    assert(resolved === root || resolved.startsWith(root + path.sep), "Filesystem adapter cannot address an unowned path");
    return resolved;
  };
  const missing = (target) => Object.assign(new Error(`Missing in-memory file ${target}`), { code: "ENOENT" });
  const fakeFs = {
    mkdirSync(target) { owned(target); },
    existsSync(target) { return files.has(owned(target)); },
    statSync(target) { const bytes = files.get(owned(target)); if (!bytes) throw missing(target); return { size: bytes.length, isFile: () => true }; },
    readFileSync(target, encoding) { const bytes = files.get(owned(target)); if (!bytes) throw missing(target); return encoding ? bytes.toString(encoding) : Buffer.from(bytes); },
    writeFileSync(target, bytes) { files.set(owned(target), Buffer.isBuffer(bytes) ? Buffer.from(bytes) : Buffer.from(String(bytes))); },
    renameSync(from, to) { const bytes = files.get(owned(from)); assert(bytes); files.set(owned(to), bytes); files.delete(owned(from)); },
    rmSync(target) {
      const resolved = owned(target); calls.removals.push(resolved);
      if (resolved.endsWith(".sqlite.gz") && failCleanup) {
        failCleanup = false;
        throw Object.assign(new Error("INDEPENDENT_TEMP_CLEANUP_BUSY"), { code: "EBUSY" });
      }
      files.delete(resolved);
    },
    createReadStream(target) { const bytes = files.get(owned(target)); if (!bytes) throw missing(target); return Readable.from([Buffer.from(bytes)]); },
    createWriteStream(target) {
      const resolved = owned(target), chunks = [];
      return new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); },
        final(callback) { files.set(resolved, Buffer.concat(chunks)); callback(); } });
    },
    promises: { async open(target) {
      const bytes = files.get(owned(target)); if (!bytes) throw missing(target);
      return { async read(buffer, offset, length, position) {
        const bytesRead = Math.max(0, Math.min(length, bytes.length - position));
        bytes.copy(buffer, offset, position, position + bytesRead);
        return { bytesRead, buffer };
      }, async close() {} };
    } }
  };
  const fakeCrypto = Object.create(crypto);
  fakeCrypto.randomBytes = (count) => {
    const value = crypto.randomBytes(count);
    if (count === 32) encryptionKeys.push(value);
    return value;
  };
  const moduleRecord = { exports: {} };
  new vm.Script(source, { filename: sourcePath }).runInNewContext({
    Buffer, URL, AbortController, AbortSignal, setTimeout, clearTimeout,
    process: { pid: 9090, platform: process.platform, env: {} }, module: moduleRecord, exports: moduleRecord.exports,
    console: { log(...values) { calls.logs.push(values.map(String).join(" ")); },
      warn(...values) { calls.logs.push(values.map(String).join(" ")); }, error(...values) { calls.logs.push(values.map(String).join(" ")); } },
    fetch() { throw new Error("INDEPENDENT_REAL_NETWORK_BLOCKED"); },
    require(name) {
      if (name === "fs") return fakeFs;
      if (name === "crypto") return fakeCrypto;
      if (name === "./shared/local-time") return { localDateStamp: () => day };
      if (["path", "zlib", "stream", "stream/promises"].includes(name)) return require(name);
      throw new Error(`INDEPENDENT_UNEXPECTED_MODULE ${name}`);
    }
  }, { timeout: 2000 });
  const generation = "22222222-2222-4222-8222-222222222222";
  const publicKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ format: "jwk" });
  const cloud = {
    secure: { account: { id: "independent-account" } }, device: { installId: "independent-install" },
    enabled: () => true, status: () => ({ active: true, account: { id: "independent-account" } }), hasFeature: () => true,
    async request(route, options = {}) {
      calls.requests.push({ route, method: options.method || "GET" });
      if (route === "/v1/public/config") return { backupCapabilities: { maxOriginalBytes: 34359738368 } };
      if (route === "/v1/backups/begin") return { uploadId: "independent-upload", ledgerGeneration: generation };
      if (route.endsWith("/chunks/0")) return { ok: true };
      if (route.endsWith("/complete")) {
        if (uploadFailureRemaining) {
          uploadFailureRemaining = false;
          throw Object.assign(new Error("INDEPENDENT_UPLOAD_FAILURE"), { code: "INDEPENDENT_UPLOAD_FAILED" });
        }
        return { ok: true, backup: { id: "independent-committed-backup" } };
      }
      throw new Error(`INDEPENDENT_UNEXPECTED_REQUEST ${route}`);
    }
  };
  const options = { cloudService: cloud, userDataPath: root, appVersion: "9.9.9", getLedgerGeneration: () => generation,
    config: { cloud: { backupPublicJwk: publicKey, backupKeyId: "independent-key" } },
    databaseHealthCheck: async () => { calls.health += 1; return { ok: true, schemaVersion: 19 }; },
    createLocalBackup: async () => { calls.localBackup += 1; return { path: sourceBackup, identity: { ledgerGeneration: generation, amountFormatVersion: 1, revision: 0 } }; },
    onProgress: (event) => calls.progress.push({ phase: event.phase, percent: event.percent }) };
  return { calls, encryptionKeys, setDay: (value) => { day = value; },
    create: () => moduleRecord.exports.createCloudBackupService(options) };
}

async function observe(work) {
  try { return { success: true, value: await work() }; }
  catch (error) { return { success: false, code: error.code, message: error.message }; }
}

async function verifySource(sourcePath = actualSourcePath) {
  const before = fs.readFileSync(sourcePath), source = before.toString("utf8");
  const cases = [];
  function check(name, condition, observations) { cases.push({ name, passed: Boolean(condition), observations }); }
  for (const failUpload of [false, true]) {
    const state = fixture(source, sourcePath, failUpload), service = state.create();
    const first = await observe(() => service.runDaily("independent-first", { force: true }));
    const prefix = failUpload ? "upload-failed" : "upload-committed";
    check(`${prefix}: cleanup preserves primary outcome`, failUpload
      ? !first.success && first.code === "INDEPENDENT_UPLOAD_FAILED"
      : first.success && first.value?.backup?.id === "independent-committed-backup", first);
    check(`${prefix}: encryption key cleared after cleanup failure`, state.encryptionKeys.length === 1 && state.encryptionKeys[0].every((byte) => byte === 0),
      { keyCount: state.encryptionKeys.length, keysZeroed: state.encryptionKeys.every((key) => key.every((byte) => byte === 0)) });
    const firstHealth = state.calls.health, firstRequests = state.calls.requests.length;
    state.setDay("2026-11-08");
    const nextDay = await observe(() => service.runDaily("independent-next-day"));
    check(`${prefix}: next-day backup starts and completes`, nextDay.success && state.calls.health === firstHealth + 1 && state.calls.requests.length > firstRequests,
      { nextDay, healthBefore: firstHealth, healthAfter: state.calls.health, requestsBefore: firstRequests, requestsAfter: state.calls.requests.length });
    const healthBeforeForce = state.calls.health, requestsBeforeForce = state.calls.requests.length;
    const forced = await observe(() => service.runDaily("independent-force", { force: true }));
    check(`${prefix}: forced retry starts and completes`, forced.success && state.calls.health === healthBeforeForce + 1 && state.calls.requests.length > requestsBeforeForce,
      { forced, healthBefore: healthBeforeForce, healthAfter: state.calls.health });
    check(`${prefix}: all finished encryption keys cleared`, state.encryptionKeys.length === 3 && state.encryptionKeys.every((key) => key.every((byte) => byte === 0)),
      { keyCount: state.encryptionKeys.length, keysZeroed: state.encryptionKeys.every((key) => key.every((byte) => byte === 0)) });
  }
  const after = fs.readFileSync(sourcePath);
  assert.equal(sha256(after), sha256(before), "Coordinator source changed during independent probe");
  return { kind: "independent-cloud-backup-cleanup-regression", generatedAt: new Date().toISOString(),
    sourcePath: path.resolve(sourcePath), sourceSha256Before: sha256(before), sourceSha256After: sha256(after),
    sourceUnchanged: true, passed: cases.every((row) => row.passed), cases,
    filesystem: "in-memory", actualDeletionPerformed: false, actualLedgerUsed: false,
    actualWorkerStarted: false, actualNetworkPerformed: false, acceptanceEvidence: false };
}

module.exports = { verifySource };

if (require.main === module) {
  (async () => {
    const options = Object.fromEntries(process.argv.slice(2).map((arg) => {
      const match = /^--(source|output)=(.+)$/.exec(arg);
      assert(match, `Unknown option: ${arg}`);
      return [match[1], match[2]];
    }));
    const result = await verifySource(options.source ? path.resolve(options.source) : actualSourcePath);
    if (options.output) fs.writeFileSync(path.resolve(options.output), JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
    console.log(JSON.stringify({ kind: result.kind, sourceSha256: result.sourceSha256Before, passed: result.passed,
      cases: result.cases.map((row) => ({ name: row.name, passed: row.passed })) }));
    if (!result.passed) process.exitCode = 1;
    else console.log("CLOUD_BACKUP_CLEANUP_INDEPENDENT_TEST_PASS");
  })().catch((error) => { console.error(error.stack); process.exitCode = 1; });
}
