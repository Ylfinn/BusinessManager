const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const { Miniflare } = require("./miniflare-test-runtime");
const { unstable_splitSqlQuery: splitSqlQuery } = require("../cloud/worker/node_modules/wrangler");

const ROOT = path.join(__dirname, "..");
const WORKER_ROOT = path.join(ROOT, "cloud", "worker");
const MIGRATIONS_ROOT = path.join(WORKER_ROOT, "migrations");
const BASE_URL = "https://c-security-test.dashboard.test";
const ACCOUNT_ID = "dashboard-security-account";
const INSTALL_ID = "install_dashboard_security_001";
const SECONDARY_INSTALL_ID = "install_dashboard_security_002";
const AUTH_TOKEN_PEPPER = "dashboard-security-auth-token-pepper";
const PASSWORD_PEPPER = "dashboard-security-password-pepper";
const RECOVERY_PEPPER = "dashboard-security-recovery-pepper";
const PASSWORD_VERIFIER = "dashboard_security_password_verifier_000000000001";
const RECOVERED_PASSWORD_VERIFIER = "dashboard_security_recovered_password_verifier_000001";
const RECOVERY_CODE = "BC-23456-789AB-CDEFG-HJKLM";
const DASHBOARD_MODULES = [
  "dashboardBootstrap",
  "inventorySituation", "inventoryWarn", "dailySales", "dailySalesItemSummary", "salesRanking", "salesRepStats",
  "merchandisingStats", "customerArrears", "customerAccounts", "commissionStats", "financeAnnualSummary",
  "mobileOrders", "mobileReturns", "mobileCustomers", "goodsManage", "inventoryMaintain", "stockHistory",
  "financeBalances", "financeLedger", "auditLog"
];

function base64Url(value) {
  return Buffer.from(value).toString("base64url");
}

function hmac(value) {
  return hmacWith(AUTH_TOKEN_PEPPER, value);
}

function hmacWith(secret, value) {
  return crypto.createHmac("sha256", secret).update(String(value)).digest("base64url");
}

function normalizeRecoveryCode(value) {
  return String(value || "").normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function base32Bytes(value) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const character of String(value || "").toUpperCase().replace(/=+$/g, "")) {
    const index = alphabet.indexOf(character);
    assert(index >= 0, `Unexpected base32 character: ${character}`);
    bits += index.toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let offset = 0; offset + 8 <= bits.length; offset += 8) {
    bytes.push(Number.parseInt(bits.slice(offset, offset + 8), 2));
  }
  return Buffer.from(bytes);
}

function totpCode(secret, timestamp = Date.now()) {
  const counter = BigInt(Math.floor(timestamp / 30000));
  const counterBytes = Buffer.alloc(8);
  counterBytes.writeBigUInt64BE(counter);
  const digest = crypto.createHmac("sha1", base32Bytes(secret)).update(counterBytes).digest();
  const offset = digest[digest.length - 1] & 15;
  const binary = ((digest[offset] & 127) << 24)
    | (digest[offset + 1] << 16)
    | (digest[offset + 2] << 8)
    | digest[offset + 3];
  return String(binary % 1000000).padStart(6, "0");
}

function invalidTotpCode(secret) {
  const now = Date.now();
  const nearbyValidCodes = new Set([-2, -1, 0, 1, 2].map((offset) => totpCode(secret, now + offset * 30000)));
  for (let value = 0; value < 1000000; value += 1) {
    const candidate = String(value).padStart(6, "0");
    if (!nearbyValidCodes.has(candidate)) return candidate;
  }
  throw new Error("Unable to construct an invalid TOTP code.");
}

async function jsonResponse(response) {
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch (_error) {
    throw new Error(`Expected JSON from ${response.url || "Worker"}, received: ${text.slice(0, 300)}`);
  }
  return { response, payload };
}

