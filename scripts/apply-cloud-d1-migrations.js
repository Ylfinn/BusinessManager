const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const root = path.resolve(__dirname, "..");
const workerRoot = path.join(root, "cloud", "worker");
const wrangler = path.join(workerRoot, "node_modules", "wrangler", "bin", "wrangler.js");
const wranglerConfigPath = path.join(workerRoot, "wrangler.jsonc");
const integrityMigrationName = "0007_backup_integrity.sql";
const integrityMigrationPath = path.join(workerRoot, "migrations", integrityMigrationName);
const auditMigrationName = "0014_audit_remediation.sql";
const auditMigrationPath = path.join(workerRoot,"migrations",auditMigrationName);
const expectedAuditObjects = ["dashboard_live_probe","backup_upload_chunk","trg_backup_chunk_reserve_guard","trg_backup_chunk_reserve_insert","trg_backup_upload_extra_reservation"];
const expectedAuditColumns = ["backup_upload.cleanup_requested_at","backup_upload.chunk_tracking_version","backup_upload.reserved_chunk_bytes",
  "backup_upload.extra_reserved_bytes","backup_upload.inflight_writes","backup_upload.completion_claim","backup_upload.completion_claim_until",
  "backup_object_cleanup.retained_bytes","backup_upload_chunk.claim_until","dashboard_live_probe.business_time_zone"];

function normalizedSql(sql) { return String(sql || "").replace(/\s+/g," ").trim().replace(/;$/,""); }
function removeMigrationRuntime(directory) {
  const resolved=path.resolve(directory),temporaryRoot=path.resolve(os.tmpdir())+path.sep;
  if(!resolved.startsWith(temporaryRoot) || !/^business-manager-d1-(?:migrate|before-audit)-/.test(path.basename(resolved)))throw new Error("迁移临时目录边界校验失败。");
  fs.rmSync(resolved,{recursive:true,force:true});
}
function auditTriggerDefinitions() {
  const {unstable_splitSqlQuery}=require(path.join(workerRoot,"node_modules","wrangler"));
  return new Map(unstable_splitSqlQuery(fs.readFileSync(auditMigrationPath,"utf8"))
    .filter(sql=>/^CREATE TRIGGER /i.test(sql.trim())).map(sql=>[/^CREATE TRIGGER (\w+)/i.exec(sql.trim())[1],normalizedSql(sql)]));
}
function classifyAuditMigration(inventory) {
  const found=new Set([...(inventory.schema || []),...(inventory.columns || [])]);
  const count=[...expectedAuditObjects,...expectedAuditColumns].filter(name=>found.has(name)).length;
  if(!count)return "absent";
  if(count!==expectedAuditObjects.length+expectedAuditColumns.length)return "partial";
  for(const [name,sql] of auditTriggerDefinitions())if(normalizedSql(inventory.triggers?.[name])!==sql)return "partial";
  return "complete";
}

function readAuditMigrationInventory(environment,databaseName) {
  const names=[...new Set([...expectedAuditObjects,...auditTriggerDefinitions().keys()])].map(name=>`'${name}'`).join(",");
  const results=queryRemote(environment,databaseName,`
    SELECT 'schema' AS kind,name AS value,sql AS definition FROM sqlite_schema WHERE name IN (${names});
    SELECT 'column' AS kind,'backup_upload.' || name AS value,NULL AS definition FROM pragma_table_info('backup_upload')
      WHERE name IN ('cleanup_requested_at','chunk_tracking_version','reserved_chunk_bytes','extra_reserved_bytes','inflight_writes','completion_claim','completion_claim_until')
    UNION ALL SELECT 'column','backup_object_cleanup.' || name,NULL FROM pragma_table_info('backup_object_cleanup') WHERE name='retained_bytes'
    UNION ALL SELECT 'column','backup_upload_chunk.' || name,NULL FROM pragma_table_info('backup_upload_chunk') WHERE name='claim_until'
    UNION ALL SELECT 'column','dashboard_live_probe.' || name,NULL FROM pragma_table_info('dashboard_live_probe') WHERE name='business_time_zone';
  `).flatMap(result=>result.results || []);
  return {schema:results.filter(row=>row.kind==="schema").map(row=>row.value),columns:results.filter(row=>row.kind==="column").map(row=>row.value),
    triggers:Object.fromEntries(results.filter(row=>row.kind==="schema" && row.value.startsWith("trg_")).map(row=>[row.value,row.definition]))};
}

