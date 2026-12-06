const crypto = require("crypto");
const { moneyContext } = require("../shared/money");
const { validateBackupNumericRow } = require("./backup-numeric");
const { moneyFormatVersion } = require("./money-format");
const { MONEY_V2_TARGET, MONEY_V2_LEGACY_TARGET } = require("../shared/money-contract");

const BACKUP_SCHEMA_VERSION = 8;
const MAX_BACKUP_TABLE_ROWS = 100000000;
const RETURN_ACCOUNT_TABLES = ["customer_return_account_state", "customer_return_account"];
const EXTRA_TABLES = ["mobile_order_submission", "historical_repair", "commission_return_state", "commission_allocation_correction"];
const V2_FUNDS_TABLES = ["customer_fund_operation", "customer_fund_source", "customer_fund_reservation", "customer_fund_movement",
  "customer_receipt", "customer_fund_order_application", "customer_refund", "customer_fund_opening", "customer_fund_recovery_offset", "customer_fund_correction", "customer_fund_merge_transfer", "goods_currency_price"];
const V2_PRICING_TABLES = ['order_pricing_operation', 'order_pricing_history'];
function targetForDatabase(db, rows) {
  const version = Number(rows(db, 'SELECT MAX(version) AS version FROM schema_migrations')[0]?.version || 0);
  return version >= MONEY_V2_TARGET.databaseSchemaVersion ? MONEY_V2_TARGET : MONEY_V2_LEGACY_TARGET;
}
const BACKUP_META_KEYS = ["settings_json", "system_admin_role_id", "commission_default_rule_version_id", "commission_business_time_zone",
  "migration_customer_commission_rules_v1", "migration_customer_commission_rules_pending_v1", "migration_customer_commission_accounts_v14",
  "finance_link_enabled", "finance_default_currency"];

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((entry) => entry === undefined ? "null" : canonicalJson(entry)).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
function* canonicalChunks(value) {
  if (Array.isArray(value)) {
    yield '[';
    for (let index = 0; index < value.length; index += 1) { if (index) yield ','; if (index in value) yield* canonicalChunks(value[index] === undefined ? null : value[index]); }
    yield ']'; return;
  }
  if (value && typeof value === 'object') {
    yield '{'; let first = true;
    for (const key of Object.keys(value).filter(key => value[key] !== undefined).sort()) {
      if (!first) yield ','; first = false;
      yield JSON.stringify(key) + ':'; yield* canonicalChunks(value[key]);
    }
    yield '}'; return;
  }
  yield JSON.stringify(value);
}
function checksum(value) {
  const hash = crypto.createHash('sha256'); let pieces = [], length = 0;
  for (const piece of canonicalChunks(value)) {
    if (typeof piece !== 'string') throw new TypeError('A backup checksum requires a JSON value.');
    pieces.push(piece); length += piece.length;
    if (length >= 64 * 1024) { hash.update(pieces.join('')); pieces = []; length = 0; }
  }
  if (pieces.length) hash.update(pieces.join(''));
  return hash.digest('hex');
}
function relationFingerprint(tables) {
  return checksum(Object.fromEntries(["role_permission","finance_account_scope"].map((table)=>[table,[...(tables[table] || [])].sort((a,b)=>canonicalJson(a).localeCompare(canonicalJson(b)))])));
}
function backupError(message) { return Object.assign(new Error(message), { code: "BACKUP_INTEGRITY_INVALID", status: 400 }); }
function tableGroups(tableNames) {
  const groups = { business: [], finance: [], commission: [] };
  const excluded = require('./backup-native').nonBusinessSnapshotTables();
  for (const table of [...new Set([...tableNames.filter((name) => !name.startsWith("ai_") && !excluded.has(name)), ...EXTRA_TABLES])]) {
    const group = table.startsWith("finance_") ? "finance" : /^(?:customer_commission|commission_)/.test(table) ? "commission" : "business";
    groups[group].push(table);
  }
  return groups;
}
function sanitizeAiBackup(value) {
  if (Array.isArray(value)) return value.map(sanitizeAiBackup);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !/(api[-_]?key|authorization|token|secret|password|credential)/i.test(key)).map(([key, entry]) => [key, sanitizeAiBackup(entry)]));
}
function captureSnapshot(db, rows, tableNames, data, ai, options = {}) {
  const format = moneyFormatVersion(db, (db, sql, params, fallback) => Object.values(rows(db, sql, params)[0] || {})[0] ?? fallback);
  const target = format === 2 ? targetForDatabase(db, rows) : null;
  const tableInventory = format === 2 ? [...new Set([...tableNames, ...V2_FUNDS_TABLES, ...(target.snapshotVersion >= 4 ? V2_PRICING_TABLES : [])])] : tableNames;
  const modules = {};
  for (const [name, names] of Object.entries(tableGroups(tableInventory))) {
    const tables = Object.fromEntries(names.map((table) => [table, rows(db, `SELECT * FROM ${table} ORDER BY ${require('./backup-native').tableOrder(db, table)}`)
      .map(row => table === 'audit_log' ? require('./audit-payload').auditTableRowForBackup(row) : row)]));
    const counts = Object.fromEntries(Object.entries(tables).map(([table, values]) => [table, values.length]));
    modules[name] = { version: 1, tables, counts, checksum: checksum(tables) };
  }
  const meta = Object.fromEntries(rows(db, `SELECT key,value FROM app_meta WHERE key IN (${BACKUP_META_KEYS.map((_, index) => `$key${index}`).join(",")})`,
    Object.fromEntries(BACKUP_META_KEYS.map((key, index) => [`$key${index}`, key]))).map((row) => [row.key, row.value]));
  const snapshot = { version: format === 2 ? target.snapshotVersion : 2, amountFormatVersion: format,
    ...(options.aiAsOf ? {aiAsOf:options.aiAsOf} : {}),
    ...(format === 2 ? { amountEncoding: "minor-integer" } : {}), data, ai: sanitizeAiBackup(ai), modules, meta };
  snapshot.checksum = checksum(snapshot);
  return { schemaVersion: format === 2 ? target.backupSchemaVersion : BACKUP_SCHEMA_VERSION,
    amountFormatVersion: format, minimumMoneyReaderVersion: format, exportedAt: options.aiAsOf || new Date().toISOString(), snapshot };
}
function verifySnapshot(db, rows, tableNames, snapshot) {
  if (!snapshot || ![1, 2, 3, 4].includes(snapshot.version) || !snapshot.data || !snapshot.modules) throw backupError("完整备份的 snapshot 容器无效。");
  const { checksum: expected, ...content } = snapshot;
  if (checksum(content) !== expected) throw backupError("备份整体校验不一致，请使用完整原文件。");
  const format = snapshot.version >= 3 ? 2 : 1;
  const targetFormat = moneyFormatVersion(db, (db, sql, params, fallback) => Object.values(rows(db, sql, params)[0] || {})[0] ?? fallback);
  if ((snapshot.version >= 2 && snapshot.amountFormatVersion !== format)
    || (Object.hasOwn(snapshot, "amountFormatVersion") && snapshot.amountFormatVersion !== format)
    || (format === 2 && snapshot.amountEncoding !== "minor-integer") || targetFormat !== format
    || snapshot.migration?.state === "prepared-not-activatable") throw backupError("该金额格式需要先完成受控迁移，不能直接覆盖当前账本。");
  // Format and generation metadata belong to the trusted database runtime.
  // A checksummed import must not replace them through extra metadata keys.
  if (!snapshot.meta || Array.isArray(snapshot.meta) || typeof snapshot.meta !== "object"
    || Object.entries(snapshot.meta).some(([key, value]) => !BACKUP_META_KEYS.includes(key) || typeof value !== "string")) {
    throw backupError("备份包含不支持的系统元数据，不能覆盖账本格式或运行时身份。");
  }
  if(Object.keys(snapshot.modules).sort().join("|")!=="business|commission|finance")throw backupError("备份模块版本不完整或不受支持。");
  if(!snapshot.ai || typeof snapshot.ai!=="object")throw backupError("备份缺少 AI 配置模块。");
  const aiKeys=["providers","models","routes","conversations","messages","toolExecutions","reminders","documents","generatedFiles","health"];
  for(const key of aiKeys)if(!Array.isArray(snapshot.ai[key]))throw backupError(`备份 AI ${key} 列表缺失。`);
  const providerIds=new Set(snapshot.ai.providers.map(row=>row.id)),conversationIds=new Set(snapshot.ai.conversations.map(row=>row.id));
  if(providerIds.size!==snapshot.ai.providers.length || conversationIds.size!==snapshot.ai.conversations.length)throw backupError("备份 AI 记录编号重复。");
  if(snapshot.ai.models.some(model=>!providerIds.has(model.providerId) || !model.modelId)
    || snapshot.ai.messages.some(message=>!conversationIds.has(message.conversationId)))throw backupError("备份 AI 配置或消息关联无效。");
  const tables = {};
  const tableInventory = format === 2 ? [...new Set([...tableNames, ...V2_FUNDS_TABLES, ...(snapshot.version >= 4 ? V2_PRICING_TABLES : [])])] : tableNames;
  for (const [name, names] of Object.entries(tableGroups(tableInventory))) {
    const sourceNames = snapshot.version === 1 ? names.filter(table => !RETURN_ACCOUNT_TABLES.includes(table)) : names;
    const module = snapshot.modules[name];
    if (!module || module.version !== 1 || checksum(module.tables) !== module.checksum) throw backupError(`备份 ${name} 模块缺失或校验失败。`);
    if (Object.keys(module.tables).sort().join("|") !== [...sourceNames].sort().join("|")) throw backupError(`备份 ${name} 模块的关系表不完整。`);
    for (const table of sourceNames) {
      const records = module.tables[table];
      if (!Array.isArray(records) || records.length > MAX_BACKUP_TABLE_ROWS || records.length !== module.counts[table]) throw backupError(`备份 ${table} 记录数量无效。`);
      const columnInfo = rows(db, `PRAGMA table_info(${table})`);
      const columns = new Set(columnInfo.map((column) => column.name));
      for (const record of records) {
        if (!record || typeof record !== "object" || Object.keys(record).some((key) => !columns.has(key))) throw backupError(`备份 ${table} 字段无效。`);
        for (const value of Object.values(record)) if (value !== null && !["string", "number"].includes(typeof value)) throw backupError(`备份 ${table} 的字段类型无效。`);
        try {
          if (format === 2) require("./money-v2-integrity").validateV2NumericRow(table, record, columnInfo);
          else validateBackupNumericRow(table, record, columnInfo);
        }
        catch (error) { throw backupError(`备份 ${error.message}`); }
      }
      tables[table] = records;
    }
  }
  // Version-7 inputs are validated unchanged first; account initialization
  // derives currencies from their business evidence inside the later import.
  if (snapshot.version === 1) for (const table of RETURN_ACCOUNT_TABLES) tables[table] = [];
  const returnStates = new Map(tables.customer_return_account_state.map(row => [row.customer_id, row.status]));
  for (const account of tables.customer_return_account) {
    if (returnStates.get(account.customer_id) !== "ready" || account.amount_format_version !== format || !Number.isSafeInteger(account.available_balance) || account.available_balance < 0) {
      throw backupError("备份退货账户的状态、币种金额格式或余额无效。");
    }
    try { moneyContext(account.currency_code); } catch { throw backupError("备份退货账户币种无效。"); }
  }
  if (Object.keys(snapshot.meta || {}).some((key) => !BACKUP_META_KEYS.includes(key))) throw backupError("备份包含不允许导入的本机配置。");
  if (Number(snapshot.meta.system_admin_role_id || 0) !== Number(snapshot.data.settings?.systemAdminRoleId || 0)) throw backupError("备份管理员身份与预览不一致。");
  let storedSettings;
  try { storedSettings=JSON.parse(snapshot.meta.settings_json || "{}"); } catch { throw backupError("备份系统设置无效。"); }
  const presentedSettings={...(snapshot.data.settings || {})};
  storedSettings.systemAdminRoleId=Number(snapshot.meta.system_admin_role_id || 0);
  for(const settings of [storedSettings,presentedSettings]){
    if(Object.hasOwn(settings,'amountFormatVersion')&&settings.amountFormatVersion!==format)throw backupError('备份设置中的金额格式与备份版本不一致。');
    // Old exports omitted this derived setting. Its authoritative value comes
    // from the validated snapshot contract, not settings_json defaults.
    delete settings.amountFormatVersion;
  }
  if(snapshot.meta.commission_business_time_zone!==undefined){
    for(const settings of [storedSettings,presentedSettings]){
      if(Object.hasOwn(settings,'commissionBusinessTimeZone')&&settings.commissionBusinessTimeZone!==snapshot.meta.commission_business_time_zone)throw backupError('备份佣金业务时区与元数据不一致。');
      delete settings.commissionBusinessTimeZone;
    }
  }
  // These are regenerated by the trusted runtime. A restore deliberately gets
  // a new ledger generation, which is not an imported business setting.
  for(const key of ["businessNoCounters","mobileLedgerIdentity","ledgerGeneration","databaseSchemaVersion","orderPricingVersion"]) {delete storedSettings[key];delete presentedSettings[key];}
  if(checksum(storedSettings)!==checksum(presentedSettings))throw backupError("备份系统设置与预览不一致。");
  const authFields = { app_user: { id: "id", username: "username", role_id: "roleId", role: "role", status: "status" }, role: { id: "id", name: "name", code: "code", scope: "scope" } };
  for (const [table, fields] of Object.entries(authFields)) {
    for (const row of tables[table]) {
      let payload;
      try { payload = JSON.parse(row.payload_json); } catch { throw backupError("备份认证记录快照无效。"); }
      for (const [column, field] of Object.entries(fields)) if (String(row[column] ?? "") !== String(payload[field] ?? "")) throw backupError(`备份 ${table}.${column} 与认证快照不一致。`);
    }
  }
  const indexes = new Map();
  const referenceErrors = [];
  for (const [table, records] of Object.entries(tables)) {
    const foreignKeys = rows(db, `PRAGMA foreign_key_list(${table})`);
    const groups = new Map();
    for (const key of foreignKeys) { if (!groups.has(key.id)) groups.set(key.id, []); groups.get(key.id).push(key); }
    for (const fields of groups.values()) {
      fields.sort((a, b) => a.seq - b.seq);
      const parent = fields[0].table;
      if (!tables[parent]) continue;
      const indexKey = `${parent}:${fields.map((field) => field.to).join(",")}`;
      if (!indexes.has(indexKey)) indexes.set(indexKey, new Set(tables[parent].map((row) => JSON.stringify(fields.map((field) => row[field.to])))));
      const index = indexes.get(indexKey);
      for (const record of records) {
        const values = fields.map((field) => record[field.from]);
        if (values.some((value) => value === null || value === undefined)) continue;
        if (!index.has(JSON.stringify(values)) && referenceErrors.length < 100) referenceErrors.push(`${table} ${record.id || ""} → ${parent}`);
      }
    }
  }
  if (referenceErrors.length) throw backupError(`备份存在关联错误：${referenceErrors.join("；")}`);
  if (format === 2) {
    require('./order-pricing').validatePricingSnapshot(snapshot, tables);
    const paymentIssues=[];
    require('./money-migration').verifyEmbeddedPayments(tables,paymentIssues);
    if(paymentIssues.length)throw Object.assign(backupError('付款及其分摊、渠道与原单嵌套快照不一致。'),{details:paymentIssues});
    require("./money-v2-integrity").validateV2FundsTables(tables);
  }
  return { tables, modules: Object.fromEntries(Object.entries(snapshot.modules).map(([name, module]) => [name, { complete: true, version: module.version, counts: module.counts }])), referenceErrors };
}
function restoreSnapshotTables(db, rows, tables) {
  const remaining = new Set(Object.keys(tables)), ordered = [];
  while (remaining.size) {
    const next = [...remaining].filter((table) => rows(db, `PRAGMA foreign_key_list(${table})`).every((key) => key.table === table || !remaining.has(key.table)));
    if (!next.length) throw backupError("备份表依赖存在循环，无法安全恢复。");
    for (const table of next) { ordered.push(table); remaining.delete(table); }
  }
  const preserved = new Set(["app_user", "role", "business_no_counter"]);
  // Self references also apply while clearing old rows (for example movement
  // reversals and category parents), not only while inserting the backup.
  db.run("PRAGMA defer_foreign_keys = ON");
  for (const table of [...ordered].reverse()) if (!preserved.has(table)) db.run(`DELETE FROM ${table}`);
  // Deferral only covers self-references (category trees and reversed transactions);
  // all different-table parents are inserted first.
  for (const table of ordered) {
    const info = rows(db, `PRAGMA table_info(${table})`);
    const columns = info.map((column) => column.name);
    const primary = info.filter((column) => column.pk).sort((a, b) => a.pk - b.pk).map((column) => column.name);
    const conflict = preserved.has(table) ? ` ON CONFLICT(${primary.join(",")}) DO UPDATE SET ${columns.filter((column) => !primary.includes(column)).map((column) => `${column}=${table === "business_no_counter" && column === "max_no" ? `MAX(${table}.max_no,excluded.max_no)` : `excluded.${column}`}`).join(",")}` : "";
    for (const record of tables[table]) {
      const rowColumns = columns.filter((column) => Object.prototype.hasOwnProperty.call(record, column));
      db.run(`INSERT INTO ${table} (${rowColumns.map((column) => `"${column}"`).join(",")}) VALUES (${rowColumns.map((_, index) => `$v${index}`).join(",")})${conflict}`,
        Object.fromEntries(rowColumns.map((column, index) => [`$v${index}`, record[column]])));
    }
  }
  for (const table of ["app_user", "role"]) {
    const keep = new Set(tables[table].map((row) => Number(row.id)));
    for (const row of rows(db, `SELECT id FROM ${table}`)) if (!keep.has(Number(row.id))) db.run(`DELETE FROM ${table} WHERE id=$id`, { $id: row.id });
  }
}
module.exports = { BACKUP_SCHEMA_VERSION, MAX_BACKUP_TABLE_ROWS, BACKUP_META_KEYS, V2_FUNDS_TABLES, V2_PRICING_TABLES, targetForDatabase, tableGroups, canonicalJson, canonicalChunks, checksum, relationFingerprint, captureSnapshot, verifySnapshot, restoreSnapshotTables,
  captureSnapshotFile: options => require('./backup-stream').captureSnapshotFile(options),
  openSnapshotFile: (file, options) => require('./backup-parser').openSnapshotFile(file, options),
  openSnapshotIndex: (file, options) => require('./backup-parser').openSnapshotIndex(file, options),
  verifySnapshotFile: (index, db, options) => require('./backup-verify').verifySnapshotFile(index, db, options) };
