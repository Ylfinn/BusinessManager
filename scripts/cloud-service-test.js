const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const zlib = require("zlib");
const { assertPathRemoved, assertPortReleased } = require("./cloud-test-cleanup");

const root = path.resolve(__dirname, "..");
const workerRoot = path.join(root, "cloud", "worker");
const wrangler = path.join(workerRoot, "node_modules", "wrangler", "bin", "wrangler.js");
const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-cloud-service-"));
const port = Number(process.env.BUSINESS_MANAGER_CLOUD_SERVICE_PORT || 0) || 18800 + Math.floor(Math.random() * 400);
const baseUrl = `http://127.0.0.1:${port}`;
const devVars = path.join(runtimeRoot, "worker.env");
const wranglerState = path.join(runtimeRoot, "wrangler-state");

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

function passwordVerifier(password, salt, kdf = "scrypt-v1") {
  if (kdf === "pbkdf2-v1") return crypto.pbkdf2Sync(password.normalize("NFKC"), Buffer.from(salt, "base64url"), 120000, 32, "sha256").toString("base64url");
  return crypto.scryptSync(password.normalize("NFKC"), Buffer.from(salt, "base64url"), 32, { N: 16384, r: 8, p: 1 }).toString("base64url");
}

function signedInstall(keyPair, values = {}) {
  const payload = {
    installId: values.installId || "test-install-id-0001",
    deviceName: values.deviceName || "Test PC",
    platform: values.platform || "win32",
    arch: values.arch || "x64",
    appVersion: values.appVersion || "1.0.0",
    proofTimestamp: new Date().toISOString(),
    proofNonce: crypto.randomBytes(24).toString("base64url")
  };
  const message = JSON.stringify(payload);
  return {
    ...payload,
    devicePublicJwk: keyPair.publicKey.export({ format: "jwk" }),
    deviceProof: crypto.sign(null, Buffer.from(message), keyPair.privateKey).toString("base64url")
  };
}

async function request(pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, options);
  if (options.raw) return response;
  const payload = await response.json().catch(() => ({}));
  return { response, payload };
}

function chunkedRequest(pathname, chunks) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${pathname}`, {
      method: "POST",
      agent: false,
      headers: { "content-type": "application/json", "transfer-encoding": "chunked" }
    }, (response) => {
      const body = [];
      response.on("data", (chunk) => body.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(body).toString("utf8") }));
    });
    req.on("error", reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

async function waitForServer(child) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 30000) {
    if (child.exitCode !== null) throw new Error(`wrangler dev exited with ${child.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch (_error) {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Timed out waiting for local Cloudflare Worker.");
}

async function stopProcessTree(child) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
  } else if (child.exitCode === null) {
    child.kill("SIGTERM");
  }
  await new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once("exit", resolve);
    setTimeout(resolve, 3000).unref();
  });
}

async function removeWithRetry(target) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
      return;
    } catch (error) {
      if (error.code !== "EBUSY" || attempt === 7) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
}

async function register(username, password) {
  const challenge = await request("/v1/accounts/register-challenge", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username })
  });
  assert.equal(challenge.response.status, 200, JSON.stringify(challenge.payload));
  const verifier = passwordVerifier(password, challenge.payload.authSalt, challenge.payload.authKdf);
  const answerSalt = Buffer.concat([Buffer.from('cloud-security-answer-v1:'), Buffer.from(challenge.payload.authSalt, 'base64url')]);
  const securityAnswerVerifier = crypto.scryptSync('first teacher', answerSalt, 32, { N: 16384, r: 8, p: 1 }).toString('base64url');
  const result = await request("/v1/accounts/register", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, challengeId: challenge.payload.challengeId, authSalt: challenge.payload.authSalt, authKdf: challenge.payload.authKdf || "scrypt-v1", passwordVerifier: verifier,
      securityQuestion: '第一位老师的名字？', securityAnswerVerifier })
  });
  assert.equal(result.response.status, 201, result.payload.error?.message);
  assert(/^BC-/.test(result.payload.recoveryCode), "Cloud recovery code was not returned once.");
  return result.payload;
}

async function login(username, password) {
  const challenge = await request("/v1/accounts/login-challenge", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username })
  });
  const result = await request("/v1/accounts/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, challengeId: challenge.payload.challengeId, authKdf: challenge.payload.authKdf || "scrypt-v1", passwordVerifier: passwordVerifier(password, challenge.payload.authSalt, challenge.payload.authKdf) })
  });
  assert.equal(result.response.status, 200, result.payload.error?.message);
  return result.payload;
}

function bearer(session) {
  return { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" };
}

function encryptBackup(plaintext, backupPublicKey) {
  const compressed = zlib.gzipSync(plaintext);
  const key = crypto.randomBytes(32);
  const chunks = [];
  const ciphertexts = [];
  const chunkSize = 256 * 1024;
  for (let offset = 0, index = 0; offset < compressed.length; offset += chunkSize, index += 1) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(`BMCLOUD-AES256-GCM-CHUNKED-V1:${index}`));
    const ciphertext = Buffer.concat([cipher.update(compressed.subarray(offset, offset + chunkSize)), cipher.final()]);
    const tag = cipher.getAuthTag();
    ciphertexts.push(ciphertext);
    chunks.push({ index, iv: iv.toString("base64url"), tag: tag.toString("base64url"), sha256: crypto.createHash("sha256").update(ciphertext).digest("base64url"), size: ciphertext.length });
  }
  const wrappedKey = crypto.publicEncrypt({ key: backupPublicKey, oaepHash: "sha256", padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, key).toString("base64url");
  return { compressed, key, chunks, ciphertexts, wrappedKey, storedBytes: ciphertexts.reduce((sum, row) => sum + row.length, 0) };
}