function applyAuditMigration(environment,databaseName) {
  const pending=listPending(environment,databaseName);
  if(!pending.includes(auditMigrationName))return;
  if(pending.some(name=>name<auditMigrationName))throw new Error("0014 的前置迁移未完成，请先处理前置结构。");
  const state=classifyAuditMigration(readAuditMigrationInventory(environment,databaseName));
  if(state==="partial")throw new Error("0014 部分落库或触发器定义不一致；已停止，不能重复 ALTER 或强行登记迁移。");
  if(state==="absent") {
    console.log("通过 D1 文件事务应用 0014_audit_remediation.sql。");
    runWrangler(["d1","execute",...remoteArgs(environment,databaseName),"--yes","--file",auditMigrationPath]);
  }
  if(classifyAuditMigration(readAuditMigrationInventory(environment,databaseName))!=="complete")throw new Error("0014 文件导入后的完整性检查失败。");
  runWrangler(["d1","execute",...remoteArgs(environment,databaseName),"--yes","--command",
    `INSERT INTO d1_migrations(name) SELECT '${auditMigrationName}' WHERE NOT EXISTS(SELECT 1 FROM d1_migrations WHERE name='${auditMigrationName}')`]);
  console.log("0014 结构、字段和全部触发器定义校验通过。");
}

const expectedSchemaObjects = Object.freeze([
  "account_backup_usage",
  "backup_object_cleanup",
  "idx_backup_cleanup_retry",
  "idx_restore_token_claim",
  "trg_account_backup_usage_insert",
  "trg_backup_upload_quota_insert",
  "trg_backup_upload_reserve_insert",
  "trg_backup_upload_quota_reactivate",
  "trg_backup_upload_reserve_reactivate",
  "trg_backup_upload_release_status",
  "trg_backup_upload_quota_resize",
  "trg_backup_upload_reserve_resize",
  "trg_backup_upload_release_delete",
  "trg_cloud_backup_commit_insert",
  "trg_cloud_backup_release_update",
  "trg_cloud_backup_release_delete",
  "trg_license_quota_insert",
  "trg_license_quota_decrease",
  "trg_license_redemption_requires_consumed_key",
  "trg_device_revoked_no_reactivation"
]);

const expectedColumns = Object.freeze([
  "account.auth_revision",
  "cloud_backup.cleanup_requested_at",
  "cloud_session.rotation_id",
  "restore_token.claim_expires_at",
  "restore_token.claimed_at",
  "restore_token.completed_at",
  "restore_token.protocol_version"
]);

const expectedDashboardSchema = Object.freeze([
  "dashboard_password_session",
  "dashboard_sync_event",
  "idx_dashboard_password_session_account",
  "idx_dashboard_access_session_action",
  "idx_dashboard_sync_event_time",
  "dashboard_sales_projection_state",
  "dashboard_sales_period",
  "dashboard_sales_item_period",
  "dashboard_sales_upload",
  "dashboard_sales_upload_chunk",
  "idx_dashboard_sales_period_range",
  "dashboard_live_probe", "backup_upload_chunk", "trg_backup_chunk_reserve_guard",
  "trg_backup_chunk_reserve_insert", "trg_backup_upload_extra_reservation"
]);

