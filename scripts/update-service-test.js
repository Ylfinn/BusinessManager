const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { assertSignedReleaseContext, createUpdateService, compareVersions, releaseSignaturePayload, verifyReleaseSignature } = require("../src/update-service");
const {
  MAX_UPDATE_INSTALLER_BYTES,
  MAX_UPDATE_MANIFEST_BYTES,
  assertUpdateManifest,
  parseUpdateManifest
} = require("../src/release-manifest");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

class FakeUpdater extends EventEmitter {
  constructor({ updateInfo, downloadedFile, available = true } = {}) {
    super();
    this.feed = null;
    this.installed = false;
    this.updateInfo = updateInfo;
    this.downloadedFile = downloadedFile;
    this.available = available;
  }
  setFeedURL(value) { this.feed = value; }
  async checkForUpdates() {
    if (!this.available) this.emit("update-not-available", this.updateInfo || {});
    return { isUpdateAvailable: this.available, updateInfo: this.updateInfo || {} };
  }
  async downloadUpdate() {
    this.emit("download-progress", { percent: 55, transferred: 55, total: 100 });
    this.emit("update-downloaded", { ...(this.updateInfo || {}), downloadedFile: this.downloadedFile });
    return [this.downloadedFile];
  }
  quitAndInstall(...args) { this.installed = true; this.installArgs = args; }
}

class FakeCancellationToken {
  constructor() {
    this.cancelled = false;
    this.listeners = [];
  }
  cancel() {
    if (this.cancelled) return;
    this.cancelled = true;
    for (const listener of this.listeners.splice(0)) listener();
  }
  onCancel(listener) {
    if (this.cancelled) listener();
    else this.listeners.push(listener);
  }
}

