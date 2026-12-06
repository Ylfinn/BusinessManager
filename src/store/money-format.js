const MONEY_FORMAT_LEGACY = 1;
const MONEY_FORMAT_MINOR_UNITS = 2;
const MIGRATION_TABLE = "money_v2_schema_migrations";
const { MONEY_V2_TARGET, MONEY_V2_LEGACY_TARGET } = require("../shared/money-contract");

// Integration capability is deliberately restricted to disposable test ledgers.
// There is no IPC argument or business-data flag that enables it. Remove this
// staging gate only when the complete runtime/restore protocol is accepted.
function isolatedV2Runtime(dbPath) {
  if (process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES !== "1" || process.env.BUSINESS_MANAGER_V2_RUNTIME_TEST !== "1" || !dbPath) return false;
  try {
    const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
    const relative = path.relative(fs.realpathSync(os.tmpdir()), fs.realpathSync(dbPath));
    const first = relative.split(path.sep)[0];
    return !path.isAbsolute(relative) && !relative.startsWith("..") && /^business-manager-money-v2-runtime-[A-Za-z0-9-]+$/.test(first);
  } catch { return false; }
}
// MONEY-V2-INTEGRATION (2026-10-04): 用户已重启 V2；完整数据/接口/迁移
// 验证通过前继续保留拒绝保护。schema17/backup8仍不表示格式2已就绪。

function moneyFormatVersion(db, scalar) {
  try {
    const metaType = scalar(db, "SELECT type FROM sqlite_master WHERE name='app_meta'", {}, "");
    if (metaType && metaType !== "table") throw new Error("金额元数据必须来自关系表。");
    const raw = metaType ? scalar(db, `SELECT CASE
      WHEN COUNT(*) = 0 THEN '1'
      WHEN COUNT(*) = 1 AND MIN(typeof(value)) = 'text' THEN MIN(value)
      ELSE 'invalid' END
      FROM app_meta WHERE key='amount_format_version'`, {}, "invalid") : MONEY_FORMAT_LEGACY;
    if (!/^[12]$/.test(String(raw))) throw new Error("账本金额格式标记无效。");
    return Number(raw);
  } catch (cause) {
    // Metadata corruption must not be mistaken for an unavailable SQLite
    // engine and trigger emergency fallback to a stale JSON business snapshot.
    throw Object.assign(new Error("无法验证账本金额格式，请使用兼容版本或核对原始备份；不能推测金额单位。", { cause }), { code: "MONEY_FORMAT_UNSUPPORTED" });
  }
}

// Legacy ledgers retain major-unit storage. V2 reads require either completed
// activation evidence or the explicit isolated fixture capability. An ordinary
// version marker alone must never open a staged or imported minor-unit image.
function assertRuntimeMoneyFormat(db, scalar, options = {}) {
  const version = moneyFormatVersion(db, scalar);
  if(version===2 && scalar(db,"SELECT value FROM app_meta WHERE key='money_migration_status'",{},'')==='candidate-review') {
    throw Object.assign(new Error('这是待核对的金额迁移候选库，不能作为正式账本经营。'),
      {code:'MONEY_FORMAT_UNSUPPORTED',reasonCode:'MONEY_MIGRATION_REVIEW_REQUIRED'});
  }
  const sealed = scalar(db, "SELECT type FROM sqlite_master WHERE name='schema_migrations'", {}, "") === "view"
    || Number(scalar(db, "SELECT COUNT(*) FROM sqlite_master WHERE name=$name", { $name: MIGRATION_TABLE }, 0)) > 0;
  if(version===2 && sealed && scalar(db,"SELECT value FROM app_meta WHERE key='money_migration_status'",{},'')==='active'){
    const hasControl=scalar(db,"SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='money_migration_control'",{},0)===1;
    const activated=hasControl&&scalar(db,`SELECT COUNT(*) FROM money_migration_control WHERE singleton=1 AND stage='active'
      AND activated_at IS NOT NULL AND length(source_database_hash)=64
      AND ledger_generation=(SELECT value FROM app_meta WHERE key='ledger_generation')`,{},0)===1;
    const schemaVersion=Number(scalar(db,'SELECT MAX(version) FROM schema_migrations',{},0));
    if(!activated||![MONEY_V2_LEGACY_TARGET.databaseSchemaVersion,MONEY_V2_TARGET.databaseSchemaVersion].includes(schemaVersion))throw Object.assign(new Error('金额升级启用证据不完整，请进入维护模式核对。'),{code:'MONEY_FORMAT_UNSUPPORTED'});
    return Object.freeze({amountFormatVersion:2,storageUnit:'minor',schemaVersion,integrationOnly:false,orderPricingSupported:schemaVersion===MONEY_V2_TARGET.databaseSchemaVersion});
  }
  if (version === 2 && isolatedV2Runtime(options.dbPath)) {
    const schemaVersion = Number(scalar(db, "SELECT MAX(version) FROM schema_migrations", {}, 0));
    if (schemaVersion !== MONEY_V2_TARGET.databaseSchemaVersion) throw Object.assign(new Error("隔离金额 V2 账本结构版本不完整。"), { code: "MONEY_FORMAT_UNSUPPORTED" });
    return Object.freeze({ amountFormatVersion: 2, storageUnit: "minor", schemaVersion, integrationOnly: true });
  }
  if (version !== MONEY_FORMAT_LEGACY || sealed) throw Object.assign(new Error("该账本使用当前运行时尚不支持的金额格式，请使用兼容版本打开；原账本未被转换。"), { code: "MONEY_FORMAT_UNSUPPORTED" });
  return Object.freeze({ amountFormatVersion: version, storageUnit: "major" });
}

// Call only inside the completed minor-unit migration transaction. Legacy
// clients always write schema_migrations during startup; a read-only view makes
// that startup fail before they can interpret stored minor units as whole money.
function sealLegacyMoneyReader(db, scalar) {
  if (moneyFormatVersion(db, scalar) !== MONEY_FORMAT_MINOR_UNITS) throw Object.assign(new Error("金额迁移尚未完成，不能切换读取保护。"), { code: "MONEY_MIGRATION_NOT_READY" });
  const type = scalar(db, "SELECT type FROM sqlite_master WHERE name='schema_migrations'", {}, "");
  if (type === "view") {
    if (scalar(db, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=$name", { $name: MIGRATION_TABLE }, 0) !== 1) throw new Error("金额读取保护的版本表缺失。");
    return;
  }
  if (type !== "table") throw new Error("原账本版本表缺失。");
  db.run(`ALTER TABLE schema_migrations RENAME TO ${MIGRATION_TABLE}`);
  db.run(`CREATE VIEW schema_migrations AS SELECT version,applied_at FROM ${MIGRATION_TABLE}`);
}

function schemaVersionWriteTable(db, scalar) {
  return scalar(db, "SELECT type FROM sqlite_master WHERE name='schema_migrations'", {}, "") === "view" ? MIGRATION_TABLE : "schema_migrations";
}

module.exports = { MONEY_FORMAT_LEGACY, MONEY_FORMAT_MINOR_UNITS, moneyFormatVersion, assertRuntimeMoneyFormat, sealLegacyMoneyReader, schemaVersionWriteTable };