const expectedDashboardColumns = Object.freeze([
  "cloud_session.family_id",
  "dashboard_mfa_factor.pending_expires_at",
  "dashboard_mfa_factor.setup_id",
  "dashboard_access_audit.session_id",
  "dashboard_tenant.synced_revision",
  "dashboard_tenant.sync_lock",
  "dashboard_tenant.last_heartbeat_proof_at",
  "dashboard_sales_projection_state.generation",
  "dashboard_sales_projection_state.reference_date",
  "dashboard_sales_projection_state.daily_from",
  "dashboard_live_probe.business_time_zone", "dashboard_live_probe.claim_until",
  "backup_upload.cleanup_requested_at", "backup_upload.chunk_tracking_version", "backup_upload.reserved_chunk_bytes",
  "backup_upload.extra_reserved_bytes", "backup_upload.inflight_writes", "backup_upload.completion_claim", "backup_upload.completion_claim_until",
  "backup_upload_chunk.claim_until", "backup_object_cleanup.retained_bytes",
  "restore_token.claim_id", "restore_token.claim_limit_at"
]);

function stripAnsi(value) {
  return String(value || "").replace(/\u001b\[[0-9;]*m/g, "");
}

function parsePendingMigrations(output) {
  return [...new Set(stripAnsi(output).match(/\b\d{4}_[A-Za-z0-9._-]+\.sql\b/g) || [])].sort();
}

function classifyIntegrityState(inventory) {
  const schema = new Set(inventory.schema || []);
  const columns = new Set(inventory.columns || []);
  const present = expectedSchemaObjects.filter((name) => schema.has(name)).length
    + expectedColumns.filter((name) => columns.has(name)).length;
  const total = expectedSchemaObjects.length + expectedColumns.length;
  if (present === 0) return "absent";
  if (present === total) return "complete";
  return "partial";
}

function assertCompleteInventory(inventory) {
  const schema = new Set(inventory.schema || []);
  const columns = new Set(inventory.columns || []);
  const missingSchema = expectedSchemaObjects.filter((name) => !schema.has(name));
  const missingColumns = expectedColumns.filter((name) => !columns.has(name));
  if (missingSchema.length || missingColumns.length) {
    throw new Error(`0007 结构校验失败。缺少对象：${[...missingSchema, ...missingColumns].join(", ")}`);
  }
}

function runWrangler(args, options = {}) {
  const result = spawnSync(process.execPath, [wrangler, ...args], {
    cwd: options.cwd || workerRoot,
    encoding: "utf8",
    windowsHide: true
  });
  if (options.echo !== false) {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
  }
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Wrangler 命令失败（退出码 ${result.status}）：${args.join(" ")}`);
  }
  return result;
}

function parseJsonOutput(output) {
  const text = String(output || "").trim();
  if (!text) throw new Error("Wrangler 未返回 JSON 结果。");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`无法解析 Wrangler JSON 输出：${error.message}`);
  }
}

function loadEnvironment(environment) {
  if (!fs.existsSync(wrangler)) throw new Error("未找到 cloud/worker 的 Wrangler，请先安装云端依赖。");
  const config = JSON.parse(fs.readFileSync(wranglerConfigPath, "utf8"));
  const envConfig = config.env?.[environment];
  const database = envConfig?.d1_databases?.find((item) => item.binding === "DB");
  if (!envConfig || !database?.database_name || !database?.database_id) {
    throw new Error(`wrangler.jsonc 未配置 ${environment} 的 DB 绑定。`);
  }
  return { config, envConfig, database };
}

function remoteArgs(environment, databaseName) {
  return [databaseName, "--remote", "--env", environment];
}

function listPending(environment, databaseName) {
  const result = runWrangler([
    "d1", "migrations", "list", ...remoteArgs(environment, databaseName)
  ], { echo: false });
  process.stdout.write(result.stdout || "");
  process.stderr.write(result.stderr || "");
  return parsePendingMigrations(`${result.stdout || ""}\n${result.stderr || ""}`);
}

function queryRemote(environment, databaseName, sql) {
  const result = runWrangler([
    "d1", "execute", ...remoteArgs(environment, databaseName), "--json", "--command", sql
  ], { echo: false });
  if (result.stderr) process.stderr.write(result.stderr);
  return parseJsonOutput(result.stdout);
}

function readIntegrityInventory(environment, databaseName) {
  const objectValues = expectedSchemaObjects.map((name) => `'${name}'`).join(",");
  const sql = `
    SELECT 'schema' AS kind, name AS value
    FROM sqlite_schema
    WHERE name IN (${objectValues})
    UNION ALL
    SELECT 'column', 'account.' || name FROM pragma_table_info('account') WHERE name = 'auth_revision'
    UNION ALL
    SELECT 'column', 'cloud_backup.' || name FROM pragma_table_info('cloud_backup') WHERE name = 'cleanup_requested_at'
    UNION ALL
    SELECT 'column', 'cloud_session.' || name FROM pragma_table_info('cloud_session') WHERE name = 'rotation_id'
    UNION ALL
    SELECT 'column', 'restore_token.' || name FROM pragma_table_info('restore_token')
      WHERE name IN ('claimed_at', 'claim_expires_at', 'completed_at', 'protocol_version')
    ORDER BY kind, value;
  `;
  const rows = queryRemote(environment, databaseName, sql)[0]?.results || [];
  return {
    schema: rows.filter((row) => row.kind === "schema").map((row) => row.value),
    columns: rows.filter((row) => row.kind === "column").map((row) => row.value)
  };
}

function verifyUsageBackfill(environment, databaseName) {
  const sql = `
    SELECT
      (SELECT COUNT(*) FROM account) AS account_count,
      (SELECT COUNT(*) FROM account_backup_usage) AS usage_count,
      (SELECT COUNT(*) FROM account a
        LEFT JOIN account_backup_usage u ON u.account_id = a.id
        WHERE u.account_id IS NULL) AS missing_usage_rows;
  `;
  const row = queryRemote(environment, databaseName, sql)[0]?.results?.[0];
  if (!row || Number(row.missing_usage_rows) !== 0 || Number(row.usage_count) < Number(row.account_count)) {
    throw new Error(`0007 账户用量回填校验失败：${JSON.stringify(row || {})}`);
  }
  console.log(`账户用量回填校验通过：${row.usage_count}/${row.account_count}。`);
}

function verifyDashboardSchema(environment, databaseName, query = queryRemote) {
  const schemaValues = expectedDashboardSchema.map((name) => `'${name}'`).join(",");
  const sql = `
    SELECT 'schema' AS kind, name AS value FROM sqlite_schema WHERE name IN (${schemaValues})
    UNION ALL SELECT 'column', 'cloud_session.' || name FROM pragma_table_info('cloud_session')
      WHERE name = 'family_id'
    UNION ALL SELECT 'column', 'dashboard_mfa_factor.' || name FROM pragma_table_info('dashboard_mfa_factor')
      WHERE name IN ('pending_expires_at', 'setup_id')
    UNION ALL SELECT 'column', 'dashboard_access_audit.' || name FROM pragma_table_info('dashboard_access_audit')
      WHERE name = 'session_id'
    UNION ALL SELECT 'column', 'dashboard_tenant.' || name FROM pragma_table_info('dashboard_tenant')
      WHERE name IN ('synced_revision', 'sync_lock', 'last_heartbeat_proof_at');
    SELECT 'column' AS kind, 'dashboard_sales_projection_state.' || name AS value FROM pragma_table_info('dashboard_sales_projection_state')
      WHERE name IN ('generation', 'reference_date', 'daily_from');
    SELECT 'column' AS kind, 'dashboard_live_probe.' || name AS value FROM pragma_table_info('dashboard_live_probe')
      WHERE name IN ('business_time_zone','claim_until')
    UNION ALL SELECT 'column', 'backup_upload.' || name FROM pragma_table_info('backup_upload')
      WHERE name IN ('cleanup_requested_at','chunk_tracking_version','reserved_chunk_bytes','extra_reserved_bytes','inflight_writes','completion_claim','completion_claim_until')
    UNION ALL SELECT 'column', 'backup_upload_chunk.' || name FROM pragma_table_info('backup_upload_chunk') WHERE name='claim_until'
    UNION ALL SELECT 'column', 'backup_object_cleanup.' || name FROM pragma_table_info('backup_object_cleanup') WHERE name='retained_bytes'
    UNION ALL SELECT 'column', 'restore_token.' || name FROM pragma_table_info('restore_token') WHERE name IN ('claim_id','claim_limit_at');
  `;
  // D1 permits at most five terms in a compound SELECT. Keep the projection
  // columns in a separate statement and validate every result set.
  const rows = query(environment, databaseName, sql).flatMap((result) => result.results || []);
  const schema = new Set(rows.filter((row) => row.kind === "schema").map((row) => row.value));
  const columns = new Set(rows.filter((row) => row.kind === "column").map((row) => row.value));
  const missing = [
    ...expectedDashboardSchema.filter((name) => !schema.has(name)),
    ...expectedDashboardColumns.filter((name) => !columns.has(name))
  ];
  if (missing.length) throw new Error(`Dashboard D1 结构校验失败。缺少对象：${missing.join(", ")}`);
  console.log("Dashboard D1 结构校验通过。");
}

function applyEarlierMigrations(environment, selectedDatabase, config, pending) {
  const earlier = pending.filter((name) => name < integrityMigrationName);
  if (!earlier.length) return;

  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-d1-migrate-"));
  const migrationRoot = path.join(runtimeRoot, "migrations");
  const configPath = path.join(runtimeRoot, "wrangler.jsonc");
  try {
    fs.mkdirSync(migrationRoot, { recursive: true });
    for (const name of fs.readdirSync(path.join(workerRoot, "migrations"))) {
      if (/^\d{4}_.*\.sql$/i.test(name) && name < integrityMigrationName) {
        fs.copyFileSync(path.join(workerRoot, "migrations", name), path.join(migrationRoot, name));
      }
    }
    fs.writeFileSync(configPath, JSON.stringify({
      name: `business-manager-cloud-${environment}-migration`,
      main: path.join(workerRoot, "src", "index.js").replace(/\\/g, "/"),
      compatibility_date: config.compatibility_date,
      d1_databases: [{
        binding: "DB",
        database_name: selectedDatabase.database_name,
        database_id: selectedDatabase.database_id,
        migrations_dir: migrationRoot.replace(/\\/g, "/")
      }]
    }, null, 2), "utf8");
    console.log(`先应用 0007 之前的迁移：${earlier.join(", ")}`);
    runWrangler([
      "d1", "migrations", "apply", selectedDatabase.database_name,
      "--remote", "--config", configPath
    ], { cwd: runtimeRoot });
  } finally {
    removeMigrationRuntime(runtimeRoot);
  }
}

function markIntegrityMigration(environment, databaseName) {
  const sql = `
    INSERT INTO d1_migrations (name)
    SELECT '${integrityMigrationName}'
    WHERE NOT EXISTS (
      SELECT 1 FROM d1_migrations WHERE name = '${integrityMigrationName}'
    );
  `;
  runWrangler([
    "d1", "execute", ...remoteArgs(environment, databaseName), "--yes", "--command", sql
  ]);
}

function applyRemainingMigrations(environment, databaseName) {
  const pending=listPending(environment,databaseName);
  if(pending.includes(auditMigrationName)) {
    const earlier=pending.filter(name=>name<auditMigrationName);
    if(earlier.length) {
      const runtimeRoot=fs.mkdtempSync(path.join(os.tmpdir(),"business-manager-d1-before-audit-"));
      try {
        const {config,database}=loadEnvironment(environment),migrationRoot=path.join(runtimeRoot,"migrations");
        fs.mkdirSync(migrationRoot);
        for(const name of fs.readdirSync(path.join(workerRoot,"migrations")).filter(name=>/^\d{4}_.*\.sql$/.test(name) && name<auditMigrationName)) {
          fs.copyFileSync(path.join(workerRoot,"migrations",name),path.join(migrationRoot,name));
        }
        const configPath=path.join(runtimeRoot,"wrangler.jsonc");
        fs.writeFileSync(configPath,JSON.stringify({name:`business-manager-${environment}-before-audit`,main:path.join(workerRoot,"src/index.js"),compatibility_date:config.compatibility_date,
          d1_databases:[{binding:"DB",database_name:databaseName,database_id:database.database_id,migrations_dir:migrationRoot}]}));
        runWrangler(["d1","migrations","apply",databaseName,"--remote","--config",configPath],{cwd:runtimeRoot});
      } finally {removeMigrationRuntime(runtimeRoot);}
    }
    applyAuditMigration(environment,databaseName);
    if(!listPending(environment,databaseName).length)return;
  }
  runWrangler([
    "d1", "migrations", "apply", ...remoteArgs(environment, databaseName)
  ]);
}

function run(environment, options = {}) {
  if (!new Set(["staging", "production"]).has(environment)) {
    throw new Error("用法：node scripts/apply-cloud-d1-migrations.js <staging|production> [--confirm-production]");
  }
  if (environment === "production" && !options.confirmProduction) {
    throw new Error("拒绝修改 production：请在完成 staging 验收后显式添加 --confirm-production。");
  }

  const { config, database } = loadEnvironment(environment);
  console.log(`目标环境：${environment}；D1：${database.database_name}。`);
  let pending = listPending(environment, database.database_name);
  if (!pending.includes(integrityMigrationName)) {
    if (pending.length) applyRemainingMigrations(environment, database.database_name);
    else console.log("D1 已无待应用迁移。");
    pending = listPending(environment, database.database_name);
    if (pending.length) throw new Error(`仍有待应用迁移：${pending.join(", ")}`);
    verifyDashboardSchema(environment, database.database_name);
    return;
  }

  applyEarlierMigrations(environment, database, config, pending);
  pending = listPending(environment, database.database_name);
  if (!pending.includes(integrityMigrationName)) {
    throw new Error("0007 在前置迁移后意外不再处于待应用状态，请停止并人工核验 D1。");
  }

  let inventory = readIntegrityInventory(environment, database.database_name);
  const state = classifyIntegrityState(inventory);
  if (state === "partial") {
    throw new Error("检测到 0007 仅部分落库。为避免重复 ALTER/触发器，请停止并使用 D1 Time Travel 或人工核验恢复。");
  }
  if (state === "absent") {
    console.log("通过 D1 文件导入事务应用 0007_backup_integrity.sql。");
    runWrangler([
      "d1", "execute", ...remoteArgs(environment, database.database_name),
      "--yes", "--file", integrityMigrationPath
    ]);
    inventory = readIntegrityInventory(environment, database.database_name);
  } else {
    console.log("0007 结构已完整存在，仅补登记迁移记录。");
  }

  assertCompleteInventory(inventory);
  verifyUsageBackfill(environment, database.database_name);
  markIntegrityMigration(environment, database.database_name);
  applyRemainingMigrations(environment, database.database_name);

  pending = listPending(environment, database.database_name);
  if (pending.length) throw new Error(`迁移结束后仍有待应用项：${pending.join(", ")}`);
  verifyDashboardSchema(environment, database.database_name);
  console.log(`${environment} D1 迁移与完整性校验完成。`);
}

if (require.main === module) {
  try {
    run(process.argv[2], { confirmProduction: process.argv.includes("--confirm-production") });
  } catch (error) {
    console.error(error?.stack || error);
    process.exitCode = 1;
  }
}

module.exports = {
  expectedSchemaObjects,
  expectedColumns,
  expectedDashboardSchema,
  expectedDashboardColumns,
  parsePendingMigrations,
  classifyIntegrityState,
  assertCompleteInventory,
  verifyDashboardSchema,
  classifyAuditMigration,expectedAuditObjects,expectedAuditColumns,auditTriggerDefinitions
};
