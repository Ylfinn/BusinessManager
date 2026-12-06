const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const http = require("node:http");
const { EventEmitter } = require("node:events");
const project = path.resolve(process.env.REMEDIATION_SOURCE_ROOT || path.join(__dirname, ".."));
const load = (file) => require(path.join(project, file));
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-remediation-lifecycle-"));
const results = [];
async function check(id, name, fn) {
  try { await fn(); results.push({ id, name, passed: true }); }
  catch (error) { results.push({ id, name, passed: false, error: error.stack }); process.exitCode = 1; }
}
async function main() {
  await check("CLOUD-01", "signed legacy UTC license remains valid in each local time zone", () => {
    const { createCloudService } = load("src/cloud-service.js");
    const key = crypto.generateKeyPairSync("ed25519");
    const service = createCloudService({ userDataPath: path.join(runRoot, "cloud"), config: { cloud: { required: false, licenseSigningKeyId: "test", licenseSigningPublicJwk: key.publicKey.export({ format: "jwk" }) } } });
    const NativeDate = Date, initialTz = process.env.TZ;
    try {
      for (const tz of ["UTC", "Asia/Shanghai", "Africa/Lagos"]) {
        process.env.TZ = tz;
        const now = NativeDate.parse("2026-10-01T07:30:00Z");
        global.Date = class extends NativeDate { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } };
        const payload = { installId: service.device.installId, sub: "fixture", exp: NativeDate.parse("2026-10-01T08:00:00Z") / 1000, offlineUntil: "2026-10-01T08:00:00Z", licenseExpiresAt: "2026-10-01 08:00:00", perpetual: false, status: "active" };
        const header = Buffer.from(JSON.stringify({ alg: "EdDSA", kid: "test" })).toString("base64url");
        const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
        const token = `${header}.${data}.${crypto.sign(null, Buffer.from(`${header}.${data}`), key.privateKey).toString("base64url")}`;
        service.secure = { account: { id: "fixture" }, entitlement: token };
        assert.equal(service.verifyEntitlement().valid, true, tz);
      }
    } finally { global.Date = NativeDate; if (initialTz === undefined) delete process.env.TZ; else process.env.TZ = initialTz; }
  });
  await check("CLOUD-06", "hanging response body times out and frees update operation", async () => {
    const { createUpdateService } = load("src/update-service.js");
    const server = http.createServer((_req, response) => { response.writeHead(200, { "Content-Type": "application/json" }); response.write('{"available":'); });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const updater = new EventEmitter(); updater.setFeedURL = () => {};
    const service = createUpdateService({ requestTimeoutMs: 100, app: { isPackaged: true, getVersion: () => "0.1.24" }, config: { updates: { enabled: true, feedUrl: "https://fixture.example/feed", metadataUrl: "https://fixture.example/latest", manifestPublicKeyJwk: {} } }, autoUpdater: updater,
      fetchImpl: (_url, options) => fetch(`http://127.0.0.1:${server.address().port}`, options) });
    service.initialize();
    let timer;
    try {
      const result = await Promise.race([service.check({ source: "background" }).catch((error) => error), new Promise((resolve) => { timer = setTimeout(() => resolve("HUNG"), 1500); })]);
      assert.notEqual(result, "HUNG");
      assert.notEqual(service.status().phase, "checking");
      const again = await service.check({ source: "background" }).catch((error) => error);
      assert.notEqual(again?.code, "UPDATE_OPERATION_BUSY");
    } finally { clearTimeout(timer); service.cancel(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  });
  await check("CLOUD-07", "daily backup marks and old callbacks are account and ledger scoped", async () => {
    const { createCloudBackupService } = load("src/cloud-backup.js");
    const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const source = path.join(runRoot, "backup-fixture.sqlite"); fs.writeFileSync(source, crypto.randomBytes(4096));
    const calls = []; let pause, generation = "first";
    const cloud = { secure: { account: { id: "A" } }, device: { installId: "fixture" }, enabled: () => true, status: () => ({ active: true }), hasFeature: () => true,
      request: async (url, options) => { const account = cloud.secure.account.id; calls.push({ account, url }); if (pause && url.endsWith("/complete")) await pause; return url.endsWith("/begin") ? { uploadId: crypto.randomUUID(), ledgerGeneration: options.json.ledgerGeneration } : { backup: { id: account } }; } };
    const backup = createCloudBackupService({ cloudService: cloud, getLedgerGeneration: () => generation, config: { cloud: { backupPublicJwk: rsa.publicKey.export({ format: "jwk" }), backupKeyId: "test" } }, userDataPath: path.join(runRoot, "backup"), createLocalBackup: async () => ({ path: source, identity: { ledgerGeneration: generation, amountFormatVersion: 1, revision: 0 } }), databaseHealthCheck: async () => ({ ok: true, schemaVersion: 16 }) });
    assert.equal((await backup.runDaily()).skipped, false);
    assert.equal((await backup.runDaily()).skipped, true);
    cloud.secure.account.id = "B";
    assert.equal((await backup.runDaily()).skipped, false);
    assert.ok(calls.some((call) => call.account === "B"));
    generation = "restored";
    assert.equal((await backup.runDaily()).skipped, false);
    let release;
    pause = new Promise((resolve) => { release = resolve; });
    const old = backup.runDaily("manual", { force: true }).catch((error) => error);
    while (!calls.at(-1)?.url.endsWith("/complete") || calls.filter((call) => call.url.endsWith("/complete")).length < 4) await new Promise((resolve) => setTimeout(resolve, 10));
    cloud.secure.account.id = "C"; backup.invalidateContext?.(); pause = null;
    await backup.runDaily(); release();
    assert.equal((await old).code, "CLOUD_BACKUP_CONTEXT_CHANGED");
    assert.equal(backup.status().lastBackupId, "C");
  });
  await check("CLOUD-03", "desktop synchronizer registers restore before full calibration and does not loop", async () => {
    const { CloudDashboardSync } = load("src/cloud-dashboard-sync.js");
    let generation = crypto.randomUUID(), revision = 100;
    let remote = { ledgerGeneration: crypto.randomUUID(), ledgerGenerationReady: true, syncedRevision: 200, lastLocalRevision: 200, snapshots: [] };
    const calls = [];
    const sync = new CloudDashboardSync({ cloudService: { enabled: () => true, secure: { account: { id: "fixture" }, accessToken: "fixture" }, request: async () => remote,
      dashboardRequest: async (pathname, options) => {
        const body = options.json; calls.push({ pathname, body });
        if (pathname.endsWith("/generation")) { assert.equal(body.previousGeneration, remote.ledgerGeneration); remote = { ledgerGeneration: body.ledgerGeneration, ledgerGenerationReady: false, syncedRevision: 0, snapshots: [] }; return remote; }
        assert.equal(body.ledgerGeneration, generation);
        if (pathname.endsWith("/sync/batch")) { assert.equal(body.baseRevision, 0); assert.equal(body.events[0].revision, revision); remote = { ...remote, syncedRevision: revision, ledgerGenerationReady: true, snapshots: Object.keys(body.events[0].snapshots).map((module) => ({ module })) }; }
        return { ok: true };
      } }, queryLedgerGeneration: async () => generation, queryDashboardRevision: async () => revision,
      queryDatabaseBootstrap: async () => ({ configs: [] }), queryDatabaseStats: async () => ({ rows: [], total: 0, page: 1, pageSize: 200, pageCount: 1, summary: {} }),
      queryDatabaseList: async () => ({ rows: [], total: 0, page: 1, pageSize: 200, pageCount: 1, summary: {} }),
      outboxPending: async () => [], outboxMarkSent: async () => {}, outboxRecordFailure: async () => {} });
    await sync.flush(); assert.equal(sync.status().state, "idle"); assert.equal(remote.syncedRevision, 100);
    await sync.flush(); assert.equal(calls.filter((call) => call.pathname.endsWith("/generation")).length, 1);
    assert.equal(calls.filter((call) => call.pathname.endsWith("/sync/batch")).length, 1);
    generation = crypto.randomUUID(); revision = 50;
    await sync.flush(); assert.equal(remote.syncedRevision, 50); assert.equal(remote.ledgerGeneration, generation);
  });
  await check("AI-GRANT", "temporary authorization is scoped, expiring, single use and role bounded", () => {
    const { createDataGrantStore, permissionPreview } = load("src/ai-data-grants.js");
    let now = 100;
    const grants = createDataGrantStore({ now: () => now, ttlMs: 100 });
    const subject = { user: 1, window: 2, generation: "a", provider: "primary", request: "request-1" };
    const issued = grants.issue(subject);
    assert.equal(grants.consume(issued.token, subject).provider, "primary");
    assert.throws(() => grants.consume(issued.token, subject), { code: "AI_DATA_GRANT_EXPIRED" });
    for (const field of Object.keys(subject)) {
      const grant = grants.issue(subject);
      assert.throws(() => grants.consume(grant.token, { ...subject, [field]: "changed" }), { code: "AI_DATA_GRANT_EXPIRED" });
    }
    const expired = grants.issue(subject); now = 201;
    assert.throws(() => grants.consume(expired.token, subject), { code: "AI_DATA_GRANT_EXPIRED" });
    assert.equal(permissionPreview({ requested: "detail", role: "summary", provider: "summary", admin: true, confirmDetail: true }).effective, "detail");
    assert.equal(permissionPreview({ requested: "detail", role: "summary", provider: "detail", confirmDetail: true }).effective, "summary");
    assert.equal(permissionPreview({ requested: "detail", role: "detail", provider: "summary", confirmDetail: true }).effective, "summary");
  });
}
main().catch((error) => { results.push({ id: "HARNESS", passed: false, error: error.stack }); process.exitCode = 1; }).finally(() => {
  fs.writeFileSync(path.join(runRoot, "results.json"), JSON.stringify({ project, results }, null, 2));
  for (const result of results) console.log(`${result.passed ? "PASS" : "FAIL"} ${result.id} ${result.name || ""}${result.passed ? "" : "\n" + result.error}`);
  console.log(`Evidence: ${runRoot}`);
});
