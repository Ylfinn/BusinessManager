const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { CloudDashboardSync, SYNC_MODULES } = require("../src/cloud-dashboard-sync");

async function run() {
  const { dashboardSyncSnapshotStatus } = await import("../cloud/worker/src/dashboard-query.js");
  let versionedRows = ["dashboardBootstrap", ...SYNC_MODULES].map((module) => ({ module, revision: 0, queryVersion: null }));
  let upgradeCalibrations = 0;
  const upgradedDesktopOptions = {
    cloudService: {
      enabled: () => true,
      secure: { accessToken: "upgrade-test-token" },
      request: async () => ({ lastLocalRevision: 0, syncedRevision: 0, ...dashboardSyncSnapshotStatus(versionedRows) }),
      dashboardRequest: async (requestPath, options) => {
        if (requestPath.endsWith("/sync/batch")) {
          upgradeCalibrations += 1;
          assert.equal(options.json.fullCalibration, true);
          assert.equal(options.json.baseRevision, 0);
          const snapshots = options.json.events[0].snapshots;
          versionedRows = Object.entries(snapshots).map(([module, data]) => ({ module, revision: 0, queryVersion: data.queryVersion }));
        }
        return { ok: true };
      }
    },
    queryDashboardRevision: async () => 0,
    queryDatabaseBootstrap: async () => ({ configs: [] }),
    queryDatabaseStats: async ({ module }) => ({ module, rows: [], total: 0, page: 1, pageSize: 200, pageCount: 1, summary: {} }),
    queryDatabaseList: async ({ module }) => ({ module, rows: [], total: 0, page: 1, pageSize: 200, pageCount: 1, summary: {} }),
    outboxPending: async () => [], outboxMarkSent: async () => {}, outboxRecordFailure: async () => {}
  };
  const upgradedDesktop = new CloudDashboardSync(upgradedDesktopOptions);
  await upgradedDesktop.flush();
  await upgradedDesktop.flush();
  await new CloudDashboardSync(upgradedDesktopOptions).flush();
  assert.equal(upgradeCalibrations, 1, "A desktop upgrade must refresh obsolete fields once, even at identical revisions, without recalibrating on every restart.");
  assert.deepEqual(dashboardSyncSnapshotStatus(versionedRows).obsoleteSnapshots, []);
  const pending = [
    { id: 1, revision: 1, eventType: "projection-invalidate", attemptCount: 0 },
    { id: 2, revision: 2, eventType: "projection-invalidate", attemptCount: 0 }
  ];
  const sent = [];
  const calls = [];
  let statusReads = 0;
  const sync = new CloudDashboardSync({
    cloudService: {
      enabled: () => true,
      secure: { accessToken: "token" },
      request: async (path) => {
        if (path.endsWith("/status")) { statusReads += 1; return { lastLocalRevision: 99, syncedRevision: 0, snapshots: [{ module: "inventorySituation" }] }; }
        throw new Error("Dashboard writes must use dashboardRequest.");
      },
      dashboardRequest: async (path, options) => { calls.push({ path, json: options.json }); return { ok: true }; }
    },
    queryDashboardRevision: async () => 2,
    queryDatabaseBootstrap: async () => ({ configs: [{ code: "company_name", value: "Demo" }], schemaVersion: 15 }),
    queryDatabaseStats: async ({ module, page, pageSize }) => ({ module, rows: [{ module }], total: 1, page, pageSize, pageCount: 1, summary: {} }),
    queryDatabaseList: async ({ module, page, pageSize }) => ({ module, rows: [{ module }], total: 1, page, pageSize, pageCount: 1, summary: {} }),
    outboxPending: async () => pending,
    outboxMarkSent: async (ids) => { sent.push(...ids); },
    outboxRecordFailure: async () => { throw new Error("not expected"); }
  });
  await sync.flush();
  const syncCall = calls.find((call) => call.path.endsWith("/sync/batch"))?.json;
  assert(syncCall, "A sync batch request should be issued.");
  assert.equal(syncCall.events.length, 2);
  assert.deepEqual(syncCall.events[0].snapshots, {});
  assert.equal(syncCall.events[1].snapshots.dashboardBootstrap.companyName, "Demo");
  assert.equal(syncCall.baseRevision, 0);
  assert.deepEqual(sent, [1, 2]);
  assert.equal(statusReads, 1);
  assert(calls.some((call) => call.path.endsWith("/heartbeat")), "Heartbeat must use a signed Dashboard request.");
  assert.equal(sync.heartbeatIntervalMs, 15 * 60 * 1000, "Dashboard heartbeat must default to fifteen minutes to protect the D1 Free write budget.");

  let initialStatusReads = 0;
  let initialSyncCalls = 0;
  let initialPayload = null;
  const initial = new CloudDashboardSync({
    cloudService: {
      enabled: () => true,
      secure: { accessToken: "token" },
      request: async (path) => {
        if (path.endsWith("/status")) { initialStatusReads += 1; return { lastLocalRevision: 42, syncedRevision: 0, snapshots: [] }; }
        throw new Error("Dashboard writes must use dashboardRequest.");
      },
      dashboardRequest: async (path, options) => {
        if (path.endsWith("/sync/batch")) { initialSyncCalls += 1; initialPayload = options.json; }
        return { ok: true };
      }
    },
    queryDashboardRevision: async () => 0,
    queryDatabaseBootstrap: async () => ({ configs: [] }),
    queryDatabaseStats: async ({ module }) => ({ module, rows: [], total: 0, page: 1, pageSize: 200, pageCount: 1, summary: {} }),
    queryDatabaseList: async ({ module }) => ({ module, rows: [], total: 0, page: 1, pageSize: 200, pageCount: 1, summary: {} }),
    outboxPending: async () => [], outboxMarkSent: async () => {}, outboxRecordFailure: async () => {}
  });
  await initial.flush();
  await initial.flush();
  assert.equal(initialStatusReads, 1);
  assert.equal(initialSyncCalls, 1);
  assert.equal(initialPayload.fullCalibration, true, "A missing mirror must start with full calibration, not a delta event.");
  assert.equal(initialPayload.baseRevision, 0, "Initial calibration must use the remote synced revision even when heartbeat reports a newer local revision.");

  let recorded = null;
  const failed = new CloudDashboardSync({
    cloudService: {
      enabled: () => true,
      secure: { accessToken: "token" },
      request: async () => { throw new Error("offline"); },
      dashboardRequest: async () => { throw new Error("offline"); }
    },
    outboxPending: async () => [{ id: 3, revision: 3, eventType: "projection-invalidate", attemptCount: 1 }],
    outboxMarkSent: async () => {},
    outboxRecordFailure: async (...args) => { recorded = args; }
  });
  await failed.flush();
  assert.equal(recorded[0], 3);
  assert(recorded[2] >= 1000 && recorded[2] <= 300000);

  let calibrationPayload = null;
  let calibrationSent = [];
  let gapStatusReads = 0;
  const gap = new CloudDashboardSync({
    cloudService: {
      enabled: () => true,
      secure: { accessToken: "token" },
      request: async (path) => {
        if (!path.endsWith("/status")) throw new Error("Dashboard writes must use dashboardRequest.");
        gapStatusReads += 1;
        return { lastLocalRevision: 100, syncedRevision: gapStatusReads === 1 ? 3 : 2, snapshots: [{ module: "inventorySituation" }] };
      },
      dashboardRequest: async (path, options) => {
        if (path.endsWith("/heartbeat")) return { ok: true };
        if (path.endsWith("/sync/batch")) {
          if (options.json?.fullCalibration) { calibrationPayload = options.json; return { ok: true }; }
          const error = new Error("版本缺口"); error.code = "DASHBOARD_SYNC_GAP"; throw error;
        }
        throw new Error(`Unexpected Dashboard path: ${path}`);
      }
    },
    queryDashboardRevision: async () => 4,
    queryDatabaseBootstrap: async () => ({ configs: [{ code: "company_name", value: "Demo" }] }),
    queryDatabaseStats: async ({ module }) => ({ module, rows: [], total: 0, page: 1, pageSize: 200, pageCount: 1, summary: {} }),
    queryDatabaseList: async ({ module }) => ({ module, rows: [], total: 0, page: 1, pageSize: 200, pageCount: 1, summary: {} }),
    outboxPending: async () => [{ id: 9, revision: 4, eventType: "projection-invalidate", attemptCount: 0 }],
    outboxMarkSent: async (ids) => { calibrationSent = ids; },
    outboxRecordFailure: async () => { throw new Error("calibration should recover"); }
  });
  await gap.flush();
  assert.equal(calibrationPayload.fullCalibration, true);
  assert.equal(calibrationPayload.events[0].revision, 4);
  assert.equal(calibrationPayload.baseRevision, 2, "Gap calibration must fetch and use the latest remote synced revision.");
  assert.equal(gapStatusReads, 2);
  assert.deepEqual(calibrationSent, [9]);

  let partialSnapshots = null;
  const partial = new CloudDashboardSync({
    cloudService: {
      enabled: () => true,
      secure: { accessToken: "token" },
      request: async (path) => {
        if (path.endsWith("/status")) return { lastLocalRevision: 88, syncedRevision: 0, snapshots: [] };
        throw new Error("Dashboard writes must use dashboardRequest.");
      },
      dashboardRequest: async (path, options) => {
        if (path.endsWith("/sync/batch")) { partialSnapshots = options.json.events[0].snapshots; return { ok: true }; }
        return { ok: true };
      }
    },
    queryDashboardRevision: async () => 0,
    queryDatabaseBootstrap: async () => ({ configs: [] }),
    queryDatabaseStats: async ({ module }) => {
      if (module === "financeAnnualSummary") throw new Error("optional module unavailable");
      return { module, rows: [], total: 0, page: 1, pageSize: 200, pageCount: 1, summary: {} };
    },
    queryDatabaseList: async ({ module }) => {
      if (module === "financeAnnualSummary") throw new Error("optional module unavailable");
      return { module, rows: [], total: 0, page: 1, pageSize: 200, pageCount: 1, summary: {} };
    },
    outboxPending: async () => [], outboxMarkSent: async () => {}, outboxRecordFailure: async () => {}
  });
  await partial.flush();
  assert(partialSnapshots?.financeAnnualSummary?.source === "unavailable", "One unavailable module must not block the initial mirror batch.");

  let repairedPayload = null;
  const repaired = new CloudDashboardSync({
    cloudService: {
      enabled: () => true,
      secure: { accessToken: "token" },
      request: async () => ({ lastLocalRevision: 4, syncedRevision: 2, snapshots: [{ module: "inventorySituation", revision: 2 }] }),
      dashboardRequest: async (requestPath, options) => {
        if (requestPath.endsWith("/sync/batch")) repairedPayload = options.json;
        return { ok: true };
      }
    },
    queryDashboardRevision: async () => 4,
    queryDatabaseBootstrap: async () => ({ configs: [] }),
    queryDatabaseStats: async ({ module }) => ({ module, rows: [], total: 0, page: 1, pageSize: 200, pageCount: 1, summary: {} }),
    queryDatabaseList: async ({ module }) => ({ module, rows: [], total: 0, page: 1, pageSize: 200, pageCount: 1, summary: {} }),
    outboxPending: async () => [], outboxMarkSent: async () => {}, outboxRecordFailure: async () => {}
  });
  await repaired.flush();
  assert.equal(repairedPayload?.fullCalibration, true, "A local revision ahead of an existing mirror must repair old lost-outbox state at startup.");
  assert.equal(repairedPayload?.baseRevision, 2);
  assert.equal(repairedPayload?.events?.[0]?.revision, 4);

  const changingRevisions = [1, 2, 2, 2];
  const stable = new CloudDashboardSync({
    cloudService: { enabled: () => true, secure: { accessToken: "token" } },
    queryDashboardRevision: async () => changingRevisions.shift(),
    queryDatabaseBootstrap: async () => ({ configs: [] }),
    queryDatabaseStats: async ({ module }) => ({ module, rows: [], total: 0, page: 1, pageSize: 200, pageCount: 1, summary: {} }),
    queryDatabaseList: async ({ module }) => ({ module, rows: [], total: 0, page: 1, pageSize: 200, pageCount: 1, summary: {} }),
    outboxPending: async () => []
  });
  const stableSnapshot = await stable.snapshotModules();
  assert.equal(stableSnapshot.revision, 2);
  assert.equal(stableSnapshot.attempts, 2, "Snapshot collection must retry when the SQLite business revision changes mid-read.");

  const largeRows = Array.from({ length: 200 }, (_, index) => ({ index, value: "x".repeat(1000) }));
  const bounded = new CloudDashboardSync({
    cloudService: { enabled: () => true, secure: { accessToken: "token" } },
    queryDashboardRevision: async () => 9,
    queryDatabaseBootstrap: async () => ({ configs: [] }),
    queryDatabaseStats: async ({ module }) => ({ module, rows: largeRows, total: 1000, page: 1, pageSize: 200, pageCount: 1, summary: {} }),
    queryDatabaseList: async ({ module }) => ({ module, rows: largeRows, total: 1000, page: 1, pageSize: 200, pageCount: 1, summary: {} }),
    outboxPending: async () => []
  });
  const boundedSnapshot = await bounded.snapshotModules();
  assert(SYNC_MODULES.every((module) => Object.prototype.hasOwnProperty.call(boundedSnapshot.snapshots, module)),
    "Byte limiting must preserve an explicit snapshot entry for every Dashboard module.");
  assert(Buffer.byteLength(JSON.stringify(boundedSnapshot.snapshots), "utf8") <= 1450 * 1024,
    "The complete snapshot must stay inside the signed-request safety budget.");
  for (const module of SYNC_MODULES) {
    assert.equal(boundedSnapshot.snapshots[module].availableTotal, 1000);
    assert.equal(boundedSnapshot.snapshots[module].truncated, true, `${module} must disclose that only a bounded row subset is mirrored.`);
  }

  const mainSource = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
  assert(mainSource.includes("cloudDashboardRuntimeFingerprint") && mainSource.includes("stopCloudDashboardRuntime")
    && mainSource.includes("accountId, liveToken, tunnelToken"),
  "The desktop must restart Dashboard runtime components when the account or tunnel credentials change.");
  console.log("CLOUD_DASHBOARD_SYNC_TEST_PASS");
}

run().catch((error) => { console.error(error.stack || error); process.exit(1); });
