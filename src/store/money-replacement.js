'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { writeJsonAtomic } = require('../update-compatibility');
const maintenance = require('./money-maintenance');
const machineJournal = require('../shared/maintenance-journal');
const native = require('./backup-native');
const files = require('./money-migration-task-files');
const validation = require('./money-replacement-validation');
function fail(message, code='MONEY_REPLACEMENT_REVIEW_REQUIRED') { throw Object.assign(new Error(message), { code, status:409 }); }
function safePath(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) fail('迁移路径必须由主进程提供绝对路径。');
  return machineJournal.safePath(value);
}
async function fileHash(file, onProgress) {
  return fs.existsSync(safePath(file)) ? (await files.hashFileChecked(file, { onProgress, phase:'hashing-maintenance-database' })).fileSha256 : null;
}
async function durableCopy(file, source, expectedHash, onProgress) {
  safePath(file); safePath(source);
  if (fs.existsSync(file)) {
    if (await fileHash(file,onProgress) !== expectedHash) fail('迁移临时文件已存在且内容不同，已保留原文件。');
    return;
  }
  const temporary = file + `.writing-${crypto.randomUUID()}`;
  try {
    await files.copyFileChecked(source, temporary, { expectedHash, onProgress, phase:'copying-maintenance-database' });
    // The immutable evidence filename appears only after the stream is closed,
    // verified and fsynced. ENOSPC and process death leave no partial evidence.
    if (fs.existsSync(file)) {
      if (await fileHash(file,onProgress) !== expectedHash) fail('迁移文件在写入期间发生变化。');
    } else fs.renameSync(temporary, file);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(safePath(temporary)); }
}
function readFileEvidence(file, onProgress) {
  safePath(file); onProgress?.({ phase:'checking-maintenance-database' });
  return new Promise((resolve,reject) => {
    const worker = new (require('node:worker_threads').Worker)(path.join(__dirname,'money-replacement-worker.js'), { workerData:{ file } });
    let received, failure;
    worker.once('message', value => { received = value; });
    worker.once('error', error => { failure = error; });
    worker.once('exit', code => {
      if (failure) reject(failure);
      else if (!received?.ok) reject(Object.assign(new Error(received?.error?.message || `候选健康检查未完成（${code}）。`), { code:received?.error?.code }));
      else resolve(received.evidence);
    });
  });
}
function healthy(evidence) { return evidence.quickCheck === 'ok' && evidence.foreignKeyViolation === false; }
function verifyCommittedMigrationEvidence(operation, evidence) {
  let ack;
  try { ack = JSON.parse(fs.readFileSync(safePath(path.join(operation.taskDirectory,'launcher-activation.json')),'utf8')); }
  catch { fail('已启用迁移缺少有效启动器确认，已保留当前账本，禁止恢复旧库。'); }
  const control = evidence.control;
  if (control?.stage !== 'active' || control.task_id !== operation.id || control.ledger_generation !== operation.generation
      || control.source_database_hash !== operation.sourceDatabaseHash || control.source_revision !== operation.sourceRevision
      || ack.taskId !== operation.id || ack.generation !== operation.generation || ack.nonce !== control.activation_nonce
      || ack.databaseHash !== operation.candidateHash || ![2,3].includes(ack.protocolVersion)
      || evidence.generation !== operation.generation || evidence.amountFormatVersion !== '2'
      || ![18,19].includes(operation.targetSchemaVersion || 18) || evidence.schemaVersion !== (operation.targetSchemaVersion || 18)
      || !healthy(evidence)) fail('已启用迁移的提交证据不一致，禁止恢复旧库。');
}