(async () => {
  await removeWithRetry(wranglerState);
  const licenseKeys = crypto.generateKeyPairSync("ed25519");
  const backupKeys = crypto.generateKeyPairSync("rsa", { modulusLength: 2048, publicExponent: 0x10001 });
  const licensePrivateJwk = licenseKeys.privateKey.export({ format: "jwk" });
  const licensePublicJwk = licenseKeys.publicKey.export({ format: "jwk" });
  const backupPrivateJwk = backupKeys.privateKey.export({ format: "jwk" });
  const backupPublicJwk = backupKeys.publicKey.export({ format: "jwk" });
  const secrets = {
    PASSWORD_PEPPER: "password-test-pepper",
    RECOVERY_PEPPER: "recovery-test-pepper",
    AUTH_TOKEN_PEPPER: "auth-test-pepper",
    LICENSE_KEY_PEPPER: "license-test-pepper",
    RESTORE_TOKEN_PEPPER: "restore-test-pepper",
    LICENSE_SIGNING_PRIVATE_JWK_B64: base64url(JSON.stringify(licensePrivateJwk)),
    LICENSE_SIGNING_PUBLIC_JWK_B64: base64url(JSON.stringify(licensePublicJwk)),
    BACKUP_PRIVATE_JWK_B64: base64url(JSON.stringify(backupPrivateJwk)),
    BACKUP_PUBLIC_JWK_B64: base64url(JSON.stringify(backupPublicJwk)),
    SELLER_TEST_TOKEN: "seller-test-token",
    RELEASE_PUBLISH_TOKEN: "release-test-token"
  };
  fs.writeFileSync(devVars, Object.entries(secrets).map(([key, value]) => `${key}=${value}`).join("\n"), "utf8");
  const migrate = spawnSync(process.execPath, [wrangler, "d1", "migrations", "apply", "business-manager-cloud", "--local", "--persist-to", wranglerState], {
    cwd: workerRoot, encoding: "utf8", windowsHide: true
  });
  assert.equal(migrate.status, 0, `${migrate.stdout}\n${migrate.stderr}`);
  const releaseSeedSql = `INSERT INTO release
    (id, version, channel, platform, arch, notes, minimum_supported_version, mandatory,
     manifest_key, installer_key, sha512, signature, file_size, published_at)
    VALUES
    ('stable-high', '1.10.0', 'stable', 'win32', 'x64', '', '', 0, 'seed/high/latest.yml', 'seed/high/app.exe', 'seed', 'seed', 1, '2026-07-27T00:00:00.000Z'),
    ('stable-low-late', '1.9.9', 'stable', 'win32', 'x64', '', '', 0, 'seed/low/latest.yml', 'seed/low/app.exe', 'seed', 'seed', 1, '2026-07-29T00:00:00.000Z'),
    ('stable-prerelease', '2.0.0-rc.1', 'stable', 'win32', 'x64', '', '', 0, 'seed/rc/latest.yml', 'seed/rc/app.exe', 'seed', 'seed', 1, '2026-07-29T01:00:00.000Z'),
    ('stable-invalid', '99.0', 'stable', 'win32', 'x64', '', '', 0, 'seed/invalid/latest.yml', 'seed/invalid/app.exe', 'seed', 'seed', 1, '2026-07-29T02:00:00.000Z'),
    ('internal-ten', '1.0.0-internal.10', 'internal', 'win32', 'x64', '', '', 0, 'seed/i10/latest.yml', 'seed/i10/app.exe', 'seed', 'seed', 1, '2026-07-27T00:00:00.000Z'),
    ('internal-nine-late', '1.0.0-internal.9', 'internal', 'win32', 'x64', '', '', 0, 'seed/i9/latest.yml', 'seed/i9/app.exe', 'seed', 'seed', 1, '2026-07-29T00:00:00.000Z');`;
  const seedReleases = spawnSync(process.execPath, [wrangler, "d1", "execute", "business-manager-cloud", "--local", "--persist-to", wranglerState, "--command", releaseSeedSql], {
    cwd: workerRoot, encoding: "utf8", windowsHide: true
  });
  assert.equal(seedReleases.status, 0, `${seedReleases.stdout}\n${seedReleases.stderr}`);
  const child = spawn(process.execPath, [wrangler, "dev", "--local", "--port", String(port), "--inspector-port", String(port + 10000), "--persist-to", wranglerState, "--env-file", devVars, "--log-level", "error"], {
    cwd: workerRoot, stdio: ["ignore", "pipe", "pipe"], windowsHide: true
  });
  let workerLog = "";
  child.stdout.on("data", (chunk) => { workerLog += chunk; });
  child.stderr.on("data", (chunk) => { workerLog += chunk; });
  try {
    await waitForServer(child);
    const healthGet = await fetch(`${baseUrl}/health`);
    const healthHead = await fetch(`${baseUrl}/health`, { method: "HEAD" });
    assert.equal(healthHead.status, healthGet.status, "Health HEAD must preserve the GET status.");
    assert.equal(healthHead.headers.get("content-type"), healthGet.headers.get("content-type"), "Health HEAD must preserve the GET content type.");
    assert.equal(await healthHead.text(), "", "Health HEAD must not return a response body.");
    const latestStable = await request("/v1/releases/latest?channel=stable&platform=win32&arch=x64");
    assert.equal(latestStable.response.status, 200);
    assert.equal(latestStable.payload.release?.version, "1.10.0", "A later-published lower version or stable prerelease must not beat the highest stable SemVer.");
    const latestStableHead = await fetch(`${baseUrl}/v1/releases/latest?channel=stable&platform=win32&arch=x64`, { method: "HEAD" });
    assert.equal(latestStableHead.status, latestStable.response.status, "Release metadata HEAD must preserve the GET status.");
    assert.equal(latestStableHead.headers.get("content-type"), latestStable.response.headers.get("content-type"), "Release metadata HEAD must preserve the GET content type.");
    assert.equal(await latestStableHead.text(), "", "Release metadata HEAD must not return a response body.");
    const latestStableAgain = await request("/v1/releases/latest?channel=stable&platform=win32&arch=x64");
    assert.equal(latestStableAgain.payload.release?.version, "1.10.0", "Historical SemVer backfill must be idempotent.");
    const latestInternal = await request("/v1/releases/latest?channel=internal&platform=win32&arch=x64");
    assert.equal(latestInternal.payload.release?.version, "1.0.0-internal.10", "Numeric prerelease identifiers must use SemVer numeric ordering in D1.");
    const publicConfig = await (await fetch(`${baseUrl}/v1/public/config`)).json();
    assert.equal(publicConfig.backupKeyId, "backup-v1");

    const first = await register("cloud_owner", "Cloud-owner-123");
    const deviceKeys = crypto.generateKeyPairSync("ed25519");
    const sellerHeaders = { "x-seller-test-token": "seller-test-token", "content-type": "application/json" };
    const unauthorizedSeller = await request("/v1/seller/dashboard");
    assert.equal(unauthorizedSeller.response.status, 401, "Seller APIs must reject requests without Access or the local test token.");

    const planPayload = {
      name: "Standard annual", description: "Automated seller console plan", durationUnit: "year", durationValue: 1,
      maxDevices: 2, cloudQuotaBytes: 200 * 1024 * 1024, features: ["desktop", "mobile", "backup", "updates"],
      updateChannel: "stable", reason: "automated plan creation"
    };
    const planCreated = await request("/v1/seller/license-plans", {
      method: "POST", headers: sellerHeaders, body: JSON.stringify(planPayload)
    });
    assert.equal(planCreated.response.status, 201, planCreated.payload.error?.message);
    const duplicatePlan = await request("/v1/seller/license-plans", {
      method: "POST", headers: sellerHeaders, body: JSON.stringify(planPayload)
    });
    assert.equal(duplicatePlan.response.status, 409, "Duplicate plan names must return a structured conflict.");
    assert.equal(duplicatePlan.payload.error?.code, "LICENSE_PLAN_NAME_EXISTS");
    const planUpdated = await request(`/v1/seller/license-plans/${planCreated.payload.id}`, {
      method: "PATCH", headers: sellerHeaders,
      body: JSON.stringify({ ...planPayload, description: "Updated seller console plan", expectedVersion: 1, reason: "automated plan update" })
    });
    assert.equal(planUpdated.response.status, 200, planUpdated.payload.error?.message);
    assert.equal(planUpdated.payload.version, 2);
    const stalePlanUpdate = await request(`/v1/seller/license-plans/${planCreated.payload.id}`, {
      method: "PATCH", headers: sellerHeaders,
      body: JSON.stringify({ ...planPayload, expectedVersion: 1, reason: "automated stale update" })
    });
    assert.equal(stalePlanUpdate.response.status, 409, "Plan updates must enforce optimistic concurrency.");
    assert.equal(stalePlanUpdate.payload.error?.code, "REVISION_CONFLICT");

    const invalidFixedPlan = await request("/v1/seller/license-plans", {
      method: "POST", headers: sellerHeaders,
      body: JSON.stringify({ name: "Invalid fixed expiry", durationUnit: "fixed", fixedExpiresAt: new Date(Date.now() - 60_000).toISOString(),
        maxDevices: 1, cloudQuotaBytes: 50 * 1024 * 1024, features: ["desktop"], updateChannel: "stable", reason: "validate fixed expiry" })
    });
    assert.equal(invalidFixedPlan.response.status, 400);
    assert.equal(invalidFixedPlan.payload.error?.code, "LICENSE_FIXED_EXPIRY_INVALID");
    const fixedExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const fixedPlan = await request("/v1/seller/license-plans", {
      method: "POST", headers: sellerHeaders,
      body: JSON.stringify({ name: "Fixed delivery window", description: "Custom absolute expiry", durationUnit: "fixed", fixedExpiresAt,
        maxDevices: 1, cloudQuotaBytes: 80 * 1024 * 1024, features: ["desktop", "mobile"], updateChannel: "stable", reason: "create fixed expiry plan" })
    });
    assert.equal(fixedPlan.response.status, 201, fixedPlan.payload.error?.message);
    const fixedPlans = await request("/v1/seller/license-plans?page=1&pageSize=100&search=Fixed%20delivery", { headers: sellerHeaders });
    assert.equal(fixedPlans.response.status, 200);
    assert.equal(fixedPlans.payload.plans[0].duration_mode, "fixed");
    assert.equal(fixedPlans.payload.plans[0].fixed_expires_at, fixedExpiresAt);
    const fixedBatch = await request("/v1/seller/license-key-batches", {
      method: "POST", headers: sellerHeaders,
      body: JSON.stringify({ name: "Fixed expiry batch", planId: fixedPlan.payload.id, count: 1,
        clientRequestId: `fixed_${crypto.randomUUID()}`, reason: "create fixed expiry key" })
    });
    assert.equal(fixedBatch.response.status, 201, fixedBatch.payload.error?.message);
    assert.equal(fixedBatch.payload.batch.snapshot.fixedExpiresAt, fixedExpiresAt);
    const fixedAccount = await register("fixed_owner", "Fixed-owner-123");
    const fixedDeviceKeys = crypto.generateKeyPairSync("ed25519");
    const fixedRedeemed = await request("/v1/licenses/redeem", {
      method: "POST", headers: bearer(fixedAccount.session),
      body: JSON.stringify({ licenseKey: fixedBatch.payload.licenseKeys[0].licenseKey, ...signedInstall(fixedDeviceKeys, { installId: "fixed-install-id-0001" }) })
    });
    assert.equal(fixedRedeemed.response.status, 200, fixedRedeemed.payload.error?.message);
    assert.equal(fixedRedeemed.payload.license.licenseExpiresAt, fixedExpiresAt);
    const fixedKeyDetail = await request(`/v1/seller/license-keys/${fixedBatch.payload.licenseKeys[0].id}`, { headers: sellerHeaders });
    assert.equal(fixedKeyDetail.response.status, 200, fixedKeyDetail.payload.error?.message);
    assert.equal(fixedKeyDetail.payload.key.effective_status, "redeemed");
    assert.equal(fixedKeyDetail.payload.account.username, "fixed_owner");
    const fixedAccountList = await request("/v1/seller/accounts?page=1&pageSize=10&search=fixed_owner", { headers: sellerHeaders });
    assert.equal(fixedAccountList.response.status, 200);
    assert.equal(fixedAccountList.payload.accounts[0].latest_key_hint, fixedBatch.payload.licenseKeys[0].hint);
    assert.equal(Number(fixedAccountList.payload.accounts[0].redemption_count), 1);
    const fixedAccountDetail = await request(`/v1/seller/accounts/${fixedAccount.account.id}`, { headers: sellerHeaders });
    assert.equal(fixedAccountDetail.response.status, 200);
    assert.equal(fixedAccountDetail.payload.redemptions[0].fixed_expires_at, fixedExpiresAt);

    const oneRequestId = `batch_${crypto.randomUUID()}`;
    const oneBatchPayload = { name: "Single key batch", label: "one", planId: planCreated.payload.id, count: 1, clientRequestId: oneRequestId, reason: "automated one key batch" };
    const oneBatch = await request("/v1/seller/license-key-batches", {
      method: "POST", headers: sellerHeaders, body: JSON.stringify(oneBatchPayload)
    });
    assert.equal(oneBatch.response.status, 201, oneBatch.payload.error?.message);
    assert.equal(oneBatch.payload.licenseKeys.length, 1);
    assert(/^BM-/.test(oneBatch.payload.licenseKeys[0].licenseKey));
    assert.equal("keyHash" in oneBatch.payload.licenseKeys[0], false, "Key hashes must never be returned to the console.");
    const duplicateBatch = await request("/v1/seller/license-key-batches", {
      method: "POST", headers: sellerHeaders, body: JSON.stringify(oneBatchPayload)
    });
    assert.equal(duplicateBatch.response.status, 409, "A retried client request ID must not regenerate plaintext keys.");
    assert.equal(duplicateBatch.payload.error?.code, "LICENSE_BATCH_ALREADY_CREATED");

    const hundredBatch = await request("/v1/seller/license-key-batches", {
      method: "POST", headers: sellerHeaders,
      body: JSON.stringify({ name: "Maximum batch", label: "hundred", planId: planCreated.payload.id, count: 100,
        clientRequestId: `batch_${crypto.randomUUID()}`, reason: "automated maximum batch" })
    });
    assert.equal(hundredBatch.response.status, 201, hundredBatch.payload.error?.message);
    assert.equal(hundredBatch.payload.licenseKeys.length, 100, "The documented maximum batch size must be accepted.");
    assert.equal(new Set(hundredBatch.payload.licenseKeys.map((row) => row.licenseKey)).size, 100, "Generated plaintext keys must be unique.");
    const keyList = await request("/v1/seller/license-keys?page=1&pageSize=100&search=one", { headers: sellerHeaders });
    assert.equal(keyList.response.status, 200, keyList.payload.error?.message);
    assert(keyList.payload.keys.every((row) => row.key_hint && !("key_hash" in row)), "Seller key lists must expose only masked hints.");
    const disabledKey = await request(`/v1/seller/license-keys/${oneBatch.payload.licenseKeys[0].id}/status`, {
      method: "PATCH", headers: sellerHeaders, body: JSON.stringify({ status: "disabled", reason: "automated key disable" })
    });
    assert.equal(disabledKey.response.status, 200, disabledKey.payload.error?.message);
    const enabledKey = await request(`/v1/seller/license-keys/${oneBatch.payload.licenseKeys[0].id}/status`, {
      method: "PATCH", headers: sellerHeaders, body: JSON.stringify({ status: "active", reason: "automated key enable" })
    });
    assert.equal(enabledKey.response.status, 200, enabledKey.payload.error?.message);
    const disabledBatch = await request(`/v1/seller/license-key-batches/${hundredBatch.payload.batch.id}/disable`, {
      method: "POST", headers: sellerHeaders, body: JSON.stringify({ reason: "automated batch disable" })
    });
    assert.equal(disabledBatch.response.status, 200, disabledBatch.payload.error?.message);
    assert.equal(disabledBatch.payload.disabled, 100);

    const createdKey = await request("/v1/seller/license-keys", {
      method: "POST", headers: sellerHeaders,
      body: JSON.stringify({ label: "test", durationUnit: "month", durationValue: 1, maxDevices: 1, cloudQuotaBytes: 50 * 1024 * 1024, features: ["backup", "updates"], reason: "automated test" })
    });
    assert.equal(createdKey.response.status, 201, createdKey.payload.error?.message);
    const invalidProofInstall = signedInstall(deviceKeys);
    invalidProofInstall.deviceProof = crypto.randomBytes(64).toString("base64url");
    const invalidProofRedeem = await request("/v1/licenses/redeem", {
      method: "POST", headers: bearer(first.session), body: JSON.stringify({ licenseKey: createdKey.payload.licenseKey, ...invalidProofInstall })
    });
    assert.equal(invalidProofRedeem.response.status, 401, "Invalid device proof must reject the complete redemption transaction.");
    const keyAfterInvalidProof = await request(`/v1/seller/license-keys/${createdKey.payload.id}`, { headers: sellerHeaders });
    assert.equal(keyAfterInvalidProof.payload.key.effective_status, "active", "Invalid proof must not consume the card key.");
    const install = signedInstall(deviceKeys);
    const redeemed = await request("/v1/licenses/redeem", {
      method: "POST", headers: bearer(first.session), body: JSON.stringify({ licenseKey: createdKey.payload.licenseKey, ...install })
    });
    assert.equal(redeemed.response.status, 200, redeemed.payload.error?.message);
    assert(redeemed.payload.entitlement.split(".").length === 3, "Signed entitlement was not returned.");
    assert(crypto.verify(null, Buffer.from(redeemed.payload.entitlement.split(".").slice(0, 2).join(".")), licenseKeys.publicKey,
      Buffer.from(redeemed.payload.entitlement.split(".")[2], "base64url")), "Entitlement signature is invalid.");
    const redeemedKeyStatus = await request(`/v1/seller/license-keys/${createdKey.payload.id}/status`, {
      method: "PATCH", headers: sellerHeaders, body: JSON.stringify({ status: "disabled", reason: "automated redeemed key check" })
    });
    assert.equal(redeemedKeyStatus.response.status, 409, "A redeemed key must not be enabled or disabled.");
    assert.equal(redeemedKeyStatus.payload.error?.code, "LICENSE_KEY_REDEEMED");

    const accountList = await request("/v1/seller/accounts?page=1&pageSize=10&search=cloud_owner", { headers: sellerHeaders });
    assert.equal(accountList.response.status, 200, accountList.payload.error?.message);
    assert.equal(accountList.payload.total, 1);
    assert.equal(accountList.payload.accounts[0].username, "cloud_owner");
    const accountDetail = await request(`/v1/seller/accounts/${first.account.id}`, { headers: sellerHeaders });
    assert.equal(accountDetail.response.status, 200, accountDetail.payload.error?.message);
    assert.equal(accountDetail.payload.devices.length, 1);
    const suspended = await request(`/v1/seller/accounts/${first.account.id}/status`, {
      method: "PATCH", headers: sellerHeaders,
      body: JSON.stringify({ status: "suspended", expectedStatus: "active", reason: "automated account suspension" })
    });
    assert.equal(suspended.response.status, 200, suspended.payload.error?.message);
    const staleAccountStatus = await request(`/v1/seller/accounts/${first.account.id}/status`, {
      method: "PATCH", headers: sellerHeaders,
      body: JSON.stringify({ status: "suspended", expectedStatus: "active", reason: "automated stale account status" })
    });
    assert.equal(staleAccountStatus.response.status, 409, "Account state changes must enforce the expected status.");
    const reactivated = await request(`/v1/seller/accounts/${first.account.id}/status`, {
      method: "PATCH", headers: sellerHeaders,
      body: JSON.stringify({ status: "active", expectedStatus: "suspended", reason: "automated account reactivation" })
    });
    assert.equal(reactivated.response.status, 200, reactivated.payload.error?.message);
    first.session = (await login("cloud_owner", "Cloud-owner-123")).session;
    const adjusted = await request(`/v1/seller/accounts/${first.account.id}/license`, {
      method: "PATCH", headers: sellerHeaders,
      body: JSON.stringify({ expectedVersion: 1, maxDevices: 2, cloudQuotaBytes: 80 * 1024 * 1024,
        features: ["backup", "updates"], updateChannel: "stable", reason: "automated license adjustment" })
    });
    assert.equal(adjusted.response.status, 200, adjusted.payload.error?.message);
    assert.equal(adjusted.payload.license.maxDevices, 2);
    const staleAdjustment = await request(`/v1/seller/accounts/${first.account.id}/license`, {
      method: "PATCH", headers: sellerHeaders,
      body: JSON.stringify({ expectedVersion: 1, maxDevices: 1, reason: "automated stale license adjustment" })
    });
    assert.equal(staleAdjustment.response.status, 409, "License adjustments must enforce the license version.");

    const replayedProof = await request("/v1/licenses/validate", {
      method: "POST", headers: bearer(first.session), body: JSON.stringify(install)
    });
    assert.equal(replayedProof.response.status, 409, "A device proof nonce must be one-time.");
    const refreshedEntitlement = await request("/v1/licenses/validate", {
      method: "POST", headers: bearer(first.session), body: JSON.stringify(signedInstall(deviceKeys, install))
    });
    assert.equal(refreshedEntitlement.response.status, 200, refreshedEntitlement.payload.error?.message);
    const wrongDeviceKey = await request("/v1/licenses/validate", {
      method: "POST", headers: bearer(first.session), body: JSON.stringify(signedInstall(crypto.generateKeyPairSync("ed25519"), install))
    });
    assert.equal(wrongDeviceKey.response.status, 403, "An existing install ID must reject a different device key.");
    const secondDeviceKeys = crypto.generateKeyPairSync("ed25519");
    const secondInstall = signedInstall(secondDeviceKeys, { installId: "test-install-id-0003", deviceName: "Second Test PC" });
    const secondDevice = await request("/v1/licenses/validate", {
      method: "POST", headers: bearer(first.session), body: JSON.stringify(secondInstall)
    });
    assert.equal(secondDevice.response.status, 200, secondDevice.payload.error?.message);
    const boundaryKey = await request("/v1/seller/license-keys", {
      method: "POST",
      headers: sellerHeaders,
      body: JSON.stringify({
        label: "device-boundary", durationUnit: "month", durationValue: 1, maxDevices: 2,
        cloudQuotaBytes: 80 * 1024 * 1024, features: ["backup", "updates"], reason: "device equality boundary"
      })
    });
    assert.equal(boundaryKey.response.status, 201);
    const thirdDeviceKeys = crypto.generateKeyPairSync("ed25519");
    const boundaryRedeem = await request("/v1/licenses/redeem", {
      method: "POST",
      headers: bearer(first.session),
      body: JSON.stringify({
        licenseKey: boundaryKey.payload.licenseKey,
        ...signedInstall(thirdDeviceKeys, { installId: "test-install-id-0004", deviceName: "Third Test PC" })
      })
    });
    assert.equal(boundaryRedeem.response.status, 409, "A new device must be rejected when active devices equal the new plan limit.");
    assert.equal(boundaryRedeem.payload.error?.code, "LICENSE_DEVICE_PLAN_TOO_SMALL");
    const boundaryKeyAfterFailure = await request(`/v1/seller/license-keys/${boundaryKey.payload.id}`, { headers: sellerHeaders });
    assert.equal(boundaryKeyAfterFailure.payload.key.effective_status, "active", "Device-limit failure must not consume the card key.");
    const tooSmallPlan = await request(`/v1/seller/accounts/${first.account.id}/license`, {
      method: "PATCH", headers: sellerHeaders,
      body: JSON.stringify({ expectedVersion: 2, maxDevices: 1, reason: "automated active device limit check" })
    });
    assert.equal(tooSmallPlan.response.status, 409, "Device limits must not be reduced below the active device count.");
    assert.equal(tooSmallPlan.payload.error?.code, "LICENSE_DEVICE_PLAN_TOO_SMALL");

    const second = await register("cloud_second", "Cloud-second-123");
    const reused = await request("/v1/licenses/redeem", {
      method: "POST", headers: bearer(second.session), body: JSON.stringify({ licenseKey: createdKey.payload.licenseKey, installId: "test-install-id-0002", appVersion: "1.0.0" })
    });
    assert.equal(reused.response.status, 409, "A redeemed card key must never be reusable.");

    const plaintext = Buffer.concat([Buffer.from("SQLite format 3\0"), crypto.randomBytes(512 * 1024)]);
    const encrypted = encryptBackup(plaintext, backupKeys.publicKey);
    const noFeatureBegin = await request("/v1/backups/begin", {
      method: "POST", headers: bearer(fixedAccount.session), body: JSON.stringify({
        installId: "fixed-install-id-0001", localDate: "2026-07-19", appVersion: "1.0.0", schemaVersion: 6,
        originalBytes: plaintext.length, expectedBytes: encrypted.storedBytes, chunkCount: encrypted.chunks.length,
        wrappedKey: encrypted.wrappedKey, keyVersion: "backup-v1"
      })
    });
    assert.equal(noFeatureBegin.response.status, 403, "Licenses without the backup feature must not start uploads.");
    assert.equal(noFeatureBegin.payload.error?.code, "BACKUP_FEATURE_REQUIRED");
    for (const localDate of ["2026-02-30", "2026-04-31", "2026-00-01", "0000-01-01"]) {
      const invalidDate = await request("/v1/backups/begin", {
        method: "POST", headers: bearer(first.session), body: JSON.stringify({
          installId: install.installId, localDate, appVersion: "1.0.0", schemaVersion: 6,
          originalBytes: plaintext.length, expectedBytes: encrypted.storedBytes, chunkCount: encrypted.chunks.length,
          wrappedKey: encrypted.wrappedKey, keyVersion: "backup-v1"
        })
      });
      assert.equal(invalidDate.response.status, 400, `${localDate} must be rejected instead of normalized.`);
      assert.equal(invalidDate.payload.error?.code, "BACKUP_DATE_INVALID");
    }
    const excessiveRatio = await request("/v1/backups/begin", {
      method: "POST", headers: bearer(first.session), body: JSON.stringify({
        installId: install.installId, localDate: "2026-07-17", appVersion: "1.0.0", schemaVersion: 6,
        originalBytes: 10100, expectedBytes: 100, chunkCount: 1,
        wrappedKey: encrypted.wrappedKey, keyVersion: "backup-v1"
      })
    });
    assert.equal(excessiveRatio.response.status, 413);
    assert.equal(excessiveRatio.payload.error?.code, "BACKUP_SIZE_LIMIT_EXCEEDED");
    const mismatchedBegin = await request("/v1/backups/begin", {
      method: "POST", headers: bearer(first.session), body: JSON.stringify({
        installId: install.installId, localDate: "2026-07-18", appVersion: "1.0.0", schemaVersion: 6,
        originalBytes: plaintext.length, expectedBytes: encrypted.storedBytes - 1, chunkCount: encrypted.chunks.length,
        wrappedKey: encrypted.wrappedKey, keyVersion: "backup-v1"
      })
    });
    assert.equal(mismatchedBegin.response.status, 201, mismatchedBegin.payload.error?.message);
    for (let index = 0; index < encrypted.ciphertexts.length; index += 1) {
      const response = await fetch(`${baseUrl}/v1/backups/${mismatchedBegin.payload.uploadId}/chunks/${index}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${first.session.accessToken}`, "x-backup-sha256": encrypted.chunks[index].sha256 },
        body: encrypted.ciphertexts[index]
      });
      assert.equal(response.status, index === encrypted.ciphertexts.length - 1 ? 413 : 200, await response.text());
    }
    const mismatchedComplete = await request(`/v1/backups/${mismatchedBegin.payload.uploadId}/complete`, {
      method: "POST", headers: bearer(first.session), body: JSON.stringify({ chunks: encrypted.chunks })
    });
    assert.equal(mismatchedComplete.response.status, 409, "Declared backup bytes must match the encrypted objects stored in R2.");
    assert.equal(mismatchedComplete.payload.error?.code, "BACKUP_CHUNK_MISSING", "The oversized final block must never reach R2.");
    const correctedRetry = await request("/v1/backups/begin", {
      method: "POST", headers: bearer(first.session), body: JSON.stringify({
        installId: install.installId, localDate: "2026-07-18", appVersion: "1.0.0", schemaVersion: 6,
        originalBytes: plaintext.length, expectedBytes: encrypted.storedBytes, chunkCount: encrypted.chunks.length,
        wrappedKey: encrypted.wrappedKey, keyVersion: "backup-v1"
      })
    });
    assert.equal(correctedRetry.response.status, 201, "A failed daily upload must be replaceable by a corrected retry.");

    const begin = await request("/v1/backups/begin", {
      method: "POST", headers: bearer(first.session), body: JSON.stringify({
        installId: install.installId, localDate: "2026-07-19", appVersion: "1.0.0", schemaVersion: 6,
        originalBytes: plaintext.length, expectedBytes: encrypted.storedBytes, chunkCount: encrypted.chunks.length,
        wrappedKey: encrypted.wrappedKey, keyVersion: "backup-v1"
      })
    });
    assert.equal(begin.response.status, 201, begin.payload.error?.message);
    for (let index = 0; index < encrypted.ciphertexts.length; index += 1) {
      const response = await fetch(`${baseUrl}/v1/backups/${begin.payload.uploadId}/chunks/${index}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${first.session.accessToken}`, "x-backup-sha256": encrypted.chunks[index].sha256 },
        body: encrypted.ciphertexts[index]
      });
      assert.equal(response.status, 200, await response.text());
    }
    const duplicateChunk = await fetch(`${baseUrl}/v1/backups/${begin.payload.uploadId}/chunks/0`, {
      method: "PUT", headers: { authorization: `Bearer ${first.session.accessToken}`, "x-backup-sha256": encrypted.chunks[0].sha256 }, body: encrypted.ciphertexts[0]
    });
    assert.equal(duplicateChunk.status, 200);
    assert.equal((await duplicateChunk.json()).duplicate, true);
    const differentChunk = Buffer.from(encrypted.ciphertexts[0]); differentChunk[0] ^= 1;
    const conflictChunk = await fetch(`${baseUrl}/v1/backups/${begin.payload.uploadId}/chunks/0`, {
      method: "PUT", headers: { authorization: `Bearer ${first.session.accessToken}`, "x-backup-sha256": crypto.createHash("sha256").update(differentChunk).digest("base64url") }, body: differentChunk
    });
    assert.equal(conflictChunk.status, 409, "A completed block is immutable within its upload session.");
    const complete = await request(`/v1/backups/${begin.payload.uploadId}/complete`, {
      method: "POST", headers: bearer(first.session), body: JSON.stringify({ chunks: encrypted.chunks })
    });
    assert.equal(complete.response.status, 200, complete.payload.error?.message);
    const missingInstallList = await request("/v1/backups", { headers: bearer(first.session) });
    assert.equal(missingInstallList.response.status, 400);
    assert.equal(missingInstallList.payload.error?.code, "INSTALL_ID_REQUIRED");
    const ownList = await request(`/v1/backups?installId=${encodeURIComponent(install.installId)}`, { headers: bearer(first.session) });
    assert.equal(ownList.response.status, 200);
    assert(ownList.payload.backups.some((row) => row.id === begin.payload.uploadId));
    const otherDeviceList = await request(`/v1/backups?installId=${encodeURIComponent(secondInstall.installId)}`, { headers: bearer(first.session) });
    assert.equal(otherDeviceList.response.status, 200);
    assert.equal(otherDeviceList.payload.backups.length, 0, "A device list must not expose another device's backups.");
    const crossDeviceDownload = await request(`/v1/backups/${begin.payload.uploadId}/download?installId=${encodeURIComponent(secondInstall.installId)}`, { headers: bearer(first.session) });
    assert.equal(crossDeviceDownload.response.status, 404, "A device must not download another device's backup.");

    const featureRevocationBegin = await request("/v1/backups/begin", {
      method: "POST", headers: bearer(first.session), body: JSON.stringify({
        installId: install.installId, localDate: "2026-07-20", appVersion: "1.0.0", schemaVersion: 6,
        originalBytes: plaintext.length, expectedBytes: encrypted.storedBytes, chunkCount: encrypted.chunks.length,
        wrappedKey: encrypted.wrappedKey, keyVersion: "backup-v1"
      })
    });
    assert.equal(featureRevocationBegin.response.status, 201);
    const removeBackupFeature = await request(`/v1/seller/accounts/${first.account.id}/license`, {
      method: "PATCH", headers: sellerHeaders,
      body: JSON.stringify({ expectedVersion: 2, features: ["updates"], reason: "test mid-upload backup feature revocation" })
    });
    assert.equal(removeBackupFeature.response.status, 200, removeBackupFeature.payload.error?.message);
    const featureRevokedChunk = await fetch(`${baseUrl}/v1/backups/${featureRevocationBegin.payload.uploadId}/chunks/0`, {
      method: "PUT",
      headers: { authorization: `Bearer ${first.session.accessToken}`, "x-backup-sha256": encrypted.chunks[0].sha256 },
      body: encrypted.ciphertexts[0]
    });
    assert.equal(featureRevokedChunk.status, 403, "Removing backup entitlement during upload must block the next chunk.");
    assert.equal((await featureRevokedChunk.json()).error?.code, "BACKUP_FEATURE_REQUIRED");
    const restoreBackupFeature = await request(`/v1/seller/accounts/${first.account.id}/license`, {
      method: "PATCH", headers: sellerHeaders,
      body: JSON.stringify({ expectedVersion: 3, features: ["backup", "updates"], reason: "restore backup after revocation test" })
    });
    assert.equal(restoreBackupFeature.response.status, 200, restoreBackupFeature.payload.error?.message);

    const deviceRevocationBegin = await request("/v1/backups/begin", {
      method: "POST", headers: bearer(first.session), body: JSON.stringify({
        installId: secondInstall.installId, localDate: "2026-07-21", appVersion: "1.0.0", schemaVersion: 6,
        originalBytes: plaintext.length, expectedBytes: encrypted.storedBytes, chunkCount: encrypted.chunks.length,
        wrappedKey: encrypted.wrappedKey, keyVersion: "backup-v1"
      })
    });
    assert.equal(deviceRevocationBegin.response.status, 201);
    const sellerDevices = await request("/v1/seller/devices?page=1&pageSize=10&search=Test", { headers: sellerHeaders });
    assert.equal(sellerDevices.response.status, 200, sellerDevices.payload.error?.message);
    assert(sellerDevices.payload.total >= 2, "The paginated seller device list must include activated devices.");
    const deactivateSecond = await request(`/v1/seller/devices/${sellerDevices.payload.devices.find((row) => row.install_id === secondInstall.installId).id}/deactivate`, {
      method: "POST", headers: sellerHeaders, body: JSON.stringify({ reason: "automated device deactivation" })
    });
    assert.equal(deactivateSecond.response.status, 200, deactivateSecond.payload.error?.message);
    const deviceRevokedChunk = await fetch(`${baseUrl}/v1/backups/${deviceRevocationBegin.payload.uploadId}/chunks/0`, {
      method: "PUT",
      headers: { authorization: `Bearer ${first.session.accessToken}`, "x-backup-sha256": encrypted.chunks[0].sha256 },
      body: encrypted.ciphertexts[0]
    });
    assert.equal(deviceRevokedChunk.status, 403, "Deactivating a device during upload must block the next chunk.");
    assert.equal((await deviceRevokedChunk.json()).error?.code, "DEVICE_NOT_ACTIVE");
    const concurrentDeviceKeys = crypto.generateKeyPairSync("ed25519");
    const concurrentInstall = signedInstall(concurrentDeviceKeys, { installId: "test-install-id-concurrent", deviceName: "Concurrent Test PC" });
    const concurrentActivation = await request("/v1/licenses/validate", {
      method: "POST", headers: bearer(first.session), body: JSON.stringify(concurrentInstall)
    });
    assert.equal(concurrentActivation.response.status, 200, concurrentActivation.payload.error?.message);
    const concurrentDeactivations = await Promise.all([1, 2].map(() => request(`/v1/devices/${encodeURIComponent(concurrentActivation.payload.device.id)}/deactivate`, {
      method: "POST", headers: bearer(first.session), body: JSON.stringify({ recoveryCode: first.recoveryCode, installId: install.installId })
    })));
    assert.equal(concurrentDeactivations.filter((item) => item.response.status === 200).length, 1, "Concurrent self-unbind requests must produce one successful deactivation.");
    assert.equal(concurrentDeactivations.filter((item) => item.response.status === 409).length, 1, "A repeated concurrent self-unbind must be rejected without consuming another sequence.");

    const mismatchPlaintextBegin = await request("/v1/backups/begin", {
      method: "POST", headers: bearer(first.session), body: JSON.stringify({
        installId: install.installId, localDate: "2026-07-22", appVersion: "1.0.0", schemaVersion: 6,
        originalBytes: plaintext.length - 1, expectedBytes: encrypted.storedBytes, chunkCount: encrypted.chunks.length,
        wrappedKey: encrypted.wrappedKey, keyVersion: "backup-v1"
      })
    });
    assert.equal(mismatchPlaintextBegin.response.status, 201);
    for (let index = 0; index < encrypted.ciphertexts.length; index += 1) {
      const response = await fetch(`${baseUrl}/v1/backups/${mismatchPlaintextBegin.payload.uploadId}/chunks/${index}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${first.session.accessToken}`, "x-backup-sha256": encrypted.chunks[index].sha256 },
        body: encrypted.ciphertexts[index]
      });
      assert.equal(response.status, 200, await response.text());
    }
    const mismatchPlaintextComplete = await request(`/v1/backups/${mismatchPlaintextBegin.payload.uploadId}/complete`, {
      method: "POST", headers: bearer(first.session), body: JSON.stringify({ chunks: encrypted.chunks })
    });
    assert.equal(mismatchPlaintextComplete.response.status, 200);
    const mismatchPlaintextDownload = await fetch(`${baseUrl}/v1/backups/${mismatchPlaintextBegin.payload.uploadId}/download?installId=${encodeURIComponent(install.installId)}`, {
      headers: { authorization: `Bearer ${first.session.accessToken}` }
    });
    assert.equal(mismatchPlaintextDownload.status, 200);
    const declaredPlaintextBytes = Number(mismatchPlaintextDownload.headers.get("x-backup-original-bytes"));
    assert.equal(declaredPlaintextBytes, plaintext.length - 1);
    let mismatchPlaintextBody = null;
    let mismatchPlaintextError = null;
    try {
      mismatchPlaintextBody = Buffer.from(await mismatchPlaintextDownload.arrayBuffer());
    } catch (error) {
      mismatchPlaintextError = error;
    }
    assert(
      mismatchPlaintextError || mismatchPlaintextBody.length < declaredPlaintextBytes,
      "Actual plaintext beyond the declaration must terminate before a complete declared-length body is delivered."
    );
    const shortPlaintextBegin = await request("/v1/backups/begin", {
      method: "POST", headers: bearer(first.session), body: JSON.stringify({
        installId: install.installId, localDate: "2026-07-23", appVersion: "1.0.0", schemaVersion: 6,
        originalBytes: plaintext.length + 1, expectedBytes: encrypted.storedBytes, chunkCount: encrypted.chunks.length,
        wrappedKey: encrypted.wrappedKey, keyVersion: "backup-v1"
      })
    });
    assert.equal(shortPlaintextBegin.response.status, 201);
    for (let index = 0; index < encrypted.ciphertexts.length; index += 1) {
      const response = await fetch(`${baseUrl}/v1/backups/${shortPlaintextBegin.payload.uploadId}/chunks/${index}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${first.session.accessToken}`, "x-backup-sha256": encrypted.chunks[index].sha256 },
        body: encrypted.ciphertexts[index]
      });
      assert.equal(response.status, 200, await response.text());
    }
    const shortPlaintextComplete = await request(`/v1/backups/${shortPlaintextBegin.payload.uploadId}/complete`, {
      method: "POST", headers: bearer(first.session), body: JSON.stringify({ chunks: encrypted.chunks })
    });
    assert.equal(shortPlaintextComplete.response.status, 200);
    const shortPlaintextDownload = await fetch(`${baseUrl}/v1/backups/${shortPlaintextBegin.payload.uploadId}/download?installId=${encodeURIComponent(install.installId)}`, {
      headers: { authorization: `Bearer ${first.session.accessToken}` }
    });
    const shortDeclaredBytes = Number(shortPlaintextDownload.headers.get("x-backup-original-bytes"));
    let shortPlaintextBody = null;
    let shortPlaintextError = null;
    try {
      shortPlaintextBody = Buffer.from(await shortPlaintextDownload.arrayBuffer());
    } catch (error) {
      shortPlaintextError = error;
    }
    assert(
      shortPlaintextError || shortPlaintextBody.length < shortDeclaredBytes,
      "Actual plaintext below the declaration must terminate before a complete declared-length body is delivered."
    );
    const sellerBackups = await request("/v1/seller/backups?page=1&pageSize=10&search=cloud_owner", { headers: sellerHeaders });
    assert.equal(sellerBackups.response.status, 200, sellerBackups.payload.error?.message);
    assert(sellerBackups.payload.total >= 2);
    assert(sellerBackups.payload.backups.some((row) => row.id === begin.payload.uploadId));
    const groupedBackups = await request("/v1/seller/backups?groupBy=account&page=1&pageSize=10&search=cloud_owner", { headers: sellerHeaders });
    assert.equal(groupedBackups.response.status, 200, groupedBackups.payload.error?.message);
    assert.equal(groupedBackups.payload.groupBy, "account");
    assert(groupedBackups.payload.groups.some((row) => row.username === "cloud_owner" && Number(row.backupCount) >= 2), "Grouped backups must aggregate by customer account.");
    const accountBackups = await request(`/v1/seller/accounts/${first.account.id}/backups?page=1&pageSize=10`, { headers: sellerHeaders });
    assert.equal(accountBackups.response.status, 200, accountBackups.payload.error?.message);
    assert(accountBackups.payload.backups.some((row) => row.id === begin.payload.uploadId), "Account backup detail must return only that customer's backups.");
    const sellerReleases = await request("/v1/seller/releases?page=1&pageSize=10", { headers: sellerHeaders });
    assert.equal(sellerReleases.response.status, 200, sellerReleases.payload.error?.message);
    assert(Array.isArray(sellerReleases.payload.releases));
    const dashboard = await request("/v1/seller/dashboard", { headers: sellerHeaders });
    assert.equal(dashboard.response.status, 200, dashboard.payload.error?.message);
    assert(dashboard.payload.keys.total >= 102 && dashboard.payload.devices.total >= 2);
    const system = await request("/v1/seller/system", { headers: sellerHeaders });
    assert.equal(system.response.status, 200, system.payload.error?.message);
    assert.equal(system.payload.database, true);
    const adjustmentAudit = await request("/v1/seller/audit?page=1&pageSize=10&action=license-adjusted", { headers: sellerHeaders });
    assert.equal(adjustmentAudit.response.status, 200, adjustmentAudit.payload.error?.message);
    assert.equal(adjustmentAudit.payload.total, 3, "Every successful license transaction must create exactly one matching audit row.");
    assert.equal(adjustmentAudit.payload.audit[0].target_type, "account-license");

    const missingInstallDownload = await fetch(`${baseUrl}/v1/backups/${begin.payload.uploadId}/download`, { headers: { authorization: `Bearer ${first.session.accessToken}` } });
    assert.equal(missingInstallDownload.status, 400);
    const customerDownload = await fetch(`${baseUrl}/v1/backups/${begin.payload.uploadId}/download?installId=${encodeURIComponent(install.installId)}`, { headers: { authorization: `Bearer ${first.session.accessToken}` } });
    assert.equal(customerDownload.status, 200);
    assert.equal(Number(customerDownload.headers.get("x-backup-original-bytes")), plaintext.length);
    assert(Buffer.from(await customerDownload.arrayBuffer()).equals(plaintext), "Customer restore did not reproduce the SQLite bytes.");
    const sellerDownload = await fetch(`${baseUrl}/v1/seller/backups/${begin.payload.uploadId}/download?reason=automated-test`, { headers: { "x-seller-test-token": "seller-test-token" } });
    assert.equal(sellerDownload.status, 200);
    assert(Buffer.from(await sellerDownload.arrayBuffer()).equals(plaintext), "Seller plaintext download did not reproduce the SQLite bytes.");
    const restorePackageResponse = await fetch(`${baseUrl}/v1/seller/backups/${begin.payload.uploadId}/restore-package`, {
      method: "POST", headers: sellerHeaders, body: JSON.stringify({ reason: "automated restore",protocolVersion:3 })
    });
    const restorePackageText = await restorePackageResponse.text();
    assert.equal(restorePackageResponse.status, 201, restorePackageText);
    const restorePackage = JSON.parse(restorePackageText);
    assert.equal(restorePackage.format, "BMRESTORE-V3");
    const restoreHeaders = { authorization: `Bearer ${restorePackage.token}` };
    assert.equal((await fetch(`${baseUrl}/v1/restores/${restorePackage.token}/download`)).status, 410, "V3 tokens cannot be used in a URL.");
    const restored = await fetch(`${baseUrl}/v1/restores/v3/download`, { headers: restoreHeaders });
    assert.equal(restored.status, 200);
    assert(Buffer.from(await restored.arrayBuffer()).equals(plaintext), "One-time restore package did not reproduce the SQLite bytes.");
    assert.equal((await fetch(`${baseUrl}/v1/restores/v3/download`, { headers: restoreHeaders })).status, 409, "An active restore lease must reject a parallel download.");
    const restoreComplete = await fetch(`${baseUrl}/v1/restores/v3/complete`, { method: "POST", headers: restoreHeaders });
    assert.equal(restoreComplete.status, 200, await restoreComplete.text());
    assert.equal((await fetch(`${baseUrl}/v1/restores/v3/complete`, { method: "POST", headers: restoreHeaders })).status, 200, "Restore completion must be idempotent for client retries.");
    assert.equal((await fetch(`${baseUrl}/v1/restores/v3/download`, { headers: restoreHeaders })).status, 410, "Completed restore packages must reject every later download.");

    const reserveBytes = 50 * 1024 * 1024;
    const quotaAttempts = await Promise.all(["2026-07-30", "2026-07-31"].map((localDate) => request("/v1/backups/begin", {
      method: "POST",
      headers: bearer(first.session),
      body: JSON.stringify({
        installId: install.installId,
        localDate,
        appVersion: "1.0.0",
        schemaVersion: 6,
        originalBytes: reserveBytes,
        expectedBytes: reserveBytes,
        chunkCount: 1,
        wrappedKey: encrypted.wrappedKey,
        keyVersion: "backup-v1"
      })
    })));
    assert.deepEqual(quotaAttempts.map((item) => item.response.status).sort(), [201, 409], "Concurrent upload reservations must never exceed the account quota.");
    const quotaRejected = quotaAttempts.find((item) => item.response.status === 409);
    assert.equal(quotaRejected.payload.error?.code, "CLOUD_QUOTA_EXCEEDED");
    const usageAfterReservation = await request(`/v1/backups?installId=${encodeURIComponent(install.installId)}`, { headers: bearer(first.session) });
    assert.equal(usageAfterReservation.response.status, 200);
    assert.equal(usageAfterReservation.payload.occupiedBytes,
      usageAfterReservation.payload.committedBytes + usageAfterReservation.payload.reservedBytes);
    assert.equal(usageAfterReservation.payload.usedBytes, usageAfterReservation.payload.committedBytes, "usedBytes must remain the backward-compatible committed usage field.");
    assert(usageAfterReservation.payload.occupiedBytes <= usageAfterReservation.payload.quotaBytes);
    const lowerQuota = await request(`/v1/seller/accounts/${first.account.id}/license`, {
      method: "PATCH",
      headers: sellerHeaders,
      body: JSON.stringify({ expectedVersion: 4, cloudQuotaBytes: 10 * 1024 * 1024, reason: "quota integrity regression" })
    });
    assert.equal(lowerQuota.response.status, 409, "Quota reductions below committed plus reserved usage must roll back.");
    assert.equal(lowerQuota.payload.error?.code, "CLOUD_QUOTA_PLAN_TOO_SMALL");
    const lowQuotaKey = await request("/v1/seller/license-keys", {
      method: "POST",
      headers: sellerHeaders,
      body: JSON.stringify({
        label: "low-quota", durationUnit: "month", durationValue: 1, maxDevices: 2,
        cloudQuotaBytes: 10 * 1024 * 1024, features: ["backup", "updates"], reason: "quota redemption rollback"
      })
    });
    assert.equal(lowQuotaKey.response.status, 201);
    const lowQuotaRedeem = await request("/v1/licenses/redeem", {
      method: "POST",
      headers: bearer(first.session),
      body: JSON.stringify({ licenseKey: lowQuotaKey.payload.licenseKey, ...signedInstall(deviceKeys, install) })
    });
    assert.equal(lowQuotaRedeem.response.status, 409, "Low-quota card redemption must roll back while occupied usage is higher.");
    assert.equal(lowQuotaRedeem.payload.error?.code, "CLOUD_QUOTA_PLAN_TOO_SMALL");
    const lowQuotaKeyAfterFailure = await request(`/v1/seller/license-keys/${lowQuotaKey.payload.id}`, { headers: sellerHeaders });
    assert.equal(lowQuotaKeyAfterFailure.payload.key.effective_status, "active", "Quota failure must not consume the card key.");

    const refreshAttempts = await Promise.all([1, 2].map(() => request("/v1/sessions/refresh", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: first.session.refreshToken })
    })));
    const refreshStatuses = refreshAttempts.map((item) => item.response.status).sort();
    assert.deepEqual(refreshStatuses, [200, 401], "A refresh token must be consumed atomically and reject concurrent replay.");

    const loggedIn = await login("cloud_owner", "Cloud-owner-123");
    assert(loggedIn.session.accessToken, "Cloud login failed after activation.");
    const credentialReset = await request(`/v1/seller/accounts/${first.account.id}/credentials/reset`, {
      method: "POST", headers: sellerHeaders, body: JSON.stringify({ reason: "automated credential reset regression" })
    });
    assert.equal(credentialReset.response.status, 201, credentialReset.payload.error?.message);
    assert(credentialReset.payload.temporaryPassword && credentialReset.payload.recoveryCode, "Credential reset must return one-time secrets.");
    assert(!JSON.stringify(credentialReset.payload).includes("password_hash") && !JSON.stringify(credentialReset.payload).includes("recovery_hash"), "Credential reset response must not expose hashes.");
    const temporaryLogin = await login("cloud_owner", credentialReset.payload.temporaryPassword);
    assert.equal(temporaryLogin.account.mustChangePassword, true, "Temporary credentials must require first-login password change.");
    const nextSalt = crypto.randomBytes(24).toString("base64url");
    const changedPassword = await request("/v1/accounts/change-password", {
      method: "POST", headers: bearer(temporaryLogin.session),
      body: JSON.stringify({ authSalt: nextSalt, authKdf: "scrypt-v1", passwordVerifier: passwordVerifier("Cloud-owner-New-123", nextSalt) })
    });
    assert.equal(changedPassword.response.status, 200, changedPassword.payload.error?.message);
    assert.equal(changedPassword.payload.account.mustChangePassword, false);
    const afterPasswordChange = await login("cloud_owner", "Cloud-owner-New-123");
    assert(afterPasswordChange.session.accessToken, "The password changed after a temporary credential reset must work.");
    const revoke = await request(`/v1/seller/accounts/${first.account.id}/revoke`, {
      method: "POST", headers: sellerHeaders, body: JSON.stringify({ reason: "automated revoke" })
    });
    assert.equal(revoke.response.status, 200);
    const afterRevoke = await request("/v1/licenses/validate", {
      method: "POST", headers: bearer(loggedIn.session), body: JSON.stringify(signedInstall(deviceKeys, install))
    });
    assert([401, 403].includes(afterRevoke.response.status), "Revoked license must not validate.");

    const oversizedAuth = await chunkedRequest("/v1/accounts/login-challenge", [
      Buffer.alloc(8192, 0x61), Buffer.alloc(8192, 0x61), Buffer.alloc(8192, 0x61), Buffer.alloc(8192, 0x61)
    ]);
    assert.equal(oversizedAuth.status, 413, "Chunked authentication bodies must be rejected by actual byte count without Content-Length.");
    assert.equal(JSON.parse(oversizedAuth.body).error?.code, "BODY_TOO_LARGE");

    console.log("CLOUD_SERVICE_TEST_PASS");
  } finally {
    await stopProcessTree(child);
    await assertPortReleased(port, "cloud service port");
    await assertPortReleased(port + 10000, "cloud service inspector port");
    await removeWithRetry(runtimeRoot);
    assertPathRemoved(runtimeRoot, "cloud service runtime root");
    if (workerLog && process.env.BUSINESS_MANAGER_TEST_DEBUG === "1") console.error(workerLog);
  }
})().catch((error) => {
  fs.rmSync(runtimeRoot, { recursive: true, force: true });
  console.error(error);
  process.exit(1);
});
