const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const backup = require('./business-backup');
const { planMoneyMigration } = require('./money-migration');
const { prepareMoneyV2Schema, completeMoneyV2DerivedMetadata } = require('./money-v2-schema');

// Build a disposable review artifact. This function has no live-database path,
// replacement callback or activation flag. Approval/replacement belongs to the
// maintenance workflow after runtime acceptance, not to format conversion.
async function prepareMoneyCandidate(original, options = {}) {
  if(require('./pricing-upgrade').isPricingUpgradeSource(original)) return require('./pricing-upgrade').preparePricingCandidate(original,options);
  if(original?.kind==='business-backup-file' && original.amountFormatVersion===1) return require('./money-candidate-file').prepareLegacyMoneyCandidateFile(original,options);
  const sourceFingerprint = backup.checksum(original);
  require('./money-migration').verifySource(original);
  const SQL = await require('../../vendor/sqljs/node_modules/sql.js')();
  const rows = (db, sql, params = {}) => {
    const query = db.prepare(sql);
    try { query.bind(params); const result = []; while (query.step()) result.push(query.getAsObject()); return result; }
    finally { query.free(); }
  };
  const sourceSchema = new SQL.Database();
  const tableNames = require('./table-inventory.json');
  try {
    sourceSchema.run(fs.readFileSync(path.join(__dirname, '../../database/schema.sql'), 'utf8'));
    backup.verifySnapshot(sourceSchema, rows, tableNames, original.snapshot);
  } finally {sourceSchema.close();}
  const {sourceDatabaseBytes: suppliedDatabase,sourceDatabaseHash: suppliedHash,migrationTaskId,...migrationOptions}=options;
  const plan = planMoneyMigration(original, migrationOptions);
  const review = { canConvert: plan.canConvert, runtimeActivationReady: false, sourceChecksum: plan.sourceChecksum,
    sourceFingerprint, fingerprint: plan.fingerprint, issues: plan.issues, totals: plan.totals, counts: plan.counts };
  if (!plan.canConvert) return { ...review, state: 'review-required' };
  // The maintenance caller must provide a consistent SQLite backup made while
  // writes are drained. Never open a live database path here (especially WAL).
  // JSON alone omits local authentication state and AUTOINCREMENT high water.
  const physical=suppliedDatabase;
  if(physical!==undefined && (!Buffer.isBuffer(physical) || !physical.length)) throw new Error('原始 SQLite 副本无效。');
  const physicalBytes=physical ? Buffer.from(physical):null;
  const physicalHash=physicalBytes ? crypto.createHash('sha256').update(physicalBytes).digest('hex'):null;
  if(physicalBytes && physicalHash!==suppliedHash) throw new Error('原始 SQLite 副本哈希不一致。');
  // sql.js may reuse its input byte array as writable backing storage.
  const db = physicalBytes ? new SQL.Database(new Uint8Array(physicalBytes)):new SQL.Database();
  const scalar = (db, sql, params, fallback) => Object.values(rows(db, sql, params)[0] || {})[0] ?? fallback;
  const converted = plan.proposedBackup.snapshot;
  const tables = Object.assign({}, ...Object.values(converted.modules).map(module => module.tables));
  let bytes, verifiedSnapshot, migrationTask;
  try {
    if(physicalBytes) {
      if(scalar(db,'PRAGMA quick_check',{},'')!=='ok' || rows(db,'PRAGMA foreign_key_check').length) throw new Error('原始 SQLite 副本完整性检查失败。');
      backup.verifySnapshot(db,rows,tableNames,original.snapshot);
      // Retention must use the same checksummed instant as the source export.
      // An unsigned outer exportedAt must never change which rows are checked.
      const aiAsOf=original.snapshot.aiAsOf;
      if(aiAsOf && (!Number.isFinite(Date.parse(aiAsOf)) || Date.parse(aiAsOf)>Date.now())) throw new Error('AI 快照时间无效。');
      const physicalAi=require('./ai-snapshot').readAiSnapshot(db,rows,aiAsOf);
      const captured=backup.captureSnapshot(db,rows,tableNames,original.snapshot.data,physicalAi).snapshot;
      if(backup.checksum(captured.modules)!==backup.checksum(original.snapshot.modules)
        || backup.checksum(captured.meta)!==backup.checksum(original.snapshot.meta)) throw new Error('原始 SQLite 副本与核对备份不属于同一账本状态。');
      if(backup.checksum(captured.ai)!==backup.checksum(original.snapshot.ai)) throw new Error('原始 SQLite 副本与核对备份的 AI 数据不一致。');
    } else db.run(fs.readFileSync(path.join(__dirname, '../../database/schema.sql'), 'utf8'));
    require('./money-sql').registerMoneySql(db, 'sqljs');
    db.run('BEGIN');
    prepareMoneyV2Schema(db, rows);
    for (const table of converted.migration.derivedTablesToRebuild) tables[table] = [];
    backup.restoreSnapshotTables(db, rows, tables);
    completeMoneyV2DerivedMetadata(db, rows);
    const settings = { ...converted.data.settings, amountFormatVersion: 2 };
    converted.data.settings = settings;
    const candidateGeneration = crypto.randomUUID();
    for (const [key, value] of Object.entries({ ...converted.meta, settings_json: JSON.stringify(settings),
      amount_format_version: '2', relational_schema_version: String(require('../shared/money-contract').MONEY_V2_TARGET.databaseSchemaVersion), ledger_generation: candidateGeneration,
      money_migration_status: 'candidate-review', money_migration_source: plan.sourceChecksum })) {
      db.run('INSERT INTO app_meta(key,value) VALUES($key,$value) ON CONFLICT(key) DO UPDATE SET value=excluded.value', { $key:key, $value:String(value) });
    }
    require('./money-projection').rebuildMoneyProjection(db);
    db.run('INSERT INTO schema_migrations(version) VALUES($version)', { $version: require('../shared/money-contract').MONEY_V2_TARGET.databaseSchemaVersion });
    db.run("INSERT INTO app_state(key,value,updated_at) VALUES('state',$value,$now) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at", { $value:JSON.stringify(converted.data), $now:new Date().toISOString() });
    if (rows(db, 'PRAGMA foreign_key_check').length) throw new Error('候选库存在关联错误，不能交付核对。');
    verifiedSnapshot = backup.captureSnapshot(db, rows, tableNames, converted.data, converted.ai,{aiAsOf:original.snapshot.aiAsOf});
    backup.verifySnapshot(db, rows, tableNames, verifiedSnapshot.snapshot);
    require('./money-format').sealLegacyMoneyReader(db, scalar);
    migrationTask=require('./money-maintenance').installCandidateWriteBarrier(db,rows,{
      taskId:migrationTaskId || crypto.randomUUID(),generation:candidateGeneration,sourceDatabaseHash:physicalHash,
      sourceSnapshotHash:plan.sourceChecksum,sourceRevision:Number(scalar(db,'SELECT revision FROM dashboard_revision WHERE id=1',{},0)),
      confirmationHash:plan.fingerprint
    });
    db.run('COMMIT');
    if (scalar(db, 'PRAGMA quick_check', {}, '') !== 'ok') throw new Error('候选库完整性检查失败。');
    bytes = Buffer.from(db.export());
  } finally { db.close(); }
  if (backup.checksum(original) !== sourceFingerprint) throw new Error('预检不能修改原始备份。');
  const root = options.candidateDirectory ? require('../shared/maintenance-journal').safePath(path.resolve(options.candidateDirectory)) : fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-money-v2-candidate-'));
  if (!fs.statSync(root).isDirectory() || fs.readdirSync(root).length) throw new Error('候选输出目录必须是新的空目录。');
  const candidatePath = path.join(root, 'candidate.sqlite');
  fs.writeFileSync(candidatePath, bytes, { flag:'wx', mode:0o600 });
  if(physicalBytes) fs.writeFileSync(path.join(root,'original.sqlite'),physicalBytes,{flag:'wx',mode:0o600});
  fs.writeFileSync(path.join(root, 'original.json'), JSON.stringify(original), { flag:'wx', mode:0o600 });
  const result = { ...review, state:'candidate-review', candidatePath,
    sourceAmountFormatVersion:1,sourceSchemaVersion:17,targetSchemaVersion:require('../shared/money-contract').MONEY_V2_TARGET.databaseSchemaVersion,
    taskId:migrationTask.taskId,ledgerGeneration:migrationTask.generation,
    sourceDatabaseHash:physicalHash, preservesLocalDatabaseState:Boolean(physicalBytes),
    candidateHash:crypto.createHash('sha256').update(bytes).digest('hex'),
    candidateBackupChecksum:verifiedSnapshot.snapshot.checksum,
    verifiedCounts:Object.fromEntries(Object.values(verifiedSnapshot.snapshot.modules).flatMap(module=>Object.entries(module.counts))) };
  fs.writeFileSync(path.join(root, 'review.json'), JSON.stringify(result,null,2), { flag:'wx', mode:0o600 });
  return result;
}

module.exports = { prepareMoneyCandidate };
