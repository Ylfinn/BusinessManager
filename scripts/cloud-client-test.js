const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  createCloudService,
  dashboardDeviceProofMessage,
  deviceKeyFingerprint,
  deviceProofMessage,
  isDefinitiveCloudAuthorizationError
} = require("../src/cloud-service");

function assertInstallation(status, service, label) {
  assert.deepEqual(status.installation, {
    id: service.device.installId,
    name: service.device.name,
    createdAt: service.device.createdAt
  }, `${label} must expose only the persisted local installation identity.`);
  assert(!Object.keys(status.installation).some((key) => /key|secret|token|vault/i.test(key)), `${label} must not expose device secrets.`);
}

function jwt(privateKey, payload) {
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: "license-v1" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.sign(null, Buffer.from(`${header}.${body}`), privateKey).toString("base64url");
  return `${header}.${body}.${signature}`;
}

async function captureError(run) {
  try { await run(); } catch (error) { return error; }
  return null;
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-cloud-client-"));
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value, "utf8"),
    decryptString: (value) => Buffer.from(value).toString("utf8")
  };
  const licenseKeys = crypto.generateKeyPairSync("ed25519");
  const backupKeys = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const config = {
    cloud: {
      required: true,
      apiBaseUrl: "https://cloud.example.com",
      licenseSigningKeyId: "license-v1",
      licenseSigningPublicJwk: licenseKeys.publicKey.export({ format: "jwk" }),
      backupKeyId: "backup-v1",
      backupPublicJwk: backupKeys.publicKey.export({ format: "jwk" })
    }
  };
  try {
    const service = createCloudService({ config, safeStorage, userDataPath: root, appVersion: "1.0.0", fetchImpl: async () => { throw new Error("offline"); } });
    const accountRequired = service.status();
    assertInstallation(accountRequired, service, "Account-required status");
    assert.deepEqual(accountRequired.authorization, {
      state: "login-required", code: "CLOUD_LOGIN_REQUIRED", message: "请登录云账号。"
    }, "An account-required state must be distinct from a license-required state.");
    const proof = service.installPayload();
    const publicKey = crypto.createPublicKey({ key: proof.devicePublicJwk, format: "jwk" });
    assert(crypto.verify(null, Buffer.from(deviceProofMessage(proof)), publicKey, Buffer.from(proof.deviceProof, "base64url")), "Device proof should verify.");
    const firstDeviceDocument = JSON.parse(fs.readFileSync(path.join(root, "cloud-device.json"), "utf8"));
    assert.equal(firstDeviceDocument.identityVersion, 2, "A new device identity must use the fingerprinted format.");
    assert.equal(firstDeviceDocument.keyFingerprint, deviceKeyFingerprint(proof.devicePublicJwk), "The persisted device identity must bind the public-key fingerprint.");
    const firstPublicKey = proof.devicePublicJwk.x;
    const dashboardRequests = [];
    service.secure.accessToken = "dashboard-access-token";
    service.fetch = async (url, options) => {
      dashboardRequests.push({ url: String(url), options, body: JSON.parse(String(options.body || "{}")) });
      const provisioned = String(url).endsWith("/v1/dashboard/provision");
      return new Response(JSON.stringify(provisioned ? {
        ok: true,
        tenantSlug: "c-signed",
        dashboardUrl: "https://c-signed.falleaf.cc.cd",
        tunnelId: "signed-tunnel",
        tunnelToken: "signed-tunnel-token",
        liveToken: "ignored-server-live-token"
      } : { ok: true }), { headers: { "content-type": "application/json" } });
    };
    await service.dashboardRequest("/v1/dashboard/heartbeat", { method: "POST", json: { revision: 7 } });
    await service.provisionDashboard();
    assert.equal(dashboardRequests.length, 2, "Dashboard heartbeat and provisioning must use signed device requests.");
    for (const captured of dashboardRequests) {
      const requestPath = new URL(captured.url).pathname;
      const wrapper = captured.body;
      const signed = wrapper.deviceProof;
      assert.deepEqual(Object.keys(wrapper).sort(), ["deviceProof", "payload"], "Dashboard writes must use the signed wrapper only.");
      assert.equal(signed.installId, service.device.installId);
      assert.equal(signed.bodyHash, crypto.createHash("sha256").update(JSON.stringify(wrapper.payload)).digest("base64url"));
      assert(/^[A-Za-z0-9_-]{32}$/.test(signed.proofNonce), "Dashboard proof nonce must contain 24 random bytes.");
      assert(Number.isFinite(new Date(signed.proofTimestamp).getTime()), "Dashboard proof timestamp must be an ISO timestamp.");
      assert(crypto.verify(null, Buffer.from(dashboardDeviceProofMessage({
        method: captured.options.method,
        pathname: requestPath,
        ...signed
      })), publicKey, Buffer.from(signed.signature, "base64url")), "Dashboard device signature must verify over method, path, install ID, body hash, timestamp and nonce.");
      assert.equal(captured.options.headers.authorization, "Bearer dashboard-access-token");
    }
    assert.deepEqual(dashboardRequests[0].body.payload, { revision: 7 });
    assert.equal(dashboardRequests[1].body.payload.installId, service.device.installId);
    assert(dashboardRequests[1].body.payload.liveToken, "Dashboard provisioning must keep the generated live token inside the signed payload.");
    assert.equal(service.secure.dashboard.liveToken, "ignored-server-live-token",
      "Provisioning must persist the server's existing live token after local Dashboard credentials were lost.");
    assert.notEqual(dashboardRequests[0].body.deviceProof.proofNonce, dashboardRequests[1].body.deviceProof.proofNonce, "Every Dashboard write must use a fresh nonce.");
    assert.equal((await captureError(() => service.dashboardRequest("/v1/dashboard/../accounts/login", { method: "POST", json: {} })))?.code,
      "DASHBOARD_REQUEST_PATH_INVALID", "Dashboard signing must reject normalized paths outside the Dashboard API.");
    assert.equal((await captureError(() => service.dashboardRequest("/v1/dashboard/sync/batch", {
      method: "POST", json: { oversized: "x".repeat(2 * 1024 * 1024) }
    })))?.code, "DASHBOARD_REQUEST_TOO_LARGE", "Signed Dashboard requests must stay below the Worker's bounded JSON limit.");
    service.logout();
    const reloaded = createCloudService({ config, safeStorage, userDataPath: root, appVersion: "1.0.0", fetchImpl: async () => { throw new Error("offline"); } });
    assert.equal(reloaded.installPayload().devicePublicJwk.x, firstPublicKey, "Cloud logout must preserve the safeStorage-backed device key.");
    assertInstallation(reloaded.status(), reloaded, "Reloaded account-required status");
    const now = Date.now();
    const payload = {
      sub: "account-1",
      installId: reloaded.device.installId,
      status: "active",
      perpetual: false,
      licenseExpiresAt: new Date(now + 60 * 86400000).toISOString(),
      offlineUntil: new Date(now + 30 * 86400000).toISOString(),
      features: ["backup", "updates"],
      updateChannel: "stable",
      iat: Math.floor(now / 1000),
      exp: Math.floor((now + 30 * 86400000) / 1000)
    };
    reloaded.secure.account = { id: "account-1", username: "owner" };
    reloaded.secure.refreshToken = "refresh-token";
    reloaded.saveEntitlement({ entitlement: jwt(licenseKeys.privateKey, payload), license: payload, device: { id: "device-1" } });
    let networkError = null;
    try { await reloaded.validateOnline(); } catch (error) { networkError = error; }
    assert.equal(networkError?.code, "CLOUD_NETWORK_UNAVAILABLE");
    const offline = reloaded.status();
    assert(offline.active && offline.mode === "offline-grace", "A temporary network outage must preserve a valid offline entitlement.");
    assert.equal(offline.authorization?.state, "active", "A valid offline entitlement must remain an active authorization.");
    reloaded.secure.dashboard = {
      tenantSlug: "c-test1234",
      dashboardUrl: "https://c-test1234.falleaf.cc.cd",
      tunnelId: "tunnel-1",
      tunnelToken: "secret-token",
      liveToken: "live-token"
    };
    const dashboardStatus = reloaded.status().dashboard;
    assert.deepEqual(dashboardStatus, {
      enabled: true,
      tenantSlug: "c-test1234",
      dashboardUrl: "https://c-test1234.falleaf.cc.cd",
      tunnelId: "tunnel-1",
      provisioned: true,
      lastProvisionErrorCode: "",
      lastProvisionErrorAt: ""
    }, "Cloud status may expose the Dashboard address but never its tokens.");
    assert(!JSON.stringify(dashboardStatus).includes("secret-token") && !JSON.stringify(dashboardStatus).includes("live-token"), "Dashboard status must not expose tunnel credentials.");
    assertInstallation(offline, reloaded, "Offline-grace status");
    reloaded.fetch = async () => new Response(JSON.stringify({
      ok: false,
      error: { code: "DEVICE_KEY_MISMATCH", message: "device key mismatch" }
    }), { status: 403, headers: { "content-type": "application/json" } });
    let deviceError = null;
    try { await reloaded.validateOnline(); } catch (error) { deviceError = error; }
    assert.equal(deviceError?.code, "DEVICE_KEY_MISMATCH");
    const invalid = reloaded.status();
    assert(!invalid.active && !reloaded.secure.entitlement, "A definitive device identity failure must invalidate offline business access.");
    assert.deepEqual(invalid.authorization, {
      state: "device-action-required", code: "DEVICE_KEY_MISMATCH", message: "device key mismatch"
    }, "A device identity failure must not be misrepresented as a license-key requirement.");
    assertInstallation(invalid, reloaded, "Invalid-license status");

    reloaded.secure.entitlement = "stale-account-entitlement";
    reloaded.secure.license = { licenseExpiresAt: new Date(now + 86400000).toISOString() };
    reloaded.secure.device = { id: "stale-device" };
    reloaded.saveSession({
      account: { id: "account-2", username: "other-owner" },
      session: { accessToken: "other-access", refreshToken: "other-refresh" }
    });
    assert(!reloaded.secure.entitlement && !reloaded.secure.license && !reloaded.secure.device && !reloaded.secure.dashboard,
      "Logging into another cloud account must discard the previous account's entitlement, device result and Dashboard tunnel credentials.");

    for (const [code, expectedState] of [
      ["LICENSE_REQUIRED", "license-required"],
      ["LICENSE_EXPIRED", "license-required"],
      ["LICENSE_REVOKED", "license-required"],
      ["ACCOUNT_SUSPENDED", "login-required"],
      ["DEVICE_REVOKED", "device-action-required"],
      ["DEVICE_NOT_ACTIVE", "device-action-required"],
      ["DEVICE_KEY_MISMATCH", "device-action-required"],
      ["DEVICE_PROOF_INVALID", "device-action-required"],
      ["DEVICE_LIMIT_REACHED", "device-action-required"],
      ["DEVICE_TRANSFER_COOLDOWN", "device-action-required"]
    ]) {
      const classified = createCloudService({
        config,
        safeStorage,
        userDataPath: path.join(root, code.toLowerCase()),
        appVersion: "1.0.0",
        fetchImpl: async () => new Response(JSON.stringify({
          ok: false,
          error: { code, message: `classified ${code}` }
        }), { status: 403, headers: { "content-type": "application/json" } })
      });
      classified.secure.account = { id: `account-${code}`, username: "classification-owner" };
      classified.secure.accessToken = `access-${code}`;
      const classifiedError = await captureError(() => classified.validateOnline());
      assert.equal(classifiedError?.code, code);
      const classifiedStatus = classified.status();
      assert.equal(classifiedStatus.authorization?.state, expectedState, `${code} must map to ${expectedState}.`);
      assert.equal(classifiedStatus.authorization?.code, code, `${code} must remain machine-readable in cloud status.`);
      assert.equal(classifiedStatus.authorization?.message, `classified ${code}`);
      assert.equal(isDefinitiveCloudAuthorizationError(classifiedError), true, `${code} must use the shared definitive-error classifier.`);
    }

    const legacyRoot = path.join(root, "legacy-identity");
    const legacy = createCloudService({ config, safeStorage, userDataPath: legacyRoot, appVersion: "0.1.11", fetchImpl: async () => { throw new Error("offline"); } });
    const legacyInstallId = legacy.device.installId;
    const legacyPublicKey = legacy.secure.devicePublicJwk.x;
    const legacyDocument = JSON.parse(fs.readFileSync(path.join(legacyRoot, "cloud-device.json"), "utf8"));
    delete legacyDocument.identityVersion;
    delete legacyDocument.keyFingerprint;
    fs.writeFileSync(path.join(legacyRoot, "cloud-device.json"), JSON.stringify(legacyDocument), "utf8");
    const upgradedLegacy = createCloudService({ config, safeStorage, userDataPath: legacyRoot, appVersion: "0.1.12", fetchImpl: async () => { throw new Error("offline"); } });
    assert.equal(upgradedLegacy.device.installId, legacyInstallId, "Upgrading a valid legacy identity must preserve installId.");
    assert.equal(upgradedLegacy.secure.devicePublicJwk.x, legacyPublicKey, "Upgrading a valid legacy identity must preserve its key pair.");
    assert.equal(JSON.parse(fs.readFileSync(path.join(legacyRoot, "cloud-device.json"), "utf8")).identityVersion, 2, "A legacy identity must be upgraded in place after its key is verified.");

    const corruptRoot = path.join(root, "corrupt-identity");
    const corruptSeed = createCloudService({ config, safeStorage, userDataPath: corruptRoot, appVersion: "0.1.11", fetchImpl: async () => { throw new Error("offline"); } });
    const corruptOriginal = "{not-json";
    fs.writeFileSync(path.join(corruptRoot, "cloud-device.json"), corruptOriginal, "utf8");
    const corrupt = createCloudService({ config, safeStorage, userDataPath: corruptRoot, appVersion: "0.1.12", fetchImpl: async () => { throw new Error("offline"); } });
    assert.equal(corrupt.status().authorization?.code, "DEVICE_IDENTITY_RECOVERY_REQUIRED", "A corrupt identity file must enter an actionable gate.");
    assert.equal(fs.readFileSync(path.join(corruptRoot, "cloud-device.json"), "utf8"), corruptOriginal, "A corrupt identity file must not be overwritten.");
    assert(fs.readdirSync(corruptRoot).some((name) => name.startsWith("cloud-device.json.corrupt-")), "The corrupt identity file must be preserved separately for recovery.");
    assert.equal((await captureError(() => Promise.resolve(corrupt.installPayload())))?.code, "DEVICE_IDENTITY_RECOVERY_REQUIRED");
    assert.notEqual(corrupt.device.installId, corruptSeed.device.installId, "An unverified corrupt file must not pretend that its in-memory identity is usable.");

    const expiredRecoveryRoot = path.join(root, "expired-identity-recovery");
    const expiredSeed = createCloudService({ config, safeStorage, userDataPath: expiredRecoveryRoot, appVersion: "0.1.11", fetchImpl: async () => { throw new Error("offline"); } });
    const expiredInstallId = expiredSeed.device.installId;
    const expiredNow = Date.now() - 10 * 86400000;
    const expiredPayload = {
      sub: "expired-account",
      installId: expiredInstallId,
      status: "active",
      perpetual: false,
      licenseExpiresAt: new Date(expiredNow + 86400000).toISOString(),
      offlineUntil: new Date(expiredNow + 86400000).toISOString(),
      iat: Math.floor(expiredNow / 1000),
      exp: Math.floor((expiredNow + 86400000) / 1000)
    };
    expiredSeed.secure.account = { id: "expired-account", username: "expired-owner" };
    expiredSeed.saveEntitlement({ entitlement: jwt(licenseKeys.privateKey, expiredPayload), license: expiredPayload, device: { id: "expired-device", install_id: expiredInstallId } });
    fs.rmSync(path.join(expiredRecoveryRoot, "cloud-device.json"));
    const expiredRecovered = createCloudService({ config, safeStorage, userDataPath: expiredRecoveryRoot, appVersion: "0.1.12", fetchImpl: async () => { throw new Error("offline"); } });
    assert.equal(expiredRecovered.device.installId, expiredInstallId, "A signed expired entitlement may recover identity without restoring authorization.");
    assert.equal(expiredRecovered.status().active, false, "An expired entitlement used for identity recovery must not restore business access.");
    assert.notEqual(expiredRecovered.status().authorization?.code, "DEVICE_IDENTITY_RECOVERY_REQUIRED", "A verifiable signed identity should not require manual identity recovery.");

    const missingRoot = path.join(root, "missing-identity");
    const missingSeed = createCloudService({ config, safeStorage, userDataPath: missingRoot, appVersion: "0.1.11", fetchImpl: async () => { throw new Error("offline"); } });
    missingSeed.logout();
    fs.rmSync(path.join(missingRoot, "cloud-device.json"));
    const missing = createCloudService({ config, safeStorage, userDataPath: missingRoot, appVersion: "0.1.12", fetchImpl: async () => { throw new Error("offline"); } });
    assert.equal(missing.status().authorization?.code, "DEVICE_IDENTITY_RECOVERY_REQUIRED", "Keys without a verifiable installId must not create a new device silently.");

    const corruptVaultRoot = path.join(root, "corrupt-vault-and-missing-device");
    const corruptVaultSeed = createCloudService({ config, safeStorage, userDataPath: corruptVaultRoot, appVersion: "0.1.11", fetchImpl: async () => { throw new Error("offline"); } });
    const corruptVaultInstallId = corruptVaultSeed.device.installId;
    fs.rmSync(path.join(corruptVaultRoot, "cloud-device.json"));
    fs.writeFileSync(path.join(corruptVaultRoot, "cloud-auth.secure.json"), "{corrupt-vault", "utf8");
    const corruptVault = createCloudService({ config, safeStorage, userDataPath: corruptVaultRoot, appVersion: "0.1.12", fetchImpl: async () => { throw new Error("offline"); } });
    assert.equal(corruptVault.status().authorization?.code, "DEVICE_IDENTITY_RECOVERY_REQUIRED", "An unreadable historical vault plus a missing device file must never be treated as first install.");
    assert.equal(fs.existsSync(path.join(corruptVaultRoot, "cloud-device.json")), false, "Identity recovery must not create a replacement device document from an unreadable vault.");
    assert.notEqual(corruptVault.device.installId, corruptVaultInstallId, "An unrecoverable historical installId must remain unavailable rather than being guessed.");

    const lostKeysRoot = path.join(root, "lost-device-keys");
    const lostKeysSeed = createCloudService({ config, safeStorage, userDataPath: lostKeysRoot, appVersion: "0.1.11", fetchImpl: async () => { throw new Error("offline"); } });
    lostKeysSeed.vault.clear();
    const lostKeys = createCloudService({ config, safeStorage, userDataPath: lostKeysRoot, appVersion: "0.1.12", fetchImpl: async () => { throw new Error("offline"); } });
    assert.equal(lostKeys.status().authorization?.code, "DEVICE_IDENTITY_RECOVERY_REQUIRED", "An existing identity with lost keys must not receive replacement keys.");

    const mismatchedKeysRoot = path.join(root, "mismatched-device-keys");
    const mismatchedSeed = createCloudService({ config, safeStorage, userDataPath: mismatchedKeysRoot, appVersion: "0.1.11", fetchImpl: async () => { throw new Error("offline"); } });
    const replacementKeys = crypto.generateKeyPairSync("ed25519");
    mismatchedSeed.vault.write({
      ...mismatchedSeed.secure,
      devicePrivateJwk: replacementKeys.privateKey.export({ format: "jwk" }),
      devicePublicJwk: replacementKeys.publicKey.export({ format: "jwk" })
    });
    const mismatchedKeys = createCloudService({ config, safeStorage, userDataPath: mismatchedKeysRoot, appVersion: "0.1.12", fetchImpl: async () => { throw new Error("offline"); } });
    assert.equal(mismatchedKeys.status().authorization?.code, "DEVICE_IDENTITY_RECOVERY_REQUIRED", "A persisted fingerprint mismatch must enter identity recovery.");

    const currentDeviceRoot = path.join(root, "current-device-deactivation");
    let currentDeviceRequests = 0;
    const currentDevice = createCloudService({
      config,
      safeStorage,
      userDataPath: currentDeviceRoot,
      appVersion: "0.1.12",
      fetchImpl: async () => { currentDeviceRequests += 1; throw new Error("unexpected request"); }
    });
    currentDevice.secure.device = { id: "current-device", install_id: currentDevice.device.installId };
    const currentDeviceError = await captureError(() => currentDevice.deactivateDevice("current-device", "BC-RECOVERY"));
    assert.equal(currentDeviceError?.code, "CURRENT_DEVICE_DEACTIVATION_FORBIDDEN", "The backend must reject current-device deactivation even if the renderer is bypassed.");
    assert.equal(currentDeviceRequests, 0, "Rejecting current-device deactivation must happen before a destructive cloud request.");

    const oversized = createCloudService({
      config, safeStorage, userDataPath: path.join(root, "oversized"), appVersion: "1.0.0",
      fetchImpl: async () => new Response(JSON.stringify({ value: "x".repeat(2 * 1024 * 1024) }), { headers: { "content-type": "application/json" } })
    });
    const oversizedError = await captureError(() => oversized.request("/oversized", { auth: false }));
    assert.equal(oversizedError?.code, "CLOUD_RESPONSE_TOO_LARGE");

    const delayed = createCloudService({
      config, safeStorage, userDataPath: path.join(root, "delayed"), appVersion: "1.0.0",
      fetchImpl: async (_url, options) => new Response(new ReadableStream({
        start(controller) {
          const timer = setTimeout(() => {
            controller.enqueue(Buffer.from('{"ok":true}'));
            controller.close();
          }, 5000);
          options.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            controller.error(options.signal.reason || new Error("aborted"));
          }, { once: true });
        }
      }), { headers: { "content-type": "application/json" } })
    });
    const delayedError = await captureError(() => delayed.request("/delayed", { auth: false, timeoutMs: 1000 }));
    assert.equal(delayedError?.code, "CLOUD_REQUEST_TIMEOUT", "The deadline must cover delayed response bodies.");

    let rawCancelled = false;
    const rawService = createCloudService({
      config, safeStorage, userDataPath: path.join(root, "raw"), appVersion: "1.0.0",
      fetchImpl: async () => new Response(new ReadableStream({
        pull() {},
        cancel() { rawCancelled = true; }
      }))
    });
    const rawResponse = await rawService.request("/raw", { auth: false, raw: true, timeoutMs: 5000 });
    await rawResponse.body.cancel("user-cancelled");
    assert(rawCancelled, "Cancelling a raw cloud response must cancel the underlying stream.");

    let unauthorizedBodyCancelled = false;
    let originalAttempts = 0;
    const retryService = createCloudService({
      config, safeStorage, userDataPath: path.join(root, "retry"), appVersion: "1.0.0",
      fetchImpl: async (url) => {
        if (String(url).endsWith("/v1/sessions/refresh")) {
          return new Response(JSON.stringify({ accessToken: "new-access", refreshToken: "new-refresh" }), { headers: { "content-type": "application/json" } });
        }
        originalAttempts += 1;
        if (originalAttempts === 1) {
          return new Response(new ReadableStream({
            start(controller) { controller.enqueue(Buffer.from("unauthorized")); },
            cancel() { unauthorizedBodyCancelled = true; }
          }), { status: 401 });
        }
        return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
      }
    });
    retryService.secure.refreshToken = "old-refresh";
    retryService.secure.accessToken = "old-access";
    const retried = await retryService.request("/probe");
    assert(retried.ok && originalAttempts === 2 && unauthorizedBodyCancelled, "401 retry must cancel the old response before refreshing.");

    // A signed upload must retain its original account across response, refresh,
    // and retry boundaries, including credentials reloaded by the background host.
    const deferred = () => {
      let resolve;
      const promise = new Promise((done) => { resolve = done; });
      return { promise, resolve };
    };
    const fakeSession = (id, suffix = id) => ({ account: { id, username: id }, session: { accessToken: `access-${suffix}`, refreshToken: `refresh-${suffix}` } });
    for (const phase of ["unauthorized", "refresh", "success", "same-account-login"]) {
      const started = deferred();
      const released = deferred();
      const calls = [];
      const raceRoot = path.join(root, `session-race-${phase}`);
      const race = createCloudService({ config, safeStorage, userDataPath: raceRoot, fetchImpl: async (url, options) => {
        calls.push({ path: new URL(url).pathname, token: options.headers.authorization || "", body: JSON.parse(options.body || "{}") });
        if (phase === "refresh" && !String(url).endsWith("/v1/sessions/refresh")) return new Response("{}", { status: 401 });
        started.resolve();
        return released.promise;
      } });
      race.saveSession(fakeSession("account-a"));
      const pending = captureError(() => race.dashboardRequest("/v1/dashboard/sync/batch", {
        json: { eventType: "fullCalibration", snapshots: { salesRanking: [{ name: "Only account A", salesQty: 12 }] } }
      }));
      await started.promise;
      const replacement = phase === "same-account-login" ? fakeSession("account-a", "new-login") : fakeSession("account-b");
      if (phase === "unauthorized") {
        const writer = createCloudService({ config, safeStorage, userDataPath: raceRoot });
        writer.saveSession(replacement);
        assert(race.reloadSecureIfChanged(), "The race must exercise a real credential-vault reload.");
      } else {
        if (phase === "same-account-login") race.logout();
        race.saveSession(replacement);
      }
      released.resolve(new Response(JSON.stringify(phase === "refresh" ? fakeSession("account-a", "late-refresh") : { ok: true, data: "account-a" }), {
        status: phase === "unauthorized" || phase === "same-account-login" ? 401 : 200,
        headers: { "content-type": "application/json" }
      }));
      assert.equal((await pending)?.code, "CLOUD_SESSION_CHANGED", `${phase}: a stale request must stop at the session boundary.`);
      assert.equal(calls.filter((call) => call.path === "/v1/dashboard/sync/batch").length, 1, `${phase}: the old signed upload must never be resent.`);
      assert(!calls.some((call) => call.token === `Bearer ${replacement.session.accessToken}` || call.body.refreshToken === replacement.session.refreshToken), `${phase}: stale work must not borrow replacement credentials.`);
      assert.equal(race.secure.accessToken, replacement.session.accessToken, `${phase}: late responses must preserve the active session.`);
      assert.equal(race.vault.read().accessToken, replacement.session.accessToken, `${phase}: late responses must preserve the saved active session.`);
    }

    const readingBody = deferred();
    let bodyController;
    const bodyRace = createCloudService({ config, safeStorage, userDataPath: path.join(root, "session-body"), fetchImpl: async () => new Response(new ReadableStream({
      pull(controller) { bodyController = controller; readingBody.resolve(); }
    }, { highWaterMark: 0 })) });
    bodyRace.saveSession(fakeSession("account-a"));
    const lateBody = captureError(() => bodyRace.request("/probe"));
    await readingBody.promise;
    bodyRace.saveSession(fakeSession("account-b"));
    bodyController.enqueue(Buffer.from(JSON.stringify({ ok: true, data: "account-a" })));
    bodyController.close();
    assert.equal((await lateBody)?.code, "CLOUD_SESSION_CHANGED", "A delayed JSON body must not escape the original session boundary.");

    const renewalStarted = deferred();
    const renewalResponse = deferred();
    let renewalCount = 0;
    const concurrent = createCloudService({ config, safeStorage, userDataPath: path.join(root, "session-concurrent"), fetchImpl: async (url, options) => {
      if (String(url).endsWith("/v1/sessions/refresh")) { renewalCount += 1; renewalStarted.resolve(); return renewalResponse.promise; }
      return new Response(JSON.stringify({ ok: true }), { status: options.headers.authorization === "Bearer access-renewed" ? 200 : 401 });
    } });
    concurrent.saveSession(fakeSession("account-a"));
    const simultaneous = Promise.all([concurrent.request("/probe-1"), concurrent.request("/probe-2")]);
    await renewalStarted.promise;
    renewalResponse.resolve(new Response(JSON.stringify({ session: fakeSession("account-a", "renewed").session })));
    assert((await simultaneous).every((result) => result.ok), "Concurrent requests must recover after a shared renewal.");
    assert.equal(renewalCount, 1, "Concurrent 401 responses must renew the current session only once.");

    const disabled = createCloudService({
      config: { cloud: { required: false } },
      safeStorage,
      userDataPath: path.join(root, "disabled"),
      appVersion: "1.0.0",
      fetchImpl: async () => { throw new Error("offline"); }
    });
    const disabledStatus = disabled.status();
    assert.equal(disabledStatus.mode, "disabled");
    assertInstallation(disabledStatus, disabled, "Disabled status");
    console.log("CLOUD_CLIENT_TEST_PASS");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error.stack || error);
  process.exit(1);
});
