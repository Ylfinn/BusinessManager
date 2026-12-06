'use strict';
const VERSION = 1;
const TARGET_NAME_SQL = "CASE WHEN json_valid(payload_json) THEN COALESCE(json_extract(payload_json,'$.targetName'),'') ELSE '' END";
const INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_audit_access_v1_time ON audit_log(created_at DESC,id DESC,actor,action,entity_type,entity_id,entity_no,summary,${TARGET_NAME_SQL});
CREATE INDEX IF NOT EXISTS idx_audit_access_v1_action ON audit_log(action,created_at DESC,id DESC,actor,entity_type,entity_id,entity_no,summary,${TARGET_NAME_SQL});
`;
function ensure(db) {
  const result = db.exec("SELECT (SELECT value FROM app_meta WHERE key='audit_access_path_version'),(SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN ('idx_audit_access_v1_time','idx_audit_access_v1_action'))")[0]?.values[0];
  if (result && Number(result[0]) === VERSION && Number(result[1]) === 2) return;
  db.run('SAVEPOINT audit_access_paths');
  try {
    db.run(INDEX_SQL);
    db.run("INSERT INTO app_meta(key,value,updated_at) VALUES('audit_access_path_version',$version,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at", { $version: String(VERSION) });
    db.run('RELEASE audit_access_paths');
  } catch (error) {
    try { db.run('ROLLBACK TO audit_access_paths'); db.run('RELEASE audit_access_paths'); } catch {}
    throw error;
  }
}
module.exports = { VERSION, TARGET_NAME_SQL, INDEX_SQL, ensure };
