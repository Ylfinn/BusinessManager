const assert = require("assert");
const path = require("path");
const { pathToFileURL } = require("url");
const { Miniflare } = require("./miniflare-test-runtime");

(async () => {
  const mf = new Miniflare({
    script: "export default { fetch() { return new Response('ok'); } };",
    modules: true,
    compatibilityDate: "2026-07-19",
    d1Databases: ["DB"]
  });
  try {
    const DB = await mf.getD1Database("DB");
    await DB.batch([
      DB.prepare("CREATE TABLE cloud_backup (id TEXT PRIMARY KEY, account_id TEXT, device_id TEXT, local_date TEXT, created_at TEXT, deleted_at TEXT, cleanup_requested_at TEXT, object_prefix TEXT, health_status TEXT, stored_bytes INTEGER)"),
      DB.prepare("CREATE TABLE backup_upload (id TEXT PRIMARY KEY, account_id TEXT, object_prefix TEXT, status TEXT, expected_bytes INTEGER, expires_at TEXT, cleanup_requested_at TEXT, inflight_writes INTEGER DEFAULT 0, completion_claim TEXT, completion_claim_until TEXT)"),
      DB.prepare("CREATE TABLE backup_upload_chunk (upload_id TEXT, chunk_index INTEGER, status TEXT, claim_id TEXT, claim_until TEXT)"),
      DB.prepare("CREATE TABLE backup_manifest_operation (id TEXT PRIMARY KEY,backup_id TEXT,object_key TEXT,status TEXT,expires_at TEXT,created_at TEXT)"),
      DB.prepare("CREATE TABLE account_backup_usage (account_id TEXT PRIMARY KEY, committed_bytes INTEGER, reserved_bytes INTEGER, updated_at TEXT)"),
      DB.prepare("CREATE TABLE backup_object_cleanup (id TEXT PRIMARY KEY, object_prefix TEXT UNIQUE, source_kind TEXT, source_id TEXT, account_id TEXT, attempts INTEGER DEFAULT 0, next_attempt_at TEXT, last_error TEXT, created_at TEXT, completed_at TEXT, retained_bytes INTEGER DEFAULT 0)"),
      DB.prepare("CREATE TABLE auth_challenge (id TEXT PRIMARY KEY, expires_at TEXT)"),
      DB.prepare("CREATE TABLE cloud_session (id TEXT PRIMARY KEY, refresh_expires_at TEXT, revoked_at TEXT)"),
      DB.prepare("CREATE TABLE restore_token (id TEXT PRIMARY KEY, expires_at TEXT, used_at TEXT, completed_at TEXT, claim_expires_at TEXT)"),
      DB.prepare("CREATE TABLE account (id TEXT PRIMARY KEY, status TEXT, unlicensed_expires_at TEXT)"),
      DB.prepare("CREATE TABLE account_license (account_id TEXT PRIMARY KEY)"),
      DB.prepare("CREATE TABLE rate_limit (bucket_key TEXT PRIMARY KEY, window_started_at TEXT)"),
      DB.prepare("CREATE TABLE device_nonce (nonce TEXT PRIMARY KEY, expires_at TEXT)"),
      DB.prepare("CREATE TABLE dashboard_sync_event (account_id TEXT, idempotency_key TEXT, revision INTEGER, event_type TEXT, created_at TEXT)"),
      DB.prepare("INSERT INTO account (id, status, unlicensed_expires_at) VALUES ('a1', 'active', '2099-01-01T00:00:00.000Z')"),
      DB.prepare("INSERT INTO account_backup_usage (account_id, committed_bytes, reserved_bytes, updated_at) VALUES ('a1', 1000, 100, '2026-07-01T00:00:00.000Z')"),
      DB.prepare("INSERT INTO backup_upload (id, account_id, object_prefix, status, expected_bytes, expires_at) VALUES ('u1', 'a1', 'prefix/u1', 'uploading', 100, '2020-01-01T00:00:00.000Z')"),
      DB.prepare("INSERT INTO cloud_backup (id, account_id, device_id, local_date, created_at, object_prefix, health_status, stored_bytes) VALUES ('b-new', 'a1', 'd1', '2026-07-30', '2026-07-30T00:00:00.000Z', 'prefix/new', 'healthy', 500)"),
      DB.prepare("INSERT INTO cloud_backup (id, account_id, device_id, local_date, created_at, object_prefix, health_status, stored_bytes) VALUES ('b-old', 'a1', 'd1', '2020-01-01', '2020-01-01T00:00:00.000Z', 'prefix/old', 'healthy', 500)")
    ]);
    await DB.prepare(`CREATE TRIGGER release_upload_reservation AFTER DELETE ON backup_upload
      WHEN OLD.status = 'uploading' BEGIN
        UPDATE account_backup_usage SET reserved_bytes = MAX(0, reserved_bytes - OLD.expected_bytes) WHERE account_id = OLD.account_id;
      END`).run();
    await DB.prepare(`CREATE TRIGGER release_backup_usage AFTER UPDATE OF deleted_at ON cloud_backup
      WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL BEGIN
        UPDATE account_backup_usage SET committed_bytes = MAX(0, committed_bytes - OLD.stored_bytes) WHERE account_id = OLD.account_id;
      END`).run();

    let failDelete = true;
    let orphanObjects=false,failPhysicalDelete=false;
    const BACKUPS = {
      async list(options) {
        if (failDelete) throw new Error("simulated-r2-delete-failure");
        if(options.prefix==="prefix/orphan/" && orphanObjects)return {objects:[{key:"prefix/orphan/one",size:17}],truncated:false};
        return { objects: [], truncated: false };
      },
      async delete() {if(failPhysicalDelete)throw new Error("simulated-physical-delete-failure");orphanObjects=false;}
    };
    const { cleanupBackups } = await import(pathToFileURL(path.join(__dirname, "..", "cloud", "worker", "src", "backups.js")).href);
    await cleanupBackups({ DB, BACKUPS });
    assert.equal(await DB.prepare("SELECT COUNT(*) AS count FROM backup_upload WHERE id = 'u1' AND cleanup_requested_at IS NOT NULL").first("count"), 1,
      "Expired uploads retain a closed upload record until physical deletion completes.");
    assert.equal(await DB.prepare("SELECT reserved_bytes FROM account_backup_usage WHERE account_id = 'a1'").first("reserved_bytes"), 100,
      "Failed object deletion must retain the upload reservation.");
    assert.equal(await DB.prepare("SELECT committed_bytes FROM account_backup_usage WHERE account_id = 'a1'").first("committed_bytes"), 1000,
      "Logical deletion must retain committed quota until object deletion succeeds.");
    const hiddenBackup = await DB.prepare("SELECT cleanup_requested_at, deleted_at FROM cloud_backup WHERE id = 'b-old'").first();
    assert(hiddenBackup.cleanup_requested_at && hiddenBackup.deleted_at === null,
      "R2 failure must leave a durable pending-cleanup backup state instead of a healthy visible row.");
    const queued = await DB.prepare("SELECT attempts, completed_at, last_error FROM backup_object_cleanup WHERE source_id = 'u1'").first();
    assert.equal(queued.attempts, 1);
    assert.equal(queued.completed_at, null);
    assert(queued.last_error.includes("simulated-r2-delete-failure"));

    failDelete = false;
    await DB.prepare("UPDATE backup_object_cleanup SET next_attempt_at = '2020-01-01T00:00:00.000Z'").run();
    await cleanupBackups({ DB, BACKUPS });
    const completed = await DB.prepare("SELECT completed_at, last_error FROM backup_object_cleanup WHERE source_id = 'u1'").first();
    assert(completed.completed_at && completed.last_error === "", "Scheduled cleanup must complete a previously failed R2 deletion.");
    const deletedBackup = await DB.prepare("SELECT health_status, deleted_at FROM cloud_backup WHERE id = 'b-old'").first();
    assert(deletedBackup.health_status === "deleted" && deletedBackup.deleted_at,
      "A successful retry must finalize the backup deletion in D1.");
    assert.equal(await DB.prepare("SELECT reserved_bytes FROM account_backup_usage WHERE account_id = 'a1'").first("reserved_bytes"), 0);
    assert.equal(await DB.prepare("SELECT committed_bytes FROM account_backup_usage WHERE account_id = 'a1'").first("committed_bytes"), 500);
    orphanObjects=true;failPhysicalDelete=true;
    await DB.prepare("INSERT INTO backup_object_cleanup(id,object_prefix,source_kind,source_id,account_id,next_attempt_at,created_at,last_error) VALUES('orphan','prefix/orphan','upload','missing-upload','a1','2020-01-01','2020-01-01','')").run();
    await cleanupBackups({DB,BACKUPS});
    assert.equal(await DB.prepare("SELECT reserved_bytes FROM account_backup_usage WHERE account_id='a1'").first("reserved_bytes"),17,"Pre-upgrade orphan objects must be accounted before retrying deletion.");
    failPhysicalDelete=false;
    await DB.prepare("UPDATE backup_object_cleanup SET next_attempt_at='2020-01-01' WHERE id='orphan'").run();
    await cleanupBackups({DB,BACKUPS});
    assert.equal(await DB.prepare("SELECT reserved_bytes FROM account_backup_usage WHERE account_id='a1'").first("reserved_bytes"),0);
    console.log("CLOUD_CLEANUP_TEST_PASS");
  } finally {
    await mf.dispose();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