async function dispatchJson(mf, pathname, options = {}) {
  const headers = new Headers(options.headers || {});
  headers.set("accept", "application/json");
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (options.proxy !== false) headers.set("x-dashboard-proxy-secret", "dashboard-security-proxy-secret");
  headers.set("x-dashboard-host", options.host || new URL(BASE_URL).hostname);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  const response = await mf.dispatchFetch(`${BASE_URL}${pathname}`, {
    method: options.method || (options.body === undefined ? "GET" : "POST"),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  return jsonResponse(response);
}

function assertApiError(result, status, code) {
  assert.equal(result.response.status, status, `Expected HTTP ${status}, received ${result.response.status}: ${JSON.stringify(result.payload)}`);
  assert.equal(result.payload?.error?.code, code, `Expected ${code}, received ${JSON.stringify(result.payload)}`);
}

async function reauthenticate(mf, token) {
  const challenge = await dispatchJson(mf, "/v1/accounts/login-challenge", {
    body: { username: "security-owner" },
    proxy: false
  });
  assert.equal(challenge.response.status, 200, JSON.stringify(challenge.payload));
  const response = await dispatchJson(mf, "/v1/dashboard/security/reauth", {
    token,
    body: {
      challengeId: challenge.payload.challengeId,
      authSalt: challenge.payload.authSalt,
      authKdf: challenge.payload.authKdf,
      passwordVerifier: PASSWORD_VERIFIER
    }
  });
  assert.equal(response.response.status, 200, JSON.stringify(response.payload));
  assert(response.payload.verifiedAt, "Password step-up must return its verification time.");
  return response.payload.verifiedAt;
}

function pbkdf2Verifier(password, salt) {
  return crypto.pbkdf2Sync(String(password), Buffer.from(String(salt), "base64url"), 120000, 32, "sha256")
    .toString("base64url");
}

async function loginAttempt(mf, password) {
  const challenge = await dispatchJson(mf, "/v1/accounts/login-challenge", {
    body: { username: "security-owner" },
    proxy: false
  });
  if (challenge.response.status !== 200) return challenge;
  assert.equal(challenge.payload.authKdf, "pbkdf2-v1",
    "Seller-issued temporary credentials must use the supported PBKDF2 transition KDF.");
  return dispatchJson(mf, "/v1/accounts/login", {
    proxy: false,
    body: {
      username: "security-owner",
      challengeId: challenge.payload.challengeId,
      authSalt: challenge.payload.authSalt,
      authKdf: challenge.payload.authKdf,
      passwordVerifier: pbkdf2Verifier(password, challenge.payload.authSalt)
    }
  });
}

async function sellerCredentialReset(mf, reason) {
  const result = await dispatchJson(mf, `/v1/seller/accounts/${ACCOUNT_ID}/credentials/reset`, {
    headers: { "x-seller-test-token": "dashboard-security-seller-token" },
    body: { reason }
  });
  assert.equal(result.response.status, 201, JSON.stringify(result.payload));
  assert(result.payload.temporaryPassword && result.payload.recoveryCode,
    "Seller credential reset must return one-time credentials.");
  return result.payload;
}

const rawStatement = Symbol("raw-d1-statement");

function createReadGate(expectedReaders) {
  let readers = 0;
  let signalReady;
  let signalRelease;
  const ready = new Promise((resolve) => { signalReady = resolve; });
  const released = new Promise((resolve) => { signalRelease = resolve; });
  return {
    ready,
    release: () => signalRelease(),
    async pause() {
      readers += 1;
      if (readers === expectedReaders) signalReady();
      await released;
    }
  };
}

async function waitForGate(gate, label) {
  let timer;
  try {
    await Promise.race([
      gate.ready,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}.`)), 5000);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function wrapStatement(statement, gate, shouldPause) {
  return {
    [rawStatement]: statement,
    bind(...values) {
      return wrapStatement(statement.bind(...values), gate, shouldPause);
    },
    async first(...values) {
      const row = await statement.first(...values);
      if (shouldPause) await gate.pause();
      return row;
    },
    run(...values) {
      return statement.run(...values);
    },
    all(...values) {
      return statement.all(...values);
    },
    raw(...values) {
      return statement.raw(...values);
    }
  };
}

function pausableDatabase(db, gate, options = {}) {
  return {
    prepare(sql) {
      const accountSessionRead = /FROM cloud_session s JOIN account a ON a\.id = s\.account_id\s+WHERE s\.access_hash = \?/m.test(sql);
      const refreshSessionRead = options.pauseRefresh === true
        && /WHERE s\.refresh_hash = \? AND s\.revoked_at IS NULL/m.test(sql);
      return wrapStatement(db.prepare(sql), gate, accountSessionRead || refreshSessionRead);
    },
    batch(statements) {
      return db.batch(statements.map((statement) => statement[rawStatement] || statement));
    },
    exec(sql) {
      return db.exec(sql);
    }
  };
}

async function directPasswordChange(handleAuth, env, token, body, ip) {
  const request = new Request(`${BASE_URL}/v1/accounts/change-password`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "cf-connecting-ip": ip
    },
    body: JSON.stringify(body)
  });
  try {
    const response = await handleAuth(request, env, "/v1/accounts/change-password");
    return { ...(await jsonResponse(response)), error: null };
  } catch (error) {
    return { response: null, payload: null, error };
  }
}

async function directSessionRefresh(handleAuth, env, refreshToken, ip) {
  const request = new Request(`${BASE_URL}/v1/sessions/refresh`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": ip
    },
    body: JSON.stringify({ refreshToken })
  });
  try {
    const response = await handleAuth(request, env, "/v1/sessions/refresh");
    return { ...(await jsonResponse(response)), error: null };
  } catch (error) {
    return { response: null, payload: null, error };
  }
}

async function signedEnvelope(privateKey, pathname, payload, nonce = crypto.randomBytes(24).toString("base64url"), installId = INSTALL_ID) {
  const proofTimestamp = new Date().toISOString();
  const bodyHash = base64Url(await crypto.webcrypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(payload))
  ));
  const proof = {
    installId,
    bodyHash,
    proofTimestamp,
    proofNonce: nonce
  };
  const message = JSON.stringify({
    method: "POST",
    pathname,
    installId: proof.installId,
    bodyHash: proof.bodyHash,
    proofTimestamp: proof.proofTimestamp,
    proofNonce: proof.proofNonce
  });
  proof.signature = base64Url(await crypto.webcrypto.subtle.sign(
    "Ed25519",
    privateKey,
    new TextEncoder().encode(message)
  ));
  return { payload, deviceProof: proof };
}

async function applyMigrations(db, beforeMigration = null) {
  const migrations = fs.readdirSync(MIGRATIONS_ROOT)
    .filter((name) => /^\d{4}_.+\.sql$/.test(name))
    .sort();
  assert.deepEqual(
    migrations.filter((name) => Number(name.slice(0, 4)) >= 10 && Number(name.slice(0, 4)) <= 16).map((name) => name.slice(0, 4)),
    ["0010", "0011", "0012", "0013", "0014", "0015", "0016"],
    "Dashboard and remediation migrations must be present and ordered."
  );
  for (const migration of migrations) {
    if (beforeMigration) await beforeMigration(migration, db);
    const statements = splitSqlQuery(fs.readFileSync(path.join(MIGRATIONS_ROOT, migration), "utf8"));
    await db.batch(statements.map((statement) => db.prepare(statement)));
  }
}

async function seedDatabase(db, publicKeyJwk, secondaryPublicKeyJwk) {
  const now = "2026-09-05T00:00:00.000Z";
  const accessToken = "access-token-dashboard-security-primary";
  const refreshToken = "refresh-token-dashboard-security-primary";
  const noPasswordAccessToken = "access-token-dashboard-security-no-password";
  const noPasswordRefreshToken = "refresh-token-dashboard-security-no-password";
  const passwordVerifiedAt = "2026-08-01T12:34:56.000Z";

  await db.batch([
    db.prepare(`INSERT INTO account
      (id, username, username_key, auth_salt, password_hash, recovery_hash, status, created_at, updated_at, unlicensed_expires_at)
      VALUES (?, 'security-owner', 'security-owner', 'test-auth-salt-value-000001', ?, ?,
        'active', ?, ?, '2099-01-01T00:00:00.000Z')`).bind(
      ACCOUNT_ID,
      hmacWith(PASSWORD_PEPPER, PASSWORD_VERIFIER),
      hmacWith(RECOVERY_PEPPER, normalizeRecoveryCode(RECOVERY_CODE)),
      now,
      now
    ),
    db.prepare(`INSERT INTO account_license
      (account_id, status, perpetual, expires_at, max_devices, cloud_quota_bytes, features_json,
       update_channel, last_duration_unit, last_duration_value, version, updated_at)
      VALUES (?, 'active', 1, NULL, 10, 524288000, '["remoteDashboard"]', 'stable', 'permanent', 1, 1, ?)`)
      .bind(ACCOUNT_ID, now),
    db.prepare(`INSERT INTO cloud_session
      (id, account_id, family_id, access_hash, refresh_hash, access_expires_at, refresh_expires_at, created_at, updated_at)
      VALUES ('session-primary', ?, 'session-primary', ?, ?, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', ?, ?)`)
      .bind(ACCOUNT_ID, hmac(accessToken), hmac(refreshToken), now, now),
    db.prepare(`INSERT INTO cloud_session
      (id, account_id, family_id, access_hash, refresh_hash, access_expires_at, refresh_expires_at, created_at, updated_at)
      VALUES ('session-no-password', ?, 'session-no-password', ?, ?, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', ?, ?)`)
      .bind(ACCOUNT_ID, hmac(noPasswordAccessToken), hmac(noPasswordRefreshToken), now, now),
    db.prepare(`INSERT INTO dashboard_password_session (session_id, account_id, verified_at, updated_at)
      VALUES ('session-primary', ?, ?, ?)`)
      .bind(ACCOUNT_ID, passwordVerifiedAt, passwordVerifiedAt),
    db.prepare(`INSERT INTO device
      (id, account_id, install_id, name, platform, arch, app_version, status, activated_at, last_seen_at, public_key_jwk)
      VALUES ('device-dashboard-security', ?, ?, 'Security test desktop', 'win32', 'x64', '0.1.18', 'active', ?, ?, ?)`)
      .bind(ACCOUNT_ID, INSTALL_ID, now, now, JSON.stringify(publicKeyJwk)),
    db.prepare(`INSERT INTO device
      (id, account_id, install_id, name, platform, arch, app_version, status, activated_at, last_seen_at, public_key_jwk)
      VALUES ('device-dashboard-security-secondary', ?, ?, 'Secondary security test desktop', 'win32', 'x64', '0.1.18', 'active', ?, ?, ?)`)
      .bind(ACCOUNT_ID, SECONDARY_INSTALL_ID, now, now, JSON.stringify(secondaryPublicKeyJwk)),
    db.prepare(`INSERT INTO dashboard_tenant
      (account_id, tenant_slug, desktop_public_key, status, created_at, updated_at)
      VALUES (?, 'c-security-test', ?, 'active', ?, ?)`)
      .bind(ACCOUNT_ID, JSON.stringify(publicKeyJwk), now, now),
    db.prepare(`INSERT INTO dashboard_snapshot
      (account_id, module, payload_json, revision, captured_at, retained_until)
      VALUES (?, 'inventorySituation', '{"rows":[{"name":"安全测试库存","quantity":3}],"total":1}', 0, ?, '2099-01-01T00:00:00.000Z')`)
      .bind(ACCOUNT_ID, now),
    db.prepare(`INSERT INTO dashboard_mfa_factor
      (account_id, secret_ciphertext, enabled, created_at, updated_at, pending_expires_at, setup_id)
      VALUES (?, 'unfinished-setup-must-not-be-read', 0, ?, ?, '2099-01-01T00:00:00.000Z', 'unfinished-setup')`)
      .bind(ACCOUNT_ID, now, now)
  ]);

  return {
    accessToken,
    refreshToken,
    noPasswordRefreshToken,
    passwordVerifiedAt
  };
}

(async () => {
  const mf = new Miniflare({
    modules: true,
    scriptPath: path.join(WORKER_ROOT, "src", "__dashboard-security-test.js"),
    script: `import worker from './index.js';
      const RealDate=Date;let clock=RealDate.now();
      globalThis.Date=class extends RealDate {constructor(...args){super(...(args.length?args:[clock]));}static now(){return clock;}};
      export default {async fetch(request,env){clock=Number(request.headers.get('x-test-clock')||RealDate.now());return worker.fetch(request,env);}};`,
    modulesRules: [{ type: "ESModule", include: ["**/*.js", "**/*.mjs"] }],
    compatibilityDate: "2026-07-19",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: ["DB"],
    r2Buckets: ["BACKUPS", "RELEASES"],
    bindings: {
      ENVIRONMENT: "test",
      SELLER_TEST_TOKEN: "dashboard-security-seller-token",
      SELLER_EMAIL: "security-test@example.com",
      DASHBOARD_PROXY_SECRET: "dashboard-security-proxy-secret",
      DASHBOARD_ROOT_DOMAIN: "dashboard.test",
      AUTH_TOKEN_PEPPER,
      PASSWORD_PEPPER,
      RECOVERY_PEPPER,
      OFFLINE_LEASE_DAYS: "30",
      DEFAULT_CLOUD_QUOTA_BYTES: "524288000"
    }
  });

  try {
    const db = await mf.getD1Database("DB");
    await applyMigrations(db, async (migration, migrationDb) => {
      if (!migration.startsWith("0011_")) return;
      await migrationDb.batch([
        migrationDb.prepare(`INSERT INTO account
          (id, username, username_key, auth_salt, password_hash, recovery_hash, status,
           created_at, updated_at, unlicensed_expires_at)
          VALUES ('family-backfill-account', 'family-backfill', 'family-backfill',
            'family-backfill-auth-salt', 'family-backfill-password', 'family-backfill-recovery',
            'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z')`),
        migrationDb.prepare(`INSERT INTO cloud_session
          (id, account_id, access_hash, refresh_hash, access_expires_at, refresh_expires_at, created_at, updated_at)
          VALUES ('family-backfill-session', 'family-backfill-account', 'family-backfill-access',
            'family-backfill-refresh', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z',
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`)
      ]);
    });

    const tenantColumns = (await db.prepare("PRAGMA table_info(dashboard_tenant)").all()).results.map((row) => row.name);
    assert(tenantColumns.includes("synced_revision") && tenantColumns.includes("sync_lock"),
      "Migration 0012 must add independent synced revision and sync lock columns.");
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('dashboard_tenant', 'dashboard_password_session', 'dashboard_sync_event')").first("count"), 3,
      "Migrations 0010 through 0012 must create all Dashboard security/sync tables.");
    assert.equal(await db.prepare("SELECT family_id FROM cloud_session WHERE id = 'family-backfill-session'").first("family_id"),
      "family-backfill-session", "Migration 0011 must place every historical session into its own revocable family.");
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name = 'idx_cloud_session_family'").first("count"), 1,
      "Session-family revocation must have a tenant-scoped index.");

    const passwordForeignKeys = (await db.prepare("PRAGMA foreign_key_list(dashboard_password_session)").all()).results;
    assert(passwordForeignKeys.some((row) => row.table === "cloud_session" && row.from === "session_id" && row.on_delete === "CASCADE"),
      "Password verification rows must be owned by a cloud session with cascading deletion.");
    assert(passwordForeignKeys.some((row) => row.table === "account" && row.from === "account_id" && row.on_delete === "CASCADE"),
      "Password verification rows must remain tenant-scoped by an account foreign key.");

    const keyPair = await crypto.webcrypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const publicKeyJwk = await crypto.webcrypto.subtle.exportKey("jwk", keyPair.publicKey);
    // Node labels Ed25519 JWKs with `alg: "Ed25519"`, while the Workers
    // WebCrypto implementation expects no alg hint (or the JOSE `EdDSA`
    // spelling) when importing the same OKP/Ed25519 public key.
    delete publicKeyJwk.alg;
    const secondaryKeyPair = await crypto.webcrypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const secondaryPublicKeyJwk = await crypto.webcrypto.subtle.exportKey("jwk", secondaryKeyPair.publicKey);
    delete secondaryPublicKeyJwk.alg;
    const seeded = await seedDatabase(db, publicKeyJwk, secondaryPublicKeyJwk);

    await assert.rejects(
      db.prepare(`INSERT INTO dashboard_password_session (session_id, account_id, verified_at, updated_at)
        VALUES ('missing-session', ?, '2026-09-05T00:00:00.000Z', '2026-09-05T00:00:00.000Z')`).bind(ACCOUNT_ID).run(),
      /FOREIGN KEY constraint failed/i,
      "dashboard_password_session must reject rows without a real cloud session."
    );

    const refreshed = await dispatchJson(mf, "/v1/sessions/refresh", {
      body: { refreshToken: seeded.refreshToken },
      proxy: false
    });
    assert.equal(refreshed.response.status, 200, JSON.stringify(refreshed.payload));
    const refreshedAccessToken = refreshed.payload?.session?.accessToken;
    assert(refreshedAccessToken, "Refresh must issue a new access token.");
    const refreshedSession = await db.prepare("SELECT id, family_id FROM cloud_session WHERE access_hash = ?").bind(hmac(refreshedAccessToken)).first();
    assert(refreshedSession?.id && refreshedSession.id !== "session-primary", "Refresh must create a new cloud session.");
    assert.equal(refreshedSession.family_id, "session-primary",
      "Refresh rotation must remain in the original revocable session family.");
    const inheritedPassword = await db.prepare(`SELECT account_id, verified_at, updated_at
      FROM dashboard_password_session WHERE session_id = ?`).bind(refreshedSession.id).first();
    assert.equal(inheritedPassword?.account_id, ACCOUNT_ID);
    assert.equal(inheritedPassword?.verified_at, seeded.passwordVerifiedAt,
      "Refresh must inherit the original password-verification time instead of making it recent.");
    assert.notEqual(inheritedPassword?.updated_at, seeded.passwordVerifiedAt,
      "Refresh may update row metadata, but not the security-sensitive verified_at value.");

    const noPasswordRefresh = await dispatchJson(mf, "/v1/sessions/refresh", {
      body: { refreshToken: seeded.noPasswordRefreshToken },
      proxy: false
    });
    assert.equal(noPasswordRefresh.response.status, 200, JSON.stringify(noPasswordRefresh.payload));
    const noPasswordSession = await db.prepare("SELECT id, family_id FROM cloud_session WHERE access_hash = ?")
      .bind(hmac(noPasswordRefresh.payload.session.accessToken)).first();
    assert(noPasswordSession?.id, "The second refresh must create its replacement session.");
    assert.equal(noPasswordSession.family_id, "session-no-password");
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM dashboard_password_session WHERE session_id = ?")
      .bind(noPasswordSession.id).first("count"), 0,
    "A refresh without a predecessor password-verification row must not manufacture one.");

    const optionalMfaQuery = await dispatchJson(mf, "/v1/dashboard/query/inventorySituation", {
      token: refreshedAccessToken
    });
    assert.equal(optionalMfaQuery.response.status, 200, JSON.stringify(optionalMfaQuery.payload));
    assert.equal(optionalMfaQuery.payload.source, "mirror");
    assert.equal(optionalMfaQuery.payload.data?.rows?.[0]?.quantity, 3,
      "An unfinished/disabled MFA setup must not block ordinary Dashboard queries.");

    const mixedBatch = await dispatchJson(mf,
      "/v1/dashboard/query-batch?modules=inventorySituation,inventoryWarn", {
        token: refreshedAccessToken
      });
    assert.equal(mixedBatch.response.status, 200, JSON.stringify(mixedBatch.payload));
    assert.deepEqual(Object.keys(mixedBatch.payload.modules || {}), ["inventorySituation", "inventoryWarn"],
      "One query-batch request must return an envelope keyed by each requested module.");
    assert.equal(mixedBatch.payload.modules.inventorySituation?.ok, true);
    assert.equal(mixedBatch.payload.modules.inventorySituation?.source, "mirror");
    assert.equal(mixedBatch.payload.modules.inventorySituation?.data?.rows?.[0]?.quantity, 3);
    assert.equal(mixedBatch.payload.modules.inventoryWarn?.ok, false);
    assert.equal(mixedBatch.payload.modules.inventoryWarn?.source, "unavailable");
    assert.equal(mixedBatch.payload.modules.inventoryWarn?.error?.code, "DASHBOARD_SNAPSHOT_NOT_READY",
      "A missing module must be isolated in its own unavailable envelope instead of failing the batch.");
    assert.equal(mixedBatch.payload.status?.source, "mixed");
    assert.equal(mixedBatch.payload.status?.syncedRevision, 0);
    assert.equal(mixedBatch.payload.mfa?.enabled, false);
    assert.equal(mixedBatch.payload.mfa?.verified, false);

    const viewBody={queries:[{id:"inventory",module:"inventorySituation",page:1,pageSize:50,filters:{}}]};
    // Keep this TTL check within one business day; crossing UTC midnight
    // deliberately invalidates relative-date views and is a different case.
    const viewClock=new Date();viewClock.setUTCHours(Math.min(viewClock.getUTCHours(),22));
    const viewBatch=await dispatchJson(mf,"/v1/dashboard/query-batch",{token:refreshedAccessToken,headers:{"x-test-clock":String(viewClock.getTime())},body:viewBody});
    assert.equal(viewBatch.response.status,200,JSON.stringify(viewBatch.payload));
    assert.equal(viewBatch.payload.modules.inventory.source,"mirror");
    const unchanged=await dispatchJson(mf,"/v1/dashboard/query-batch",{token:refreshedAccessToken,
      headers:{"x-test-clock":String(viewClock.getTime()+20*60*1000)},body:{...viewBody,knownVersion:viewBatch.payload.version}});
    assert.equal(unchanged.payload.unchanged,true,"Passage of time within the same business day must not invalidate the business-data version.");
    assert.equal(unchanged.payload.modules,undefined,"An unchanged view must not return business rows.");

    const tooManyBatchModules = await dispatchJson(mf,
      "/v1/dashboard/query-batch?modules=" + DASHBOARD_MODULES.slice(0, 11).join(","), {
        token: refreshedAccessToken
      });
    assertApiError(tooManyBatchModules, 400, "DASHBOARD_MODULE_BATCH_INVALID");

    const projectionRows = Array.from({ length: 365 }, (_, index) => ({
      date: new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10),
      orderCount: 1, orderAmount: 100, payableAmount: 80, paidAmount: 60, totalReceived: 60
    }));
    await db.prepare("INSERT INTO dashboard_snapshot (account_id,module,payload_json,revision,captured_at) VALUES (?,?,?,0,?)")
      .bind(ACCOUNT_ID, "dailySales", JSON.stringify({ rows: projectionRows, total: 365 }), new Date().toISOString()).run();
    const yearQuery = await dispatchJson(mf,
      "/v1/dashboard/query-batch?modules=dailySales&startDate=2026-01-01&endDate=2026-12-31&sortOrder=desc&page=2&pageSize=50",
      { token: refreshedAccessToken });
    const yearData = yearQuery.payload.modules?.dailySales?.data;
    assert.equal(yearData?.summary?.orderAmount, 36500, "D1 mirror summaries must use all matching days, not the returned page.");
    assert.equal(yearData?.rows?.length, 50);
    assert.equal(yearData?.rows?.[0]?.date, "2026-11-11", "Cloud sorting must happen before the page offset.");
    assert.equal(yearData?.truncated, false);
    const februaryQuery = await dispatchJson(mf,
      "/v1/dashboard/query/dailySales?startDate=2026-02-01&endDate=2026-02-28&sortOrder=desc",
      { token: refreshedAccessToken });
    assert.equal(februaryQuery.payload.data?.total, 28);
    assert.equal(februaryQuery.payload.data?.summary?.orderAmount, 2800);
    assert.equal(februaryQuery.payload.data?.rows?.[0]?.date, "2026-02-28");
    assert.equal(februaryQuery.payload.data?.truncated, false);
    await db.prepare("INSERT INTO dashboard_snapshot (account_id,module,payload_json,revision,captured_at) VALUES (?,?,?,0,?)")
      .bind(ACCOUNT_ID, "customerAccounts", JSON.stringify({ rows: [
        { name: "Low", orderAmount: 10, orderCount: 8 }, { name: "High", orderAmount: 100, orderCount: 1 }
      ], total: 2 }), new Date().toISOString()).run();
    const customerRanking = await dispatchJson(mf,
      "/v1/dashboard/query/customerAccounts?dashboardView=customer&page=2&pageSize=1",
      { token: refreshedAccessToken });
    assert.equal(customerRanking.payload.data?.rows?.[0]?.name, "Low", "Legacy mirror customer rankings must precede pagination.");
    assert.equal(customerRanking.payload.data?.rows?.[0]?.todayPurchaseAmount, undefined);
    assert(customerRanking.payload.data?.queryNotice?.includes("缺失金额"));
    const oldProjectionStatus = await dispatchJson(mf, "/v1/dashboard/status", { token: refreshedAccessToken });
    assert(!oldProjectionStatus.payload.snapshots.some((row) => ["dailySales", "customerAccounts"].includes(row.module)),
      "Obsolete projections must not look synchronized to an upgraded desktop at the same business revision.");
    assert.deepEqual(oldProjectionStatus.payload.obsoleteSnapshots.map((row) => row.module).sort(), ["customerAccounts", "dailySales"]);
    assert(!JSON.stringify(oldProjectionStatus.payload).includes("payload_json"), "The metadata status endpoint must never expose business payloads.");
    await db.prepare("UPDATE dashboard_snapshot SET payload_json = json_set(payload_json, '$.queryVersion', 2) WHERE account_id = ? AND module IN ('dailySales','customerAccounts')")
      .bind(ACCOUNT_ID).run();
    const freshProjectionStatus = await dispatchJson(mf, "/v1/dashboard/status", { token: refreshedAccessToken });
    assert.equal(freshProjectionStatus.payload.obsoleteSnapshots.length, 0);
    assert(freshProjectionStatus.payload.snapshots.some((row) => row.module === "customerAccounts" && row.queryVersion === 2));
    await db.prepare("UPDATE dashboard_snapshot SET payload_json = 'invalid-json' WHERE account_id = ? AND module = 'customerAccounts'")
      .bind(ACCOUNT_ID).run();
    const invalidProjectionStatus = await dispatchJson(mf, "/v1/dashboard/status", { token: refreshedAccessToken });
    assert.equal(invalidProjectionStatus.response.status, 200, "A malformed legacy projection must not break status and prevent repair.");
    assert(invalidProjectionStatus.payload.obsoleteSnapshots.some((row) => row.module === "customerAccounts"));

    const illegalBatchModule = await dispatchJson(mf,
      "/v1/dashboard/query-batch?modules=inventorySituation,sqlite_master", {
        token: refreshedAccessToken
      });
    assertApiError(illegalBatchModule, 400, "DASHBOARD_MODULE_UNSUPPORTED");

    const wrongTenantHost = await dispatchJson(mf,
      "/v1/dashboard/query-batch?modules=inventorySituation", {
        token: refreshedAccessToken,
        host: "another-tenant.dashboard.test"
      });
    assertApiError(wrongTenantHost, 403, "DASHBOARD_TENANT_HOST_MISMATCH");

    await db.prepare("UPDATE dashboard_mfa_factor SET enabled = 1, pending_expires_at = NULL, setup_id = NULL WHERE account_id = ?")
      .bind(ACCOUNT_ID).run();
    const enabledMfaQuery = await dispatchJson(mf, "/v1/dashboard/query/inventorySituation", {
      token: refreshedAccessToken
    });
    assertApiError(enabledMfaQuery, 401, "DASHBOARD_MFA_REQUIRED");
    await db.prepare("UPDATE dashboard_mfa_factor SET enabled = 0 WHERE account_id = ?").bind(ACCOUNT_ID).run();

    const setupWithoutStepUp = await dispatchJson(mf, "/v1/dashboard/mfa/setup", {
      token: refreshedAccessToken,
      method: "POST",
      body: {}
    });
    assertApiError(setupWithoutStepUp, 428, "DASHBOARD_PASSWORD_REAUTH_REQUIRED");

    const reauthenticatedAt = await reauthenticate(mf, refreshedAccessToken);
    const refreshedPasswordState = await db.prepare(`SELECT verified_at, updated_at
      FROM dashboard_password_session WHERE session_id = ? AND account_id = ?`)
      .bind(refreshedSession.id, ACCOUNT_ID).first();
    assert.equal(refreshedPasswordState?.verified_at, reauthenticatedAt,
      "A successful password challenge must persist a recent step-up on the current session.");
    assert.equal(refreshedPasswordState?.updated_at, reauthenticatedAt);

    const mfaSetup = await dispatchJson(mf, "/v1/dashboard/mfa/setup", {
      token: refreshedAccessToken,
      method: "POST",
      body: {}
    });
    assert.equal(mfaSetup.response.status, 200, JSON.stringify(mfaSetup.payload));
    assert(/^[A-Z2-7]{32}$/.test(String(mfaSetup.payload.secret || "")),
      "MFA setup must return a fresh base32 secret.");
    assert(mfaSetup.payload.setupId && mfaSetup.payload.otpauth?.includes(mfaSetup.payload.secret),
      "MFA setup must bind the secret to a one-time setup id and authenticator URI.");
    const setupCode = totpCode(mfaSetup.payload.secret);

    const wrongSetupId = await dispatchJson(mf, "/v1/dashboard/mfa/verify", {
      token: refreshedAccessToken,
      body: { code: setupCode, setupId: "incorrect-setup-id" }
    });
    assertApiError(wrongSetupId, 409, "DASHBOARD_MFA_SETUP_INVALID");
    assert.equal(await db.prepare("SELECT enabled FROM dashboard_mfa_factor WHERE account_id = ?")
      .bind(ACCOUNT_ID).first("enabled"), 0,
    "A correct TOTP paired with the wrong setup id must not enable MFA.");

    const enabledMfa = await dispatchJson(mf, "/v1/dashboard/mfa/verify", {
      token: refreshedAccessToken,
      body: { code: setupCode, setupId: mfaSetup.payload.setupId }
    });
    assert.equal(enabledMfa.response.status, 200, JSON.stringify(enabledMfa.payload));
    assert.equal(enabledMfa.payload.verified, true);
    assert.equal(await db.prepare("SELECT enabled FROM dashboard_mfa_factor WHERE account_id = ?")
      .bind(ACCOUNT_ID).first("enabled"), 1);
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM dashboard_mfa_session WHERE session_id = ? AND account_id = ?")
      .bind(refreshedSession.id, ACCOUNT_ID).first("count"), 1,
    "Completing setup must verify the browser session that enabled MFA.");

    const newBrowserAccessToken = "access-token-dashboard-security-new-browser";
    await db.prepare(`INSERT INTO cloud_session
      (id, account_id, family_id, access_hash, refresh_hash, access_expires_at, refresh_expires_at, created_at, updated_at)
      VALUES ('session-new-browser', ?, 'session-new-browser', ?, ?, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', ?, ?)`)
      .bind(
        ACCOUNT_ID,
        hmac(newBrowserAccessToken),
        hmac("refresh-token-dashboard-security-new-browser"),
        new Date().toISOString(),
        new Date().toISOString()
      ).run();

    const unverifiedBrowserQuery = await dispatchJson(mf, "/v1/dashboard/query/inventorySituation", {
      token: newBrowserAccessToken
    });
    assertApiError(unverifiedBrowserQuery, 401, "DASHBOARD_MFA_REQUIRED");

    const verifiedNewBrowser = await dispatchJson(mf, "/v1/dashboard/mfa/verify", {
      token: newBrowserAccessToken,
      body: { code: totpCode(mfaSetup.payload.secret) }
    });
    assert.equal(verifiedNewBrowser.response.status, 200, JSON.stringify(verifiedNewBrowser.payload));
    const verifiedBrowserQuery = await dispatchJson(mf, "/v1/dashboard/query/inventorySituation", {
      token: newBrowserAccessToken
    });
    assert.equal(verifiedBrowserQuery.response.status, 200, JSON.stringify(verifiedBrowserQuery.payload));

    const disableWithoutStepUp = await dispatchJson(mf, "/v1/dashboard/mfa/disable", {
      token: newBrowserAccessToken,
      body: { code: totpCode(mfaSetup.payload.secret) }
    });
    assertApiError(disableWithoutStepUp, 428, "DASHBOARD_PASSWORD_REAUTH_REQUIRED");
    await reauthenticate(mf, newBrowserAccessToken);

    const disableWrongTotp = await dispatchJson(mf, "/v1/dashboard/mfa/disable", {
      token: newBrowserAccessToken,
      body: { code: invalidTotpCode(mfaSetup.payload.secret) }
    });
    assertApiError(disableWrongTotp, 401, "DASHBOARD_MFA_CODE_INVALID");

    const disabledMfa = await dispatchJson(mf, "/v1/dashboard/mfa/disable", {
      token: newBrowserAccessToken,
      body: { code: totpCode(mfaSetup.payload.secret) }
    });
    assert.equal(disabledMfa.response.status, 200, JSON.stringify(disabledMfa.payload));
    assert.equal(disabledMfa.payload.enabled, false);
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM dashboard_mfa_factor WHERE account_id = ?")
      .bind(ACCOUNT_ID).first("count"), 0,
    "Disabling MFA must remove the factor rather than retain a reusable secret.");
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM dashboard_mfa_session WHERE account_id = ?")
      .bind(ACCOUNT_ID).first("count"), 0,
    "Disabling MFA must invalidate every existing MFA session for the account.");

    const expiringSetup = await dispatchJson(mf, "/v1/dashboard/mfa/setup", {
      token: newBrowserAccessToken,
      method: "POST",
      body: {}
    });
    assert.equal(expiringSetup.response.status, 200, JSON.stringify(expiringSetup.payload));
    await db.prepare("UPDATE dashboard_mfa_factor SET pending_expires_at = '2000-01-01T00:00:00.000Z' WHERE account_id = ?")
      .bind(ACCOUNT_ID).run();
    const expiredSetupVerification = await dispatchJson(mf, "/v1/dashboard/mfa/verify", {
      token: newBrowserAccessToken,
      body: { code: totpCode(expiringSetup.payload.secret), setupId: expiringSetup.payload.setupId }
    });
    assertApiError(expiredSetupVerification, 409, "DASHBOARD_MFA_SETUP_EXPIRED");
    assert.equal(await db.prepare("SELECT enabled FROM dashboard_mfa_factor WHERE account_id = ?")
      .bind(ACCOUNT_ID).first("enabled"), 0,
    "An expired setup must remain disabled.");

    const recoveryMfaSetup = await dispatchJson(mf, "/v1/dashboard/mfa/setup", {
      token: newBrowserAccessToken,
      method: "POST",
      body: {}
    });
    assert.equal(recoveryMfaSetup.response.status, 200, JSON.stringify(recoveryMfaSetup.payload));
    const recoveryMfaEnabled = await dispatchJson(mf, "/v1/dashboard/mfa/verify", {
      token: newBrowserAccessToken,
      body: {
        code: totpCode(recoveryMfaSetup.payload.secret),
        setupId: recoveryMfaSetup.payload.setupId
      }
    });
    assert.equal(recoveryMfaEnabled.response.status, 200, JSON.stringify(recoveryMfaEnabled.payload));
    assert.equal(await db.prepare("SELECT enabled FROM dashboard_mfa_factor WHERE account_id = ?")
      .bind(ACCOUNT_ID).first("enabled"), 1,
    "The recovery scenario must begin with an actually enabled MFA factor.");

    const heartbeatPayload = { revision: 7 };
    const unsignedHeartbeat = await dispatchJson(mf, "/v1/dashboard/heartbeat", {
      token: refreshedAccessToken,
      body: { payload: heartbeatPayload }
    });
    assertApiError(unsignedHeartbeat, 401, "DASHBOARD_DEVICE_PROOF_REQUIRED");

    const completeSnapshots = Object.fromEntries(DASHBOARD_MODULES.map((module) => [
      module,
      { source: "unavailable", reason: "not-captured-in-security-fixture" }
    ]));
    completeSnapshots.inventorySituation = { rows: [{ name: "安全测试库存", quantity: 8 }], total: 1 };
    const syncPayload = {
      baseRevision: 0,
      events: [{
        revision: 1,
        idempotencyKey: "dashboard-security-event-0001",
        eventType: "inventory-updated",
        snapshots: completeSnapshots
      }]
    };
    const unsignedSync = await dispatchJson(mf, "/v1/dashboard/sync/batch", {
      token: refreshedAccessToken,
      body: { payload: syncPayload }
    });
    assertApiError(unsignedSync, 401, "DASHBOARD_DEVICE_PROOF_REQUIRED");

    const secondaryHeartbeatEnvelope = await signedEnvelope(
      secondaryKeyPair.privateKey,
      "/v1/dashboard/heartbeat",
      heartbeatPayload,
      undefined,
      SECONDARY_INSTALL_ID
    );
    const secondaryHeartbeat = await dispatchJson(mf, "/v1/dashboard/heartbeat", {
      token: refreshedAccessToken,
      body: secondaryHeartbeatEnvelope
    });
    assertApiError(secondaryHeartbeat, 403, "DASHBOARD_PRIMARY_DEVICE_REQUIRED");

    const secondarySyncEnvelope = await signedEnvelope(
      secondaryKeyPair.privateKey,
      "/v1/dashboard/sync/batch",
      syncPayload,
      undefined,
      SECONDARY_INSTALL_ID
    );
    const secondarySync = await dispatchJson(mf, "/v1/dashboard/sync/batch", {
      token: refreshedAccessToken,
      body: secondarySyncEnvelope
    });
    assertApiError(secondarySync, 403, "DASHBOARD_PRIMARY_DEVICE_REQUIRED");

    const heartbeatEnvelope = await signedEnvelope(keyPair.privateKey, "/v1/dashboard/heartbeat", heartbeatPayload);
    const heartbeat = await dispatchJson(mf, "/v1/dashboard/heartbeat", {
      token: refreshedAccessToken,
      body: heartbeatEnvelope
    });
    assert.equal(heartbeat.response.status, 200, JSON.stringify(heartbeat.payload));
    const afterHeartbeat = await db.prepare(`SELECT last_local_revision, synced_revision, last_heartbeat_at, last_synced_at
      FROM dashboard_tenant WHERE account_id = ?`).bind(ACCOUNT_ID).first();
    assert.equal(afterHeartbeat.last_local_revision, 7);
    assert.equal(afterHeartbeat.synced_revision, 0,
      "Heartbeat must report the local revision without falsely advancing the durable mirror cursor.");
    assert(afterHeartbeat.last_heartbeat_at && afterHeartbeat.last_synced_at === null,
      "Heartbeat must only update liveness metadata, not successful-sync metadata.");
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM device_nonce").first("count"), 0,
      "Heartbeat replay protection must use the tenant timestamp cursor without consuming the shared device nonce table.");

    const replayedHeartbeat = await dispatchJson(mf, "/v1/dashboard/heartbeat", {
      token: refreshedAccessToken,
      body: heartbeatEnvelope
    });
    assertApiError(replayedHeartbeat, 409, "DASHBOARD_DEVICE_PROOF_REPLAYED");
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM device_nonce").first("count"), 0);

    const incompleteSnapshots = { ...completeSnapshots };
    delete incompleteSnapshots.auditLog;
    const incompleteCalibrationPayload = {
      baseRevision: 0,
      fullCalibration: true,
      events: [{
        revision: 1,
        idempotencyKey: "dashboard-security-incomplete-calibration",
        eventType: "full-calibration",
        snapshots: incompleteSnapshots
      }]
    };
    const incompleteCalibrationEnvelope = await signedEnvelope(
      keyPair.privateKey,
      "/v1/dashboard/sync/batch",
      incompleteCalibrationPayload
    );
    const incompleteCalibration = await dispatchJson(mf, "/v1/dashboard/sync/batch", {
      token: refreshedAccessToken,
      body: incompleteCalibrationEnvelope
    });
    assertApiError(incompleteCalibration, 409, "DASHBOARD_SYNC_PROJECTION_INCOMPLETE");
    const cursorAfterIncompleteCalibration = await db.prepare(`SELECT synced_revision, last_synced_at
      FROM dashboard_tenant WHERE account_id = ?`).bind(ACCOUNT_ID).first();
    assert.equal(cursorAfterIncompleteCalibration.synced_revision, 0,
      "A full calibration missing one required projection must not advance the mirror cursor.");
    assert.equal(cursorAfterIncompleteCalibration.last_synced_at, null);
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM dashboard_sync_event WHERE account_id = ?")
      .bind(ACCOUNT_ID).first("count"), 0);
    assert.equal(await db.prepare("SELECT revision FROM dashboard_snapshot WHERE account_id = ? AND module = 'inventorySituation'")
      .bind(ACCOUNT_ID).first("revision"), 0,
    "Rejecting an incomplete calibration must leave existing mirror rows untouched.");

    for(const amountFormatVersion of [2,undefined]) {
      const moneyPayload={...syncPayload,amountFormatVersion,events:[{revision:1,idempotencyKey:'money-contract-rejection-'+String(amountFormatVersion),
        eventType:'money-format-upgrade',snapshots:{inventorySituation:{amountFormatVersion:2,amountEncoding:'decimal',currencyCode:'USD',rows:[{value:'12.34',currencyCode:'USD'}]}}}]};
      const rejected=await dispatchJson(mf,'/v1/dashboard/sync/batch',{token:refreshedAccessToken,body:await signedEnvelope(keyPair.privateKey,'/v1/dashboard/sync/batch',moneyPayload)});
      assertApiError(rejected,amountFormatVersion===2?409:400,amountFormatVersion===2?'DASHBOARD_SYNC_PROJECTION_INCOMPLETE':'DASHBOARD_MONEY_CONTRACT_INVALID');
      assert.equal(await db.prepare('SELECT synced_revision FROM dashboard_tenant WHERE account_id=?').bind(ACCOUNT_ID).first('synced_revision'),0);
    }
    const syncEnvelope = await signedEnvelope(keyPair.privateKey, "/v1/dashboard/sync/batch", syncPayload);
    const synced = await dispatchJson(mf, "/v1/dashboard/sync/batch", {
      token: refreshedAccessToken,
      body: syncEnvelope
    });
    assert.equal(synced.response.status, 200, JSON.stringify(synced.payload));
    assert.equal(synced.payload.accepted, 1);
    assert.equal(synced.payload.syncedRevision, 1);

    const afterSync = await db.prepare(`SELECT last_local_revision, synced_revision, last_synced_at, sync_lock
      FROM dashboard_tenant WHERE account_id = ?`).bind(ACCOUNT_ID).first();
    assert.equal(afterSync.last_local_revision, 7, "Sync must not move the independently newer local revision backwards.");
    assert.equal(afterSync.synced_revision, 1);
    assert(afterSync.last_synced_at && afterSync.sync_lock === "", "Successful sync must advance and unlock the durable cursor.");
    const persistedEvent = await db.prepare(`SELECT revision, event_type FROM dashboard_sync_event
      WHERE account_id = ? AND idempotency_key = ?`).bind(ACCOUNT_ID, "dashboard-security-event-0001").first();
    assert.deepEqual(persistedEvent, { revision: 1, event_type: "inventory-updated" },
      "A successful incremental sync must persist its tenant-scoped idempotency key.");
    const persistedSnapshot = await db.prepare(`SELECT revision, payload_json FROM dashboard_snapshot
      WHERE account_id = ? AND module = 'inventorySituation'`).bind(ACCOUNT_ID).first();
    assert.equal(persistedSnapshot.revision, 1);
    assert.equal(JSON.parse(persistedSnapshot.payload_json).rows[0].quantity, 8);

    const replayedSync = await dispatchJson(mf, "/v1/dashboard/sync/batch", {
      token: refreshedAccessToken,
      body: syncEnvelope
    });
    assertApiError(replayedSync, 409, "DASHBOARD_DEVICE_PROOF_REPLAYED");

    const freshDuplicateEnvelope = await signedEnvelope(keyPair.privateKey, "/v1/dashboard/sync/batch", syncPayload);
    const duplicateSync = await dispatchJson(mf, "/v1/dashboard/sync/batch", {
      token: refreshedAccessToken,
      body: freshDuplicateEnvelope
    });
    assert.equal(duplicateSync.response.status, 200, JSON.stringify(duplicateSync.payload));
    const v2Snapshots=Object.fromEntries(DASHBOARD_MODULES.map(module=>[module,{amountFormatVersion:2,amountEncoding:'decimal',currencyCode:null,rows:[],total:0,summary:{},source:'unavailable'}]));
    v2Snapshots.inventorySituation={amountFormatVersion:2,amountEncoding:'decimal',currencyCode:'USD',rows:[{name:'安全测试库存',quantity:8,total:8,value:'12.34',currencyCode:'USD'}],total:1,summary:{total:1,stock:8,value:'12.34',currencyCode:'USD'}};
    const v2Sync={amountFormatVersion:2,baseRevision:1,events:[{revision:2,idempotencyKey:'money-v2-valid',eventType:'money-v2-calibration',snapshots:v2Snapshots}]};
    const syncedV2=await dispatchJson(mf,'/v1/dashboard/sync/batch',{token:refreshedAccessToken,body:await signedEnvelope(keyPair.privateKey,'/v1/dashboard/sync/batch',v2Sync)});
    assert.equal(syncedV2.response.status,200,JSON.stringify(syncedV2.payload));
    const v2Query=await dispatchJson(mf,'/v1/dashboard/query/inventorySituation?currencyCode=USD',{token:newBrowserAccessToken});
    assert.equal(v2Query.payload.data.rows[0].value,'12.34');assert.equal(v2Query.payload.data.amountEncoding,'decimal');
    // Exercise real relational queries and the desktop snapshot collector across
    // the signed Worker boundary, including an enabled commission rule.
    const snapshotDirectory=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'business-manager-cloud-real-money-'));
    const snapshotFile=path.join(snapshotDirectory,'snapshots.json');
    const collected=require('node:child_process').spawnSync(process.execPath,[path.join(__dirname,'money-v2-dashboard-test.js'),'--snapshot-output',snapshotFile],{encoding:'utf8',windowsHide:true,timeout:90000});
    assert.equal(collected.status,0,collected.stderr||collected.stdout);
    const realSnapshots=JSON.parse(fs.readFileSync(snapshotFile,'utf8'));
    const realSync={amountFormatVersion:2,orderPricingVersion:2,baseRevision:2,events:[{revision:3,idempotencyKey:'money-v2-real-ledger',eventType:'money-v2-calibration',snapshots:realSnapshots}]};
    const realResponse=await dispatchJson(mf,'/v1/dashboard/sync/batch',{token:refreshedAccessToken,body:await signedEnvelope(keyPair.privateKey,'/v1/dashboard/sync/batch',realSync)});
    assert.equal(realResponse.response.status,200,JSON.stringify(realResponse.payload));
    const realQuery=await dispatchJson(mf,'/v1/dashboard/query/customerAccounts?currencyCode=USD',{token:newBrowserAccessToken});
    assert.equal(realQuery.response.status,200,JSON.stringify(realQuery.payload));
    assert.equal(realQuery.payload.data.rows[0].orderAmount,'24.68');
    assert.equal(realQuery.payload.data.rows[0].paidAmount,'12.34');
    const exported=await mf.dispatchFetch(BASE_URL+'/v1/dashboard/export/customerAccounts?currencyCode=USD',{headers:{authorization:'Bearer '+newBrowserAccessToken,'x-dashboard-proxy-secret':'dashboard-security-proxy-secret','x-dashboard-host':new URL(BASE_URL).hostname}});
    assert.equal(exported.status,200);const csv=await exported.text();
    assert.match(csv,/currencyCode/);assert.match(csv,/USD/);assert.match(csv,/24\.68/);assert.match(csv,/12\.34/);
    const pricingSnapshots={...v2Snapshots,dashboardBootstrap:{...v2Snapshots.dashboardBootstrap,orderPricingVersion:2}};
    const restoreMirror={...v2Sync,orderPricingVersion:2,baseRevision:3,events:[{...v2Sync.events[0],revision:4,idempotencyKey:'money-v2-security-mirror-restore',snapshots:pricingSnapshots}]};
    const restoredMirror=await dispatchJson(mf,'/v1/dashboard/sync/batch',{token:refreshedAccessToken,body:await signedEnvelope(keyPair.privateKey,'/v1/dashboard/sync/batch',restoreMirror)});
    assert.equal(restoredMirror.response.status,200,JSON.stringify(restoredMirror.payload));
    assert.equal(duplicateSync.payload.accepted, 0);
    assert.equal(duplicateSync.payload.duplicate, true,
      "A retry with a fresh signed nonce and the same idempotency key must be safely ignored.");
    assert.equal(await db.prepare(`SELECT COUNT(*) AS count FROM dashboard_sync_event
      WHERE account_id = ? AND idempotency_key = ?`).bind(ACCOUNT_ID, "dashboard-security-event-0001").first("count"), 1);

    const recovered = await dispatchJson(mf, "/v1/accounts/recover", {
      proxy: false,
      body: {
        username: "security-owner",
        recoveryCode: RECOVERY_CODE,
        authSalt: "recovered-auth-salt-dashboard-0001",
        authKdf: "scrypt-v1",
        passwordVerifier: RECOVERED_PASSWORD_VERIFIER
      }
    });
    assert.equal(recovered.response.status, 200, JSON.stringify(recovered.payload));
    assert(recovered.payload?.session?.accessToken && recovered.payload?.recoveryCode,
      "Account recovery must issue a replacement session and rotate the recovery code.");
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM dashboard_mfa_factor WHERE account_id = ?")
      .bind(ACCOUNT_ID).first("count"), 0,
    "Account recovery must remove an enabled MFA factor so a lost authenticator cannot lock out the owner.");
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM dashboard_mfa_session WHERE account_id = ?")
      .bind(ACCOUNT_ID).first("count"), 0,
    "Account recovery must clear all prior MFA verifications.");

    const recoveredAccessToken = recovered.payload.session.accessToken;
    const recoveredSession = await db.prepare("SELECT id, revoked_at FROM cloud_session WHERE access_hash = ?")
      .bind(hmac(recoveredAccessToken)).first();
    assert(recoveredSession?.id && recoveredSession.revoked_at === null,
      "The recovery replacement session must remain active.");
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM dashboard_password_session WHERE session_id = ? AND account_id = ?")
      .bind(recoveredSession.id, ACCOUNT_ID).first("count"), 1,
    "The freshly entered recovery password must count as a recent password verification.");
    const revokedOldBrowser = await dispatchJson(mf, "/v1/dashboard/query/inventorySituation", {
      token: newBrowserAccessToken
    });
    assertApiError(revokedOldBrowser, 401, "SESSION_EXPIRED");
    const recoveredQuery = await dispatchJson(mf, "/v1/dashboard/query/inventorySituation", {
      token: recoveredAccessToken
    });
    assert.equal(recoveredQuery.response.status, 200, JSON.stringify(recoveredQuery.payload));
    assert.equal(recoveredQuery.payload.data?.rows?.[0]?.quantity, 8,
      "Recovery must preserve the tenant mirror while resetting only authentication state.");

    const ordinaryPasswordChange = await dispatchJson(mf, "/v1/accounts/change-password", {
      proxy: false,
      token: recoveredAccessToken,
      body: {
        authSalt: "ordinary-password-change-salt-0001",
        authKdf: "scrypt-v1",
        passwordVerifier: "ordinary_password_change_verifier_must_be_rejected_0001"
      }
    });
    assertApiError(ordinaryPasswordChange, 409, "PASSWORD_CHANGE_NOT_REQUIRED");

    const { handleAuth } = await import(pathToFileURL(path.join(WORKER_ROOT, "src", "auth.js")).href);

    const refreshFirstFamily = "family-refresh-before-logout";
    const refreshFirstAccess = "access-family-refresh-before-logout";
    const refreshFirstToken = "refresh-family-refresh-before-logout";
    await db.prepare(`INSERT INTO cloud_session
      (id, account_id, family_id, access_hash, refresh_hash, access_expires_at, refresh_expires_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', ?, ?)`)
      .bind(refreshFirstFamily, ACCOUNT_ID, refreshFirstFamily, hmac(refreshFirstAccess), hmac(refreshFirstToken),
        new Date().toISOString(), new Date().toISOString()).run();
    const refreshBeforeLogout = await dispatchJson(mf, "/v1/sessions/refresh", {
      proxy: false,
      body: { refreshToken: refreshFirstToken }
    });
    assert.equal(refreshBeforeLogout.response.status, 200, JSON.stringify(refreshBeforeLogout.payload));
    const refreshedBeforeLogoutSession = await db.prepare("SELECT id, family_id, revoked_at FROM cloud_session WHERE access_hash = ?")
      .bind(hmac(refreshBeforeLogout.payload.session.accessToken)).first();
    assert.equal(refreshedBeforeLogoutSession?.family_id, refreshFirstFamily,
      "A rotated refresh token must remain in the original logout family.");
    assert.equal(refreshedBeforeLogoutSession?.revoked_at, null);
    const logoutAfterRefresh = await dispatchJson(mf, "/v1/dashboard/logout", {
      token: refreshBeforeLogout.payload.session.accessToken,
      method: "POST",
      body: {}
    });
    assert.equal(logoutAfterRefresh.response.status, 200, JSON.stringify(logoutAfterRefresh.payload));
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM cloud_session WHERE account_id = ? AND family_id = ? AND revoked_at IS NULL")
      .bind(ACCOUNT_ID, refreshFirstFamily).first("count"), 0,
    "Logout after refresh must revoke both the consumed parent and its active replacement family member.");

    const logoutFirstFamily = "family-logout-during-refresh";
    const logoutFirstAccess = "access-family-logout-during-refresh";
    const logoutFirstToken = "refresh-family-logout-during-refresh";
    await db.prepare(`INSERT INTO cloud_session
      (id, account_id, family_id, access_hash, refresh_hash, access_expires_at, refresh_expires_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', ?, ?)`)
      .bind(logoutFirstFamily, ACCOUNT_ID, logoutFirstFamily, hmac(logoutFirstAccess), hmac(logoutFirstToken),
        new Date().toISOString(), new Date().toISOString()).run();
    const refreshGate = createReadGate(1);
    const inFlightRefresh = directSessionRefresh(handleAuth, {
      DB: pausableDatabase(db, refreshGate, { pauseRefresh: true }),
      AUTH_TOKEN_PEPPER
    }, logoutFirstToken, "203.0.113.40");
    await waitForGate(refreshGate, "the refresh request to read its still-active session family");
    try {
      const logoutDuringRefresh = await dispatchJson(mf, "/v1/dashboard/logout", {
        token: logoutFirstAccess,
        method: "POST",
        body: {}
      });
      assert.equal(logoutDuringRefresh.response.status, 200, JSON.stringify(logoutDuringRefresh.payload));
      assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM cloud_session WHERE account_id = ? AND family_id = ? AND revoked_at IS NULL")
        .bind(ACCOUNT_ID, logoutFirstFamily).first("count"), 0);
    } finally {
      refreshGate.release();
    }
    const refreshAfterFamilyLogout = await inFlightRefresh;
    assert.equal(refreshAfterFamilyLogout.response, null);
    assert.equal(refreshAfterFamilyLogout.error?.code, "REFRESH_TOKEN_EXPIRED");
    assert.equal(refreshAfterFamilyLogout.error?.status, 401);
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM cloud_session WHERE account_id = ? AND family_id = ?")
      .bind(ACCOUNT_ID, logoutFirstFamily).first("count"), 1,
    "A refresh that loses to family logout must not create a replacement session.");

    const firstReset = await sellerCredentialReset(mf, "concurrent temporary password regression");
    const temporaryLogin = await loginAttempt(mf, firstReset.temporaryPassword);
    assert.equal(temporaryLogin.response.status, 200, JSON.stringify(temporaryLogin.payload));
    assert.equal(temporaryLogin.payload.account.mustChangePassword, true);
    const temporaryAccessToken = temporaryLogin.payload.session.accessToken;

    const concurrentChanges = [
      {
        authSalt: "concurrent-password-change-salt-0001",
        authKdf: "scrypt-v1",
        passwordVerifier: "concurrent_password_change_verifier_first_000000001"
      },
      {
        authSalt: "concurrent-password-change-salt-0002",
        authKdf: "scrypt-v1",
        passwordVerifier: "concurrent_password_change_verifier_second_00000002"
      }
    ];
    const concurrentGate = createReadGate(2);
    const concurrentEnv = {
      DB: pausableDatabase(db, concurrentGate),
      AUTH_TOKEN_PEPPER,
      PASSWORD_PEPPER
    };
    const concurrentRequests = concurrentChanges.map((body, index) => directPasswordChange(
      handleAuth,
      concurrentEnv,
      temporaryAccessToken,
      body,
      `198.51.100.${index + 10}`
    ));
    try {
      await waitForGate(concurrentGate, "both temporary-password requests to read the same auth revision");
    } finally {
      concurrentGate.release();
    }
    const concurrentResults = await Promise.all(concurrentRequests);
    const successfulIndexes = concurrentResults.flatMap((result, index) => result.response?.status === 200 ? [index] : []);
    const failedResults = concurrentResults.filter((result) => result.error);
    assert.deepEqual(successfulIndexes.length, 1,
      `Exactly one concurrent password change must win: ${JSON.stringify(concurrentResults.map((item) => ({ status: item.response?.status, code: item.error?.code })))}`);
    assert.equal(failedResults.length, 1, "The losing concurrent request must fail its compare-and-swap.");
    assert.equal(failedResults[0].error.code, "PASSWORD_CHANGE_FAILED");
    assert.equal(failedResults[0].error.status, 409);

    const winningIndex = successfulIndexes[0];
    const winningResult = concurrentResults[winningIndex];
    const winningToken = winningResult.payload.session.accessToken;
    const winningSession = await db.prepare("SELECT id, revoked_at FROM cloud_session WHERE access_hash = ?")
      .bind(hmac(winningToken)).first();
    assert(winningSession?.id && winningSession.revoked_at === null,
      "The losing concurrent change must not revoke the winning replacement session.");
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM cloud_session WHERE account_id = ? AND revoked_at IS NULL")
      .bind(ACCOUNT_ID).first("count"), 1,
    "A concurrent forced-password change must leave exactly one active replacement session.");
    assert.equal(await db.prepare("SELECT password_hash FROM account WHERE id = ?").bind(ACCOUNT_ID).first("password_hash"),
      hmacWith(PASSWORD_PEPPER, concurrentChanges[winningIndex].passwordVerifier),
    "The committed password must belong to the sole CAS winner.");
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM dashboard_password_session WHERE session_id = ? AND account_id = ?")
      .bind(winningSession.id, ACCOUNT_ID).first("count"), 1,
    "The winner's newly entered password must create a recent password-verification row.");

    const winnerCannotChangeAgain = await dispatchJson(mf, "/v1/accounts/change-password", {
      proxy: false,
      token: winningToken,
      body: concurrentChanges[winningIndex]
    });
    assertApiError(winnerCannotChangeAgain, 409, "PASSWORD_CHANGE_NOT_REQUIRED");

    const penultimateReset = await sellerCredentialReset(mf, "prepare stale temporary session regression");
    const staleTemporaryLogin = await loginAttempt(mf, penultimateReset.temporaryPassword);
    assert.equal(staleTemporaryLogin.response.status, 200, JSON.stringify(staleTemporaryLogin.payload));
    const staleToken = staleTemporaryLogin.payload.session.accessToken;
    const staleChangeBody = {
      authSalt: "stale-password-change-salt-0000001",
      authKdf: "scrypt-v1",
      passwordVerifier: "stale_password_change_verifier_must_never_commit_0001"
    };
    const staleGate = createReadGate(1);
    const staleRequest = directPasswordChange(handleAuth, {
      DB: pausableDatabase(db, staleGate),
      AUTH_TOKEN_PEPPER,
      PASSWORD_PEPPER
    }, staleToken, staleChangeBody, "203.0.113.30");
    await waitForGate(staleGate, "the stale temporary session to read its auth revision");

    let finalReset;
    let stateAfterFinalReset;
    try {
      finalReset = await sellerCredentialReset(mf, "supersede an in-flight temporary password change");
      stateAfterFinalReset = await db.prepare(`SELECT auth_salt, password_hash, recovery_hash,
        auth_revision, must_change_password, credential_reset_expires_at
        FROM account WHERE id = ?`).bind(ACCOUNT_ID).first();
    } finally {
      staleGate.release();
    }
    const staleResult = await staleRequest;
    assert.equal(staleResult.response, null);
    assert.equal(staleResult.error?.code, "PASSWORD_CHANGE_FAILED");
    assert.equal(staleResult.error?.status, 409);
    const stateAfterStaleFailure = await db.prepare(`SELECT auth_salt, password_hash, recovery_hash,
      auth_revision, must_change_password, credential_reset_expires_at
      FROM account WHERE id = ?`).bind(ACCOUNT_ID).first();
    assert.deepEqual(stateAfterStaleFailure, stateAfterFinalReset,
      "An in-flight old temporary session must not overwrite a newer seller credential reset.");
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM cloud_session WHERE account_id = ? AND revoked_at IS NULL")
      .bind(ACCOUNT_ID).first("count"), 0,
    "The failed stale request must not manufacture a replacement session after the seller reset.");

    const supersededTemporaryLogin = await loginAttempt(mf, penultimateReset.temporaryPassword);
    assertApiError(supersededTemporaryLogin, 401, "LOGIN_FAILED");
    const finalTemporaryLogin = await loginAttempt(mf, finalReset.temporaryPassword);
    assert.equal(finalTemporaryLogin.response.status, 200, JSON.stringify(finalTemporaryLogin.payload));
    assert.equal(finalTemporaryLogin.payload.account.mustChangePassword, true,
      "Only the newest seller reset credentials may enter forced-password-change mode.");

    console.log("CLOUD_DASHBOARD_WORKER_SECURITY_TEST_PASS");
  } finally {
    await mf.dispose();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