(async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-update-test-"));
  const installerPath = path.join(tempRoot, "BusinessManager-Setup-2.0.0.exe");
  const installerBytes = Buffer.from("verified BusinessManager installer fixture", "utf8");
  fs.writeFileSync(installerPath, installerBytes);
  assert(compareVersions("1.2.0", "1.1.9") > 0, "Semantic version comparison should detect newer versions.");
  assert(compareVersions("1.2.0", "1.2.0") === 0, "Equal versions should compare as equal.");
  assert(compareVersions("1.2.0", "1.2.0-internal.9") > 0, "A stable release should supersede its prerelease build.");
  assert(compareVersions("1.2.0-internal.10", "1.2.0-internal.9") > 0, "Prerelease numeric identifiers should compare numerically.");
  assert(compareVersions("999999999999999999999.0.0", "999999999999999999998.999.999") > 0, "Semantic version comparison must not lose integer precision.");
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicJwk = publicKey.export({ format: "jwk" });
  const release = {
    version: "2.0.0", channel: "internal", platform: process.platform, arch: process.arch,
    notes: "Test release", minimumSupportedVersion: "1.5.0", mandatory: false,
    sha512: crypto.createHash("sha512").update(installerBytes).digest("base64"), fileSize: installerBytes.length,
    publishedAt: new Date().toISOString(), manifestUrl: "https://updates.example/latest.yml",
    installerUrl: "https://updates.example/BusinessManager-Setup-2.0.0.exe"
  };
  release.signature = crypto.sign(null, Buffer.from(releaseSignaturePayload(release)), privateKey).toString("base64url");
  assert(verifyReleaseSignature(release, publicJwk), "Signed release metadata should verify.");
  assert(!verifyReleaseSignature({ ...release, version: "2.0.1" }, publicJwk), "Tampered release metadata must be rejected.");

  const manifestText = [
    `version: ${release.version}`,
    "files:",
    `  - url: ${path.basename(release.installerUrl)}`,
    `    sha512: ${release.sha512}`,
    `    size: ${release.fileSize}`,
    `path: ${path.basename(release.installerUrl)}`,
    `sha512: ${release.sha512}`,
    `releaseDate: '${release.publishedAt}'`,
    ""
  ].join("\n");
  const parsedManifest = parseUpdateManifest(manifestText);
  assert(parsedManifest.version === release.version && parsedManifest.files.length === 1, "Release manifest parser should preserve the expected version and file row.");
  const verifiedManifest = assertUpdateManifest(manifestText, {
    version: release.version,
    installerName: path.basename(release.installerUrl),
    sha512: release.sha512,
    fileSize: release.fileSize
  });
  assert(verifiedManifest.file.size === release.fileSize, "Release manifest verification should return the bounded installer size.");
  assertThrowsCodeSync(
    () => parseUpdateManifest(Buffer.alloc(MAX_UPDATE_MANIFEST_BYTES + 1, 32)),
    "UPDATE_MANIFEST_INVALID",
    "A manifest larger than 64 KiB must be rejected."
  );
  assertThrowsCodeSync(
    () => assertUpdateManifest(manifestText.replace(`size: ${release.fileSize}`, `size: ${MAX_UPDATE_INSTALLER_BYTES + 1}`)),
    "UPDATE_MANIFEST_INVALID",
    "An installer larger than 512 MiB must be rejected."
  );
  assertThrowsCodeSync(
    () => assertUpdateManifest(manifestText, { version: "2.0.1" }),
    "UPDATE_MANIFEST_INVALID",
    "A manifest for a different version must be rejected."
  );
  assertThrowsCodeSync(
    () => assertUpdateManifest(manifestText, { installerName: "BusinessManager-Setup-2.0.1.exe" }),
    "UPDATE_MANIFEST_INVALID",
    "A manifest for a different installer filename must be rejected."
  );
  assertThrowsCodeSync(
    () => assertUpdateManifest(manifestText, { sha512: crypto.randomBytes(64).toString("base64") }),
    "UPDATE_MANIFEST_INVALID",
    "A manifest with a different SHA-512 must be rejected."
  );
  assertThrowsCodeSync(
    () => assertUpdateManifest(manifestText, { fileSize: release.fileSize + 1 }),
    "UPDATE_MANIFEST_INVALID",
    "A manifest with a different file size must be rejected."
  );
  assertThrowsCodeSync(
    () => parseUpdateManifest(`${manifestText}version: ${release.version}\n`),
    "UPDATE_MANIFEST_INVALID",
    "Duplicate top-level manifest fields must be rejected."
  );
  assertThrowsCodeSync(
    () => parseUpdateManifest(manifestText.replace(`    size: ${release.fileSize}`, `    size: ${release.fileSize}\n    size: ${release.fileSize}`)),
    "UPDATE_MANIFEST_INVALID",
    "Duplicate installer manifest fields must be rejected."
  );
  const signedContext = {
    channel: "internal",
    platform: process.platform,
    arch: process.arch,
    config: { feedUrl: "https://updates.example/feed", metadataUrl: "https://updates.example/latest" }
  };
  await assertRejectsCode(
    () => Promise.resolve().then(() => assertSignedReleaseContext({ ...release, channel: "stable" }, signedContext)),
    "UPDATE_INTEGRITY_ERROR",
    "A release for the wrong channel must be rejected."
  );
  await assertRejectsCode(
    () => Promise.resolve().then(() => assertSignedReleaseContext({ ...release, platform: `${process.platform}-other` }, signedContext)),
    "UPDATE_INTEGRITY_ERROR",
    "A release for the wrong platform must be rejected."
  );
  await assertRejectsCode(
    () => Promise.resolve().then(() => assertSignedReleaseContext({ ...release, arch: `${process.arch}-other` }, signedContext)),
    "UPDATE_INTEGRITY_ERROR",
    "A release for the wrong architecture must be rejected."
  );
  await assertRejectsCode(
    () => Promise.resolve().then(() => assertSignedReleaseContext({ ...release, manifestUrl: "https://evil.example/latest.yml" }, signedContext)),
    "UPDATE_INTEGRITY_ERROR",
    "A manifest on an untrusted origin must be rejected."
  );
  await assertRejectsCode(
    () => Promise.resolve().then(() => assertSignedReleaseContext({ ...release, installerUrl: "http://updates.example/BusinessManager-Setup-2.0.0.exe" }, signedContext)),
    "UPDATE_INTEGRITY_ERROR",
    "A non-HTTPS installer must be rejected."
  );

  const updateInfo = { version: release.version, files: [{ url: "BusinessManager-Setup-2.0.0.exe", sha512: release.sha512, size: release.fileSize }] };
  const strictFetch = (manifestBody, metadataRelease = release) => async (url) => {
    if (String(url).includes("latest.yml")) {
      const bytes = Buffer.from(manifestBody, "utf8");
      return {
        ok: true,
        status: 200,
        headers: { get: (name) => String(name).toLowerCase() === "content-length" ? String(bytes.length) : null },
        arrayBuffer: async () => bytes
      };
    }
    return Response.json({ available: true, release: metadataRelease });
  };
  const strictUpdater = new FakeUpdater({ updateInfo, downloadedFile: installerPath });
  const strictService = createUpdateService({
    app: { isPackaged: true, getVersion: () => "1.0.0" },
    autoUpdater: strictUpdater,
    config: { updates: { enabled: true, feedUrl: "https://updates.example/feed", metadataUrl: "https://updates.example/latest", channel: "internal", manifestPublicKeyJwk: publicJwk } },
    fetchImpl: strictFetch(manifestText),
    databaseHealthCheck: async () => ({ ok: true }),
    createLocalBackup: async () => ({ path: "x" })
  });
  strictService.initialize();
  const strictChecked = await strictService.check();
  assert(strictChecked.available, "The update client should accept a manifest that matches signed metadata.");

  const tamperedManifestService = createUpdateService({
    app: { isPackaged: true, getVersion: () => "1.0.0" },
    autoUpdater: new FakeUpdater({ updateInfo, downloadedFile: installerPath }),
    config: { updates: { enabled: true, feedUrl: "https://updates.example/feed", metadataUrl: "https://updates.example/latest", channel: "internal", manifestPublicKeyJwk: publicJwk } },
    fetchImpl: strictFetch(manifestText.replace(`size: ${release.fileSize}`, `size: ${release.fileSize + 1}`)),
    databaseHealthCheck: async () => ({ ok: true }),
    createLocalBackup: async () => ({ path: "x" })
  });
  tamperedManifestService.initialize();
  await assertRejectsCode(
    () => tamperedManifestService.check(),
    "UPDATE_INTEGRITY_ERROR",
    "The update client must reject a manifest that differs from signed metadata."
  );

  const oversizedManifestService = createUpdateService({
    app: { isPackaged: true, getVersion: () => "1.0.0" },
    autoUpdater: new FakeUpdater({ updateInfo, downloadedFile: installerPath }),
    config: { updates: { enabled: true, feedUrl: "https://updates.example/feed", metadataUrl: "https://updates.example/latest", channel: "internal", manifestPublicKeyJwk: publicJwk } },
    fetchImpl: async (url) => String(url).includes("latest.yml")
      ? { ok: true, status: 200, headers: { get: () => String(MAX_UPDATE_MANIFEST_BYTES + 1) }, arrayBuffer: async () => new ArrayBuffer(0) }
      : Response.json({ available: true, release }),
    databaseHealthCheck: async () => ({ ok: true }),
    createLocalBackup: async () => ({ path: "x" })
  });
  oversizedManifestService.initialize();
  await assertRejectsCode(
    () => oversizedManifestService.check(),
    "UPDATE_INTEGRITY_ERROR",
    "The update client must reject a manifest whose declared size exceeds 64 KiB."
  );

  const updater = new FakeUpdater({ updateInfo, downloadedFile: installerPath });
  let backups = 0;
  let healthChecks = 0;
  let writesWaited = 0;
  let mobileStops = 0;
  let installExitBegins = 0;
  let installExitCancels = 0;
  const installPhases = [];
  const service = createUpdateService({
    app: { isPackaged: true, getVersion: () => "1.0.0" },
    autoUpdater: updater,
    config: { updates: { enabled: true, feedUrl: "https://updates.example/feed", metadataUrl: "https://updates.example/latest", channel: "stable", manifestPublicKeyJwk: publicJwk } },
    cloudChannel: () => "internal",
    isFeatureEnabled: () => true,
    fetchImpl: strictFetch(manifestText),
    waitForWrites: async () => { writesWaited += 1; },
    databaseHealthCheck: async () => { healthChecks += 1; return { ok: true }; },
    createLocalBackup: async () => { backups += 1; return { path: "C:\\backup.sqlite" }; },
    stopMobileServer: async () => { mobileStops += 1; },
    beginInstallExit: async () => { installExitBegins += 1; },
    cancelInstallExit: async () => { installExitCancels += 1; },
    isQuitInProgress: () => updater.installed,
    onStatus: (status) => installPhases.push(status.phase)
  });
  service.initialize();
  const checked = await service.check();
  assert(checked.available && checked.mandatory, "Minimum supported version should make the update mandatory.");
  assert(updater.feed?.url.endsWith("/internal"), "License channel should select the internal feed.");
  const downloaded = await service.download();
  assert(downloaded.downloaded, "Download completion should be reflected in update state.");
  const installed = await service.install();
  await new Promise((resolve) => setImmediate(resolve));
  assert(installed.localBackupPath && backups === 1 && healthChecks === 1 && writesWaited === 1 && mobileStops === 1 && installExitBegins === 1 && installExitCancels === 0, "Install should freeze writes, wait, check health, back up, and stop mobile service.");
  assert(updater.installed, "Updater should install only after preflight succeeds.");
  assert(JSON.stringify(updater.installArgs) === JSON.stringify([true, true]), "Updater should start the verified NSIS package silently and relaunch after installation.");
  for (const phase of ["verifying-update-package", "waiting-for-writes", "checking-database", "creating-backup", "stopping-services", "launching-installer", "installing"]) {
    assert(installPhases.includes(phase), `Install status should expose phase ${phase}.`);
  }

  const unhealthyUpdater = new FakeUpdater({ updateInfo, downloadedFile: installerPath });
  let unhealthyExitBegins = 0;
  let unhealthyExitCancels = 0;
  const unhealthy = createUpdateService({
    app: { isPackaged: true, getVersion: () => "1.0.0" },
    autoUpdater: unhealthyUpdater,
    config: { updates: { enabled: true, feedUrl: "https://updates.example/feed", metadataUrl: "https://updates.example/latest", channel: "internal", manifestPublicKeyJwk: publicJwk } },
    fetchImpl: strictFetch(manifestText),
    databaseHealthCheck: async () => ({ ok: false }),
    createLocalBackup: async () => ({ path: "should-not-exist" }),
    beginInstallExit: async () => { unhealthyExitBegins += 1; },
    cancelInstallExit: async () => { unhealthyExitCancels += 1; }
  });
  unhealthy.initialize();
  await unhealthy.check();
  await unhealthy.download();
  await assertRejectsCode(() => unhealthy.install(), "UPDATE_DATABASE_UNHEALTHY", "An unhealthy database must stop installation.");
  assert(unhealthyExitBegins === 1 && unhealthyExitCancels === 1, "Failed install preflight should restore normal write availability.");
  assert(unhealthy.status().phase === "error" && unhealthy.status().downloaded, "Failed install preflight should remain visible and retryable.");
  assert(unhealthy.status().failure?.phase === "checking-database", "Install failures must retain the exact failed phase for the progress UI.");
  assert(!unhealthyUpdater.installed, "Database preflight failure must not launch the installer.");

  const migrationBlockedUpdater = new FakeUpdater({ updateInfo, downloadedFile: installerPath });
  let maintenanceBeginExit = 0;
  let maintenanceLaunches = 0;
  const migrationBlocked = createUpdateService({
    app: { isPackaged: true, getVersion: () => "1.0.0" },
    autoUpdater: migrationBlockedUpdater,
    config: { updates: { enabled: true, feedUrl: "https://updates.example/feed", metadataUrl: "https://updates.example/latest", channel: "internal", manifestPublicKeyJwk: publicJwk } },
    fetchImpl: strictFetch(manifestText),
    databaseHealthCheck: async () => ({ ok: true }),
    preflightUpdate: async () => ({ classification: "manual-repair-required", sourceAppVersion: "0.1.4", sourceSchemaVersion: 9 }),
    createLocalBackup: async () => ({ path: "should-not-exist" }),
    beginInstallExit: async () => { maintenanceBeginExit += 1; },
    cancelInstallExit: async () => {}
  });
  migrationBlocked.initialize();
  await migrationBlocked.check();
  await migrationBlocked.download();
  const maintenanceRequired = await migrationBlocked.install();
  assert(maintenanceRequired.phase === "maintenance-required", "Manual migration repair must expose an actionable maintenance-required state.");
  assert(maintenanceRequired.maintenance.pendingCount === 0, "The renderer contract should preserve a zero-safe pending count when a fixture omits detail counts.");
  assert(maintenanceBeginExit === 0, "Preflight must not stop the current application before the user consents to maintenance.");
  assert(!migrationBlockedUpdater.installed, "Manual migration repair must not launch the installer before consent.");
  assert(migrationBlocked.status().downloaded, "The verified installer must remain retryable while maintenance is pending.");
  const cancelledMaintenance = migrationBlocked.cancelMaintenance();
  assert(cancelledMaintenance.phase === "downloaded" && cancelledMaintenance.maintenance === null, "The user must be able to defer maintenance without losing the verified installer.");
  const maintenanceRequiredAgain = await migrationBlocked.install();
  assert(maintenanceRequiredAgain.phase === "maintenance-required", "A deferred maintenance task must be reproducible on the next install attempt.");
  migrationBlockedUpdater.quitAndInstall = (...args) => { migrationBlockedUpdater.installed = true; migrationBlockedUpdater.installArgs = args; maintenanceLaunches += 1; };
  const maintenanceEntered = await migrationBlocked.enterMaintenance();
  assert(maintenanceBeginExit === 1, "Entering maintenance must establish the write barrier exactly once.");
  assert(maintenanceEntered.phase === "installing" && maintenanceLaunches === 1, "Entering maintenance must proceed to the verified installer hand-off.");

  const persistedMaintenancePath = path.join(tempRoot, "update-maintenance-state.json");
  const persistedUpdater = new FakeUpdater({ updateInfo, downloadedFile: installerPath });
  const persistedOptions = {
    app: { isPackaged: true, getVersion: () => "1.0.0", getPath: () => tempRoot },
    autoUpdater: persistedUpdater,
    config: { updates: { enabled: true, feedUrl: "https://updates.example/feed", metadataUrl: "https://updates.example/latest", channel: "internal", manifestPublicKeyJwk: publicJwk } },
    fetchImpl: strictFetch(manifestText),
    databaseHealthCheck: async () => ({ ok: true }),
    preflightUpdate: async () => ({ classification: "manual-repair-required", sourceAppVersion: "0.1.4", sourceSchemaVersion: 9, pendingRepairCounts: { returnAssociations: 1 } }),
    createLocalBackup: async () => ({ path: "should-not-exist" }),
    maintenanceStatePath: persistedMaintenancePath
  };
  const persistedFirst = createUpdateService(persistedOptions);
  persistedFirst.initialize();
  await persistedFirst.check();
  await persistedFirst.download();
  const persistedRequired = await persistedFirst.install();
  assert(persistedRequired.phase === "maintenance-required" && fs.existsSync(persistedMaintenancePath), "Maintenance-required state must survive process shutdown with the verified installer reference.");
  const persistedSecond = createUpdateService({ ...persistedOptions, autoUpdater: new FakeUpdater({ updateInfo, downloadedFile: installerPath }) });
  const restored = persistedSecond.initialize();
  assert(restored.phase === "maintenance-required" && restored.downloaded === true && restored.maintenance?.pendingCount === 1, "A restarted update service must restore the pending maintenance task without re-running the old application.");
  persistedSecond.cancelMaintenance();
  assert(!fs.existsSync(persistedMaintenancePath), "Deferring maintenance must clear the persisted task while retaining the verified artifact in the updater cache.");

  const bad = createUpdateService({
    app: { isPackaged: true, getVersion: () => "1.0.0" }, autoUpdater: new FakeUpdater({ updateInfo, downloadedFile: installerPath }),
    config: { updates: { enabled: true, feedUrl: "https://updates.example/feed", metadataUrl: "https://updates.example/latest", manifestPublicKeyJwk: publicJwk } },
    fetchImpl: strictFetch(manifestText, { ...release, signature: 'invalid' }),
    databaseHealthCheck: async () => ({ ok: true }), createLocalBackup: async () => ({ path: "x" })
  });
  bad.initialize();
  let rejected = false;
  try { await bad.check(); } catch (error) { rejected = /签名/.test(error.message); }
  assert(rejected, "Invalid release signatures must stop the update.");

  const mismatchedUpdater = new FakeUpdater({
    updateInfo: { ...updateInfo, files: [{ ...updateInfo.files[0], sha512: Buffer.alloc(64, 9).toString("base64") }] },
    downloadedFile: installerPath
  });
  const mismatched = createUpdateService({
    app: { isPackaged: true, getVersion: () => "1.0.0" }, autoUpdater: mismatchedUpdater,
    config: { updates: { enabled: true, feedUrl: "https://updates.example/feed", metadataUrl: "https://updates.example/latest", channel: "internal", manifestPublicKeyJwk: publicJwk } },
    fetchImpl: strictFetch(manifestText),
    databaseHealthCheck: async () => ({ ok: true }), createLocalBackup: async () => ({ path: "x" })
  });
  mismatched.initialize();
  await assertRejects(() => mismatched.check(), "SHA-512", "Updater manifest mismatch must be rejected.");

  const tamperedPath = path.join(tempRoot, "BusinessManager-Setup-tampered.exe");
  fs.writeFileSync(tamperedPath, "tampered installer");
  const tamperedUpdater = new FakeUpdater({ updateInfo, downloadedFile: tamperedPath });
  const tampered = createUpdateService({
    app: { isPackaged: true, getVersion: () => "1.0.0" }, autoUpdater: tamperedUpdater,
    config: { updates: { enabled: true, feedUrl: "https://updates.example/feed", metadataUrl: "https://updates.example/latest", channel: "internal", manifestPublicKeyJwk: publicJwk } },
    fetchImpl: strictFetch(manifestText),
    databaseHealthCheck: async () => ({ ok: true }), createLocalBackup: async () => ({ path: "x" })
  });
  tampered.initialize();
  await tampered.check();
  await assertRejects(() => tampered.download(), "安装包", "Tampered downloaded installer must be rejected.");
  assert(!fs.existsSync(tamperedPath), "Rejected installer should be deleted.");
  assert(!tampered.status().downloaded && tampered.status().failure?.phase === "verifying", "Rejected installers must not remain installable and must identify verification as the failed phase.");

  const unavailableUpdater = new FakeUpdater({ updateInfo, downloadedFile: installerPath, available: false });
  const unavailable = createUpdateService({
    app: { isPackaged: true, getVersion: () => "1.0.0" }, autoUpdater: unavailableUpdater,
    config: { updates: { enabled: true, feedUrl: "https://updates.example/feed", metadataUrl: "https://updates.example/latest", channel: "internal", manifestPublicKeyJwk: publicJwk } },
    fetchImpl: strictFetch(manifestText),
    databaseHealthCheck: async () => ({ ok: true }), createLocalBackup: async () => ({ path: "x" })
  });
  unavailable.initialize();
  await assertRejects(() => unavailable.check(), "签名元数据", "Signed mandatory release must not be cleared by update-not-available.");
  await assertRejects(() => Promise.resolve().then(() => unavailable.assertWritesAllowed()), "最低支持版本", "Mandatory update write gate must stay active after feed mismatch.");

  const retryInstallerPath = path.join(tempRoot, "BusinessManager-Setup-2.0.0-retry.exe");
  const partialInstallerPath = path.join(tempRoot, "BusinessManager-Setup-2.0.0-partial.exe");
  fs.writeFileSync(retryInstallerPath, installerBytes);
  class InterruptingUpdater extends FakeUpdater {
    constructor() {
      super({ updateInfo, downloadedFile: retryInstallerPath });
      this.downloadAttempts = 0;
    }
    async downloadUpdate() {
      this.downloadAttempts += 1;
      if (this.downloadAttempts === 1) {
        fs.writeFileSync(partialInstallerPath, "partial update data");
        this.emit("update-downloaded", { ...(this.updateInfo || {}), downloadedFile: partialInstallerPath });
        throw new Error("simulated interrupted download");
      }
      return super.downloadUpdate();
    }
  }
  const interruptingUpdater = new InterruptingUpdater();
  const retrying = createUpdateService({
    app: { isPackaged: true, getVersion: () => "1.0.0" }, autoUpdater: interruptingUpdater,
    config: { updates: { enabled: true, feedUrl: "https://updates.example/feed", metadataUrl: "https://updates.example/latest", channel: "internal", manifestPublicKeyJwk: publicJwk } },
    fetchImpl: strictFetch(manifestText),
    databaseHealthCheck: async () => ({ ok: true }), createLocalBackup: async () => ({ path: "x" })
  });
  retrying.initialize();
  await retrying.check();
  await assertRejectsCode(() => retrying.download(), "UPDATE_DOWNLOAD_FAILED", "Interrupted downloads must use a stable public error code.");
  assert(retrying.status().message === "更新下载中断，请重试。" && !retrying.status().message.includes("simulated"), "Raw updater errors must not reach renderer state.");
  assert(retrying.status().phase === "error" && !retrying.status().downloaded, "Interrupted downloads must leave a safe retryable error state.");
  assert(!fs.existsSync(partialInstallerPath), "Interrupted download residual files must be removed.");
  const retried = await retrying.download();
  assert(retried.downloaded && interruptingUpdater.downloadAttempts === 2, "A clean retry should succeed after an interrupted download.");
  const downloadedReminder = await retrying.check({ source: "background" });
  assert(downloadedReminder.phase === "downloaded" && downloadedReminder.source === "background",
    "Periodic checks must rebroadcast a verified pending installer so the renderer can apply the 24-hour reminder policy.");

  class CancellableUpdater extends FakeUpdater {
    async downloadUpdate(token) {
      return new Promise((_resolve, reject) => {
        token.onCancel(() => {
          const error = new Error("cancelled by test");
          error.name = "CancellationError";
          reject(error);
        });
      });
    }
  }
  const cancellableUpdater = new CancellableUpdater({ updateInfo, downloadedFile: retryInstallerPath });
  const cancellable = createUpdateService({
    app: { isPackaged: true, getVersion: () => "1.0.0" },
    autoUpdater: cancellableUpdater,
    CancellationToken: FakeCancellationToken,
    config: { updates: { enabled: true, feedUrl: "https://updates.example/feed", metadataUrl: "https://updates.example/latest", channel: "internal", manifestPublicKeyJwk: publicJwk } },
    fetchImpl: strictFetch(manifestText),
    databaseHealthCheck: async () => ({ ok: true }), createLocalBackup: async () => ({ path: "x" })
  });
  cancellable.initialize();
  await cancellable.check();
  const cancelledDownloadPromise = cancellable.download();
  await new Promise((resolve) => setImmediate(resolve));
  assert(cancellable.status().phase === "downloading" && cancellable.status().canCancel, "Active downloads must expose a cancel action.");
  await cancellable.cancel();
  const cancelledDownload = await cancelledDownloadPromise;
  assert(cancelledDownload.phase === "available" && !cancelledDownload.downloaded && !cancelledDownload.failure,
    "Cancelling a download must return to the available state without showing an error.");

  let metadataRequestStarted;
  const metadataStarted = new Promise((resolve) => { metadataRequestStarted = resolve; });
  const cancellableCheck = createUpdateService({
    app: { isPackaged: true, getVersion: () => "1.0.0" },
    autoUpdater: new FakeUpdater({ updateInfo, downloadedFile: retryInstallerPath }),
    CancellationToken: FakeCancellationToken,
    config: { updates: { enabled: true, feedUrl: "https://updates.example/feed", metadataUrl: "https://updates.example/latest", channel: "internal", manifestPublicKeyJwk: publicJwk } },
    fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => {
      metadataRequestStarted();
      signal.addEventListener("abort", () => {
        const error = new Error("metadata request aborted");
        error.name = "AbortError";
        reject(error);
      }, { once: true });
    }),
    databaseHealthCheck: async () => ({ ok: true }), createLocalBackup: async () => ({ path: "x" })
  });
  cancellableCheck.initialize();
  const cancelledCheckPromise = cancellableCheck.check();
  await metadataStarted;
  await cancellableCheck.cancel();
  const cancelledCheck = await cancelledCheckPromise;
  assert(cancelledCheck.phase === "idle" && !cancelledCheck.failure, "Cancelling a metadata check must return to idle without an error.");

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log("UPDATE_SERVICE_TEST_PASS");
})().catch((error) => {
  console.error(error.stack || error);
  process.exit(1);
});

async function assertRejects(run, expected, message) {
  let error = null;
  try { await run(); } catch (caught) { error = caught; }
  assert(error && String(error.message || error).includes(expected), `${message} Got: ${error?.message || error || "no error"}`);
}

async function assertRejectsCode(run, expectedCode, message) {
  let error = null;
  try { await run(); } catch (caught) { error = caught; }
  assert(error?.code === expectedCode, `${message} Got: ${error?.code || error?.message || error || "no error"}`);
}

function assertThrowsCodeSync(run, expectedCode, message) {
  let error = null;
  try { run(); } catch (caught) { error = caught; }
  assert(error?.code === expectedCode, `${message} Got: ${error?.code || error?.message || error || "no error"}`);
}