// No renderer entry point. The caller must hold the maintenance lease, drain
// writers and close business connections. Every database edit below targets a
// new file; only the established rename boundaries can replace the installed DB.
function createMoneyReplacement({ databasePath, taskDirectory, taskId, assertQuiescent, captureCurrent, maxSchemaVersion=18, fault=() => {}, onProgress }) {
  databasePath = safePath(databasePath); taskDirectory = safePath(taskDirectory);
  if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(taskId || '')) fail('迁移任务编号无效。');
  if (typeof assertQuiescent !== 'function' || typeof captureCurrent !== 'function') fail('迁移缺少受信维护协调器。');
  const journalPath = path.join(taskDirectory,'replacement.json');
  const backupPath = path.join(taskDirectory,'rollback-original.sqlite');
  const sealedPath = path.join(taskDirectory,'prepared-candidate.sqlite');
  const previousPath = databasePath + `.migration-${taskId}.previous`;
  const nextPath = databasePath + `.migration-${taskId}.next`;
  const restorePath = databasePath + `.migration-${taskId}.restore`;
  const hash = file => fileHash(file,onProgress);
  const copy = (destination, source, expected) => durableCopy(destination,source,expected,onProgress);
  function guard({ allowReadLogs=false }={}) {
    if (assertQuiescent() !== true) fail('尚未取得排他维护权限或业务连接未关闭。');
    [databasePath,taskDirectory,journalPath,backupPath,sealedPath,previousPath,nextPath,restorePath].forEach(safePath);
    for (const suffix of ['-wal','-shm','-journal']) {
      const file = safePath(databasePath + suffix);
      if (!allowReadLogs && fs.existsSync(file) && fs.statSync(file).size > 0) fail('数据库仍有日志或连接状态，不能判断安全回滚。');
    }
  }
  function machineRecord() { return machineJournal.readOperations(databasePath).find(row => row.id === taskId); }
  function readJournal() {
    let record;
    if (fs.existsSync(journalPath)) record = JSON.parse(fs.readFileSync(safePath(journalPath),'utf8'));
    else {
      const operation = machineRecord();
      if (!operation || operation.kind !== 'migration') fail('迁移协调证据缺失。');
      record = { version:1, taskId, databasePath, originalHash:operation.sourceHash, installedHash:operation.candidateHash,
        sourceSchemaVersion:operation.sourceSchemaVersion, sourceAmountFormatVersion:operation.sourceAmountFormatVersion || 1, targetSchemaVersion:operation.targetSchemaVersion || 18,
        candidateHash:operation.sourceCandidateHash, sourceDatabaseHash:operation.sourceDatabaseHash, generation:operation.generation,
        sourceRevision:operation.sourceRevision, stage:({ prepared:'prepared', replacing:'original-moved', 'health-pending':'health-pending', committed:'active', restored:'rolled-back' })[operation.stage] || 'health-pending' };
    }
    if (record.version !== 1 || record.taskId !== taskId || path.resolve(record.databasePath || '') !== databasePath
        || !['prepared','original-moved','health-pending','active','rolled-back'].includes(record.stage)
        || ![record.originalHash,record.installedHash,record.candidateHash,record.sourceDatabaseHash].every(files.validHash)) fail('迁移替换记录无效。');
    return record;
  }
  async function verifyOriginal(record) { if (await hash(backupPath) !== record.originalHash) fail('升级前原库备份缺失或校验失败，禁止覆盖当前库。'); }
  async function ensureMachineRecord(record) {
    const existing = machineRecord();
    if (existing) {
      if (existing.kind !== 'migration' || existing.sourceHash !== record.originalHash || existing.candidateHash !== record.installedHash
          || (existing.targetSchemaVersion || 18) !== (record.targetSchemaVersion || 18) || existing.generation !== record.generation
          || machineJournal.databaseKey(existing.backupPath) !== machineJournal.databaseKey(backupPath)) fail('迁移协调日志与候选证据冲突。');
      return existing;
    }
    await verifyOriginal(record);
    const current = await hash(databasePath);
    if (current !== record.originalHash && current !== record.installedHash) fail('缺少可核验的迁移协调记录，请保留当前账本进入维护恢复。');
    guard();
    return machineJournal.prepareOperation(databasePath, { id:taskId, kind:'migration', sourceHash:record.originalHash, candidateHash:record.installedHash,
      backupPath, candidatePath:sealedPath, previousPath, taskDirectory, generation:record.generation, sourceRevision:record.sourceRevision,
      sourceDatabaseHash:record.sourceDatabaseHash, sourceCandidateHash:record.candidateHash,
      sourceSchemaVersion:record.sourceSchemaVersion, sourceAmountFormatVersion:record.sourceAmountFormatVersion || 1, targetSchemaVersion:record.targetSchemaVersion || 18, targetAmountFormatVersion:2 });
  }
  async function save(record, stage) {
    const next = { ...record, stage, updatedAt:new Date().toISOString() };
    const operation = await ensureMachineRecord(record), mapped = { prepared:'prepared', 'original-moved':'replacing', 'health-pending':'health-pending', active:'committed', 'rolled-back':'restored' }[stage];
    if (operation.stage !== mapped) machineJournal.transition(databasePath,taskId,mapped);
    writeJsonAtomic(safePath(journalPath),next); return next;
  }
  async function prepare(candidate) {
    guard();
    if ((candidate.targetSchemaVersion || 18) > maxSchemaVersion) fail('候选结构超出当前程序读取能力，请先安装目标版本再启用迁移。','MONEY_TARGET_PROGRAM_REQUIRED');
    if (fs.existsSync(journalPath)) return inspect();
    if (candidate.taskId !== taskId || candidate.runtimeActivationReady !== false) fail('候选任务不一致。');
    const candidatePath = safePath(candidate.candidatePath);
    files.assertNoJournal(candidatePath);
    if (await hash(candidatePath) !== candidate.candidateHash) fail('候选数据库校验失败。');
    const fresh = await captureCurrent(); guard();
    if (fresh.sourceDatabaseHash !== candidate.sourceDatabaseHash) fail('原账本已改变，请重新核对。','MONEY_MIGRATION_SOURCE_CHANGED');
    const free = fs.statfsSync(path.dirname(databasePath));
    if (BigInt(free.bavail) * BigInt(free.bsize) < (BigInt(fs.statSync(databasePath).size) + BigInt(fs.statSync(candidatePath).size)) * 3n) fail('迁移预留磁盘空间不足。','MONEY_MIGRATION_DISK_SPACE');
    const working = safePath(path.join(taskDirectory,`candidate-health-${crypto.randomUUID()}.sqlite`));
    try {
      await files.copyFileChecked(candidatePath,working,{ expectedHash:candidate.candidateHash, onProgress, phase:'preparing-maintenance-candidate' });
      const db = native.openNativeDatabase(working);
      try {
        db.run('BEGIN IMMEDIATE');
        if (![18,19].includes(candidate.targetSchemaVersion || 18)
            || native.scalar(db,'SELECT MAX(version) FROM schema_migrations') !== (candidate.targetSchemaVersion || 18)) fail('候选数据库目标结构与任务不一致。');
        const control = maintenance.readControl(db,native.sqlRows);
        if (control.task_id !== taskId || control.ledger_generation !== candidate.ledgerGeneration || control.source_database_hash !== fresh.sourceDatabaseHash
            || control.source_revision !== fresh.sourceRevision || control.confirmation_hash !== candidate.fingerprint) fail('候选库与来源证据不一致。');
        maintenance.markHealthPending(db,native.sqlRows,{ taskId, generation:candidate.ledgerGeneration });
        db.run('COMMIT');
      } catch (error) { try { db.run('ROLLBACK'); } catch {} throw error; }
      finally { db.close(); }
      const evidence = await readFileEvidence(working,onProgress);
      if (!healthy(evidence)) fail('候选数据库健康检查失败。');
      const installedHash = await hash(working); guard();
      const originalHash = await hash(databasePath);
      if (fs.existsSync(previousPath)) fail('已存在原库保留文件，必须先恢复原迁移任务。');
      await copy(backupPath,databasePath,originalHash);
      await copy(sealedPath,working,installedHash); await copy(nextPath,working,installedHash);
      guard(); if (await hash(databasePath) !== originalHash) fail('准备期间原数据库发生变化。','MONEY_MIGRATION_SOURCE_CHANGED');
      await save({ version:1, taskId, databasePath, originalHash, installedHash, candidateHash:candidate.candidateHash,
        sourceSchemaVersion:candidate.sourceSchemaVersion, sourceAmountFormatVersion:candidate.sourceAmountFormatVersion || 1, targetSchemaVersion:candidate.targetSchemaVersion || 18,
        sourceDatabaseHash:fresh.sourceDatabaseHash, generation:candidate.ledgerGeneration, sourceRevision:fresh.sourceRevision },'prepared');
      fault('after-prepared'); return inspect();
    } finally { if (fs.existsSync(working)) fs.unlinkSync(safePath(working)); }
  }
  async function inspect() {
    guard(); const record = readJournal(), currentHash = await hash(databasePath);
    const originalVerified = await hash(backupPath) === record.originalHash;
    const operation = machineRecord();
    if (operation && (operation.kind !== 'migration' || operation.sourceHash !== record.originalHash || operation.candidateHash !== record.installedHash)) fail('本机迁移记录与替换证据不一致。');
    if (record.stage === 'rolled-back') return { taskId, stage:currentHash === record.originalHash ? 'rolled-back' : 'recovery-required', canRestore:currentHash === record.originalHash && originalVerified };
    if (record.stage !== 'active' && operation?.stage !== 'committed') {
      if (currentHash === record.originalHash) return { taskId, stage:'prepared', canRestore:originalVerified };
      if (currentHash === null && await hash(previousPath) === record.originalHash) return { taskId, stage:'original-moved', canRestore:originalVerified };
      if (currentHash === record.installedHash) return { taskId, stage:'health-pending', generation:record.generation, canRestore:originalVerified };
    }
    if (currentHash !== null) {
      let active = false;
      try {
        const evidence = await readFileEvidence(databasePath,onProgress);
        verifyCommittedMigrationEvidence(operation || { id:taskId, taskDirectory, generation:record.generation, sourceDatabaseHash:record.sourceDatabaseHash,
          sourceRevision:record.sourceRevision, candidateHash:record.installedHash, targetSchemaVersion:record.targetSchemaVersion || 18 }, evidence);
        active = true;
      } catch {}
      guard();
      if (active) {
        if (operation && operation.stage !== 'committed') machineJournal.transition(databasePath,taskId,'committed');
        return { taskId, stage:'active', generation:record.generation, canRestore:false };
      }
    }
    return { taskId, stage:'recovery-required', canRestore:false };
  }
  async function replace() {
    guard(); let record = readJournal(); await verifyOriginal(record);
    if ((record.targetSchemaVersion || 18) > maxSchemaVersion) fail('当前程序不能提交此候选结构，请使用对应目标版本。','MONEY_TARGET_PROGRAM_REQUIRED');
    const state = await inspect(); guard();
    if (['active','rolled-back','recovery-required'].includes(state.stage)) fail('当前状态禁止再次替换账本。');
    if (state.stage === 'health-pending') return state;
    if (await hash(nextPath) !== record.installedHash) fail('待安装的候选文件缺失或已改变。');
    if (state.stage === 'prepared') {
      if (fs.existsSync(previousPath)) fail('原库保留路径已被占用。');
      if (await hash(databasePath) !== record.originalHash) fail('替换前原数据库发生变化。','MONEY_MIGRATION_SOURCE_CHANGED');
      guard(); fs.renameSync(databasePath,previousPath); fault('after-original-move'); record = await save(record,'original-moved');
    }
    guard(); fs.renameSync(nextPath,databasePath); fault('after-candidate-install'); await save(record,'health-pending');
    return inspect();
  }
  async function restore() {
    guard(); const record = readJournal(); await verifyOriginal(record);
    const state = await inspect(); guard();
    if (!state.canRestore || record.stage === 'active') fail('无法证明当前账本没有新业务，禁止恢复旧备份。','MONEY_ROLLBACK_NEW_WRITES');
    const current = await hash(databasePath);
    if (current !== record.originalHash) {
      if (current === record.installedHash) await copy(path.join(taskDirectory,'failed-candidate.sqlite'),databasePath,record.installedHash);
      await copy(restorePath,backupPath,record.originalHash); guard();
      if (await hash(databasePath) !== current) fail('恢复前当前数据库发生变化，禁止覆盖。','MONEY_ROLLBACK_NEW_WRITES');
      guard(); fs.renameSync(restorePath,databasePath); fault('after-original-restore');
    }
    await save(record,'rolled-back'); return inspect();
  }
  async function activate(acknowledgement, writeAudit) {
    guard(); const record = readJournal(), state = await inspect(); guard();
    if ((record.targetSchemaVersion || 18) > maxSchemaVersion) fail('当前程序不能启用此结构，请使用对应目标版本继续维护。','MONEY_TARGET_PROGRAM_REQUIRED');
    if (state.stage === 'active') {
      const db = validation.openImmutable(databasePath);
      try {
        const control = maintenance.readControl(db,native.sqlRows);
        if (control.stage !== 'active' || control.task_id !== acknowledgement.taskId || control.ledger_generation !== acknowledgement.generation || control.activation_nonce !== acknowledgement.nonce) fail('启用确认与现有账本不一致。');
      } finally { db.close(); }
      await save(record,'active'); return { taskId, stage:'active', alreadyActive:true };
    }
    if (state.stage !== 'health-pending') fail('账本尚未完成替换，不能启用。');
    const activePath = safePath(databasePath + `.migration-${taskId}.active-${crypto.randomUUID()}`);
    let preserveImage = false;
    try {
      await files.copyFileChecked(databasePath,activePath,{ expectedHash:record.installedHash, onProgress, phase:'preparing-maintenance-activation' });
      const db = native.openNativeDatabase(activePath);
      try {
        db.run('BEGIN IMMEDIATE');
        maintenance.activateAfterAcknowledgement(db,native.sqlRows,acknowledgement,evidence => writeAudit(db,native.sqlRows,evidence));
        db.run('COMMIT');
      } catch (error) { try { db.run('ROLLBACK'); } catch {} throw error; }
      finally { db.close(); }
      guard(); if (await hash(databasePath) !== record.installedHash) fail('启用前数据库发生变化。');
      // Retain a completed uncommitted image after interruption. Retry starts a
      // new image so activatedAt and audit are committed exactly once by rename.
      guard(); preserveImage = true; fault('after-activation-image');
      guard(); fs.renameSync(activePath,databasePath); fault('after-activation-commit'); await save(record,'active');
      return { taskId, stage:'active', alreadyActive:false };
    } finally { if (!preserveImage && fs.existsSync(activePath)) fs.unlinkSync(safePath(activePath)); }
  }
  function authenticationDatabasePath() {
    guard({ allowReadLogs:true }); if (fs.existsSync(databasePath)) return databasePath;
    const record = readJournal();
    // This synchronous fallback is used only to locate authentication while the
    // primary file is absent. Its fixed-size hash buffer never loads the image.
    if (!fs.existsSync(backupPath) || machineJournal.hashFile(backupPath) !== record.originalHash) fail('升级前原库备份缺失或校验失败，禁止覆盖当前库。');
    return backupPath;
  }
  function hasEvidence() { return fs.existsSync(journalPath) || Boolean(machineRecord()); }
  function persistRecoveryRecord() { guard(); const record = readJournal(); writeJsonAtomic(safePath(journalPath),record); return record; }
  return { prepare, replace, inspect, restore, activate, authenticationDatabasePath, hasEvidence, persistRecoveryRecord };
}
function recoverCommittedMoneyMigration(databasePath) {
  const operation = machineJournal.readOperations(databasePath).find(row => row.kind === 'migration' && !['committed','restored'].includes(row.stage));
  if (!operation || !fs.existsSync(databasePath)) return null;
  const lease = require('./database-maintenance-lease').acquireDatabaseLease(databasePath,{ exclusive:true });
  let db;
  try {
    const hasLogs = ['-wal','-journal'].some(suffix => fs.existsSync(databasePath + suffix) && fs.statSync(databasePath + suffix).size > 0);
    db = new (require('node:sqlite').DatabaseSync)(hasLogs ? databasePath : require('node:url').pathToFileURL(databasePath).href + '?immutable=1', { readOnly:true });
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='money_migration_control'").get()) return null;
    if (db.prepare('SELECT * FROM money_migration_control WHERE singleton=1').get()?.stage !== 'active') return null;
    verifyCommittedMigrationEvidence(operation,validation.evidenceFromQuery(sql => db.prepare(sql).get()));
    return machineJournal.transition(databasePath,operation.id,'committed');
  } finally { db?.close(); lease.close(); }
}
module.exports = { createMoneyReplacement, recoverCommittedMoneyMigration };
