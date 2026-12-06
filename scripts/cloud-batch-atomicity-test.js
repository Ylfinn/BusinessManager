const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { Miniflare } = require("./miniflare-test-runtime");

const workerScript = `
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    try {
      if (path === "/register") {
        await env.DB.batch([
          env.DB.prepare("INSERT INTO account (id, password_hash, recovery_hash) VALUES ('register', 'old', 'old')"),
          env.DB.prepare("INSERT INTO cloud_session (id, account_id, revoked_at) VALUES ('register-session', 'register', NULL)")
        ]);
      } else if (path === "/recover") {
        await env.DB.batch([
          env.DB.prepare("UPDATE account SET password_hash = 'new', recovery_hash = 'new' WHERE id = 'existing'"),
          env.DB.prepare("UPDATE cloud_session SET revoked_at = 'now' WHERE id = 'old-session'"),
          env.DB.prepare("INSERT INTO cloud_session (id, account_id, revoked_at) VALUES ('recover-session', 'existing', NULL)")
        ]);
      } else if (path === "/refresh") {
        await env.DB.batch([
          env.DB.prepare("UPDATE cloud_session SET revoked_at = 'now' WHERE id = 'old-session'"),
          env.DB.prepare("INSERT INTO cloud_session (id, account_id, revoked_at) VALUES ('refresh-session', 'existing', NULL)")
        ]);
      } else if (path === "/release") {
        await env.DB.batch([
          env.DB.prepare("INSERT INTO release (id, version) VALUES ('release-failure', '9.9.9')"),
          env.DB.prepare("INSERT INTO seller_audit (id, action) VALUES ('audit-failure', 'release-published')")
        ]);
      }
      return new Response("ok");
    } catch (error) {
      return new Response(error.message || String(error), { status: 500 });
    }
  }
};`;

(async () => {
  const mf = new Miniflare({
    modules: true,
    script: workerScript,
    compatibilityDate: "2026-07-19",
    d1Databases: ["DB"]
  });
  try {
    const db = await mf.getD1Database("DB");
    await db.batch([
      db.prepare("CREATE TABLE account (id TEXT PRIMARY KEY, password_hash TEXT NOT NULL, recovery_hash TEXT NOT NULL)"),
      db.prepare("CREATE TABLE cloud_session (id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES account(id), revoked_at TEXT)"),
      db.prepare("CREATE TABLE release (id TEXT PRIMARY KEY, version TEXT NOT NULL)"),
      db.prepare("CREATE TABLE seller_audit (id TEXT PRIMARY KEY, action TEXT NOT NULL)"),
      db.prepare("INSERT INTO account (id, password_hash, recovery_hash) VALUES ('existing', 'old', 'old')"),
      db.prepare("INSERT INTO cloud_session (id, account_id, revoked_at) VALUES ('old-session', 'existing', NULL)")
    ]);
    await db.prepare(`CREATE TRIGGER fail_session_insert BEFORE INSERT ON cloud_session
      WHEN NEW.id <> 'old-session' BEGIN SELECT RAISE(ABORT, 'TEST_SESSION_INSERT_FAILURE'); END`).run();
    await db.prepare(`CREATE TRIGGER fail_release_audit BEFORE INSERT ON seller_audit
      WHEN NEW.action = 'release-published' BEGIN SELECT RAISE(ABORT, 'TEST_RELEASE_AUDIT_FAILURE'); END`).run();

    assert.equal((await mf.dispatchFetch("http://localhost/register")).status, 500);
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM account WHERE id = 'register'").first("count"), 0,
      "Session INSERT failure must roll back account registration.");

    assert.equal((await mf.dispatchFetch("http://localhost/recover")).status, 500);
    const afterRecover = await db.prepare("SELECT password_hash, recovery_hash FROM account WHERE id = 'existing'").first();
    assert.deepEqual(afterRecover, { password_hash: "old", recovery_hash: "old" });
    assert.equal(await db.prepare("SELECT revoked_at FROM cloud_session WHERE id = 'old-session'").first("revoked_at"), null,
      "Session INSERT failure must roll back password recovery and old-session revocation.");

    assert.equal((await mf.dispatchFetch("http://localhost/refresh")).status, 500);
    assert.equal(await db.prepare("SELECT revoked_at FROM cloud_session WHERE id = 'old-session'").first("revoked_at"), null,
      "Session INSERT failure must roll back refresh-token consumption.");

    assert.equal((await mf.dispatchFetch("http://localhost/release")).status, 500);
    assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM release WHERE id = 'release-failure'").first("count"), 0,
      "Audit INSERT failure must roll back release publication.");

    const authSource = fs.readFileSync(path.join(__dirname, "..", "cloud", "worker", "src", "auth.js"), "utf8");
    const releaseSource = fs.readFileSync(path.join(__dirname, "..", "cloud", "worker", "src", "releases.js"), "utf8");
    assert(authSource.includes("sessionInsertStatement(env, session)"));
    assert(releaseSource.includes("sellerAuditStatement(env, request") && releaseSource.includes("results = await env.DB.batch"));
    console.log("CLOUD_BATCH_ATOMICITY_TEST_PASS");
  } finally {
    await mf.dispose();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
