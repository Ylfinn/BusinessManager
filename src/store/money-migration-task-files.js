'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const native = require('./backup-native');
const backup = require('./business-backup');
const journal = require('../shared/maintenance-journal');
const fail = message => { throw Object.assign(new Error(message), { code:'MONEY_MIGRATION_TASK_INVALID', status:409 }); };
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function fileStamp(file) {
  const stat = fs.statSync(journal.safePath(path.resolve(file)));
  if (!stat.isFile()) fail('迁移文件必须是普通文件。');
  return { size:stat.size, mtimeMs:stat.mtimeMs, ctimeMs:stat.ctimeMs, ino:stat.ino, dev:stat.dev };
}
function sameStamp(a, b) { return a && b && ['size','mtimeMs','ctimeMs','ino','dev'].every(key => a[key] === b[key]); }
function assertStamp(file, expected, message) {
  let actual;
  try { actual = fileStamp(file); } catch { fail(message); }
  if (!sameStamp(actual, expected)) fail(message);
  return actual;
}
function assertNoJournal(file) {
  for (const suffix of ['-wal','-journal']) {
    const log = journal.safePath(path.resolve(file + suffix));
    if (fs.existsSync(log) && fs.statSync(log).size) fail('迁移来源仍含未关闭日志，请重新创建一致副本。');
  }
}

// Copy immutable artifacts, preserving the physical hash used by maintenance.
// Online SQLite backup is used when taking a live copy; re-copying that sealed
// image must retain its exact bytes, including local control and high-water data.
async function copyFileChecked(source, destination, { expectedHash, signal, onProgress, phase='copying-migration-file', maxFileBytes=Infinity } = {}) {
  signal?.throwIfAborted();
  source = journal.safePath(path.resolve(source)); destination = journal.safePath(path.resolve(destination));
  if (!validHash(expectedHash)) fail('迁移文件缺少有效哈希。');
  if (source === destination || fs.existsSync(destination)) fail('迁移副本目标必须是新的独立文件。');
  const before = fileStamp(source);
  if (before.size <= 0 || before.size > maxFileBytes) fail('迁移来源文件为空或超过支持上限。');
  const hash = crypto.createHash('sha256'); let bytes = 0, created = false, lastProgress = 0;
  const output = fs.createWriteStream(destination, { flags:'wx', mode:0o600 });
  output.once('open', () => { created = true; });
  const counter = new Transform({ transform(chunk, _encoding, done) {
    try {
      signal?.throwIfAborted(); bytes += chunk.length;
      if (bytes > maxFileBytes) fail('迁移来源实际字节数超过支持上限。');
      hash.update(chunk);
      const now = Date.now();
      if (now-lastProgress >= 100 || bytes === before.size) { lastProgress = now; onProgress?.({ phase, bytes, totalBytes:before.size }); }
      done(null, chunk);
    } catch (error) { done(error); }
  } });
  try {
    await pipeline(fs.createReadStream(source, { highWaterMark:1024 * 1024 }), counter, output, { signal });
    const actualHash = hash.digest('hex');
    if (actualHash !== expectedHash || bytes !== before.size || !sameStamp(before, fileStamp(source))) fail('迁移来源文件已改变，不能继续。');
    signal?.throwIfAborted();
    const descriptor = fs.openSync(destination, 'r+');
    try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
    return { path:destination, fileBytes:bytes, fileSha256:actualHash, stamp:fileStamp(destination) };
  } catch (error) {
    if (created) { try { fs.unlinkSync(journal.safePath(destination)); } catch {} }
    throw error;
  }
}

async function hashFileChecked(file, { signal, onProgress, phase='hashing-migration-file' } = {}) {
  signal?.throwIfAborted(); file = journal.safePath(path.resolve(file));
  const before = fileStamp(file), hash = crypto.createHash('sha256'); let bytes = 0, lastProgress = 0;
  for await (const chunk of fs.createReadStream(file, { highWaterMark:1024 * 1024 })) {
    signal?.throwIfAborted(); hash.update(chunk); bytes += chunk.length;
    const now = Date.now();
    if (now-lastProgress >= 100 || bytes === before.size) { lastProgress = now; onProgress?.({ phase, bytes, totalBytes:before.size }); }
  }
  signal?.throwIfAborted();
  if (bytes !== before.size || !sameStamp(before, fileStamp(file))) fail('迁移来源文件已改变，不能继续。');
  return { path:file, fileBytes:bytes, fileSha256:hash.digest('hex'), stamp:before };
}

function backupInformation(information) {
  return {
    kind:'business-backup-file', fileBytes:information.fileBytes, fileSha256:information.fileSha256,
    schemaVersion:information.schemaVersion, snapshotVersion:information.snapshotVersion,
    amountFormatVersion:information.amountFormatVersion, snapshotChecksum:information.snapshotChecksum,
    counts:information.counts, aiAsOf:information.aiAsOf,
    ...(information.metadata ? { metadata:information.metadata } : {})
  };
}
function sourceDescriptor(directory, record) {
  return { ...record.sourceBackup, path:path.join(directory, 'source.json'),
    sourceDatabasePath:path.join(directory, 'source.sqlite'), sourceDatabaseHash:record.sourceDatabaseHash };
}
function candidateDescriptor(directory, record) {
  return { ...record.candidateBackup, path:path.join(directory, record.candidateBackupFile),
    sourceDatabasePath:path.join(directory, record.candidateFile), sourceDatabaseHash:record.candidateHash };
}

function postUpgradeRequirementsForDatabase(db) {
  if(require('./money-format').moneyFormatVersion(db,native.scalar)!==1)return [];
  const currency=require('../shared/money').normalizeCurrencyCode(
    native.scalar(db,"SELECT value FROM system_config WHERE code='currency_code' LIMIT 1",{},'')
      ||native.scalar(db,"SELECT value FROM system_config WHERE code='currency_symbol' LIMIT 1",{},'')||'NGN');
  const setup=require('./customer-commission').commissionSetupState(db,currency);
  if(setup.status!=='confirmed')return [];
  const settings=JSON.parse(native.scalar(db,"SELECT value FROM app_meta WHERE key='settings_json'",{},'{}'));
  // Match the V2 helper's exact precedence: a saved currency entry overrides
  // the old global setup, whose version must still belong to this currency.
  const saved=settings.commissionSetupsByCurrency?.[currency],original=settings.commissionSetup;
  const versionId=original?.confirmedVersionId||original?.draftVersionId;
  const originalCurrency=versionId?native.scalar(db,'SELECT currency_code FROM commission_rule_version WHERE id=$id',{$id:versionId},''):'';
  if(saved?saved.status==='confirmed':original?.status==='confirmed'&&originalCurrency===currency)return [];
  return [{code:'COMMISSION_SETUP_CONFIRMATION_REQUIRED',message:'旧账本未保存新版佣金设置确认；启用新版账本后的首次业务前，管理员需确认佣金规则，历史费率与金额保留。'}];
}

async function createFileSource(source, options) {
  const { directory, onProgress, signal } = options;
  const root = journal.safePath(path.resolve(directory));
  const legacy=source.backup?.amountFormatVersion===1;
  if (source.backup?.kind !== 'business-backup-file' || !legacy && !require('./pricing-upgrade').isPricingUpgradeSource(source.backup)
      || legacy && ![7,8].includes(source.backup.schemaVersion)) fail('文件迁移来源版本无效。');
  const physical = journal.safePath(path.resolve(source.sourceDatabasePath || source.backup.sourceDatabasePath));
  assertNoJournal(physical);
  const database = await copyFileChecked(physical, path.join(root,'source.sqlite'), { expectedHash:source.sourceDatabaseHash, onProgress, signal, phase:'copying-migration-database' });
  assertNoJournal(physical);
  const json = await copyFileChecked(source.backup.path, path.join(root,'source.json'), {
    expectedHash:source.backup.fileSha256, onProgress, signal, phase:'copying-migration-backup', maxFileBytes:require('./backup-parser').MAX_FILE_BYTES
  });
  let index, db, result, normalized;
  try {
    index = await backup.openSnapshotFile(json.path, { indexPath:path.join(root,'source.index.sqlite'), workDirectory:root, expectedHash:json.fileSha256, onProgress, signal });
    db = native.openImmutableDatabase(database.path);
    const format = require('./money-format').assertRuntimeMoneyFormat(db, native.scalar);
    const schemaVersion=Number(native.scalar(db,'SELECT MAX(version) FROM schema_migrations',{},0));
    if (format.amountFormatVersion !== (legacy?1:2) || schemaVersion !== (legacy?17:18)) fail('迁移来源金额或结构版本不一致。');
    const revision = Number(native.scalar(db, 'SELECT revision FROM dashboard_revision WHERE id=1', {}, 0));
    const generation = native.scalar(db, "SELECT value FROM app_meta WHERE key='ledger_generation'", {}, '');
    if (source.sourceRevision !== revision || source.ledgerGeneration !== generation || source.sourceSchemaVersion !== undefined && source.sourceSchemaVersion !== (legacy?17:18)) fail('迁移来源版本或账本代次不一致。');
    if (!generation) fail('迁移来源缺少账本代次。');
    if(legacy)normalized=await require('../store').createBackupDataSource({db,iterate:(sql,params)=>db.iterate(sql,params),arraySource:require('./backup-stream').arraySource,workDirectory:root,signal,onProgress});
    await backup.verifySnapshotFile(index, db, { workDirectory:root, onProgress, signal, normalizedData:normalized?.data });
    normalized?.close();normalized=null;
    let review,reviewFields={};
    if(legacy){
      const reviewFile='review-'+crypto.randomUUID()+'.sqlite',planned=await require('./money-migration-file').createMoneyMigrationFilePlan(index,db,{reviewPath:path.join(root,reviewFile),workDirectory:root,migrationOptions:{currencyResolutions:{}},onProgress,signal});
      review=planned.summary;reviewFields={reviewFile,baselineReviewFile:reviewFile,reviewFileHash:planned.reviewHash,baselineReviewFileHash:planned.reviewHash,
        reviewFileStamp:fileStamp(planned.reviewPath),baselineReviewFileStamp:fileStamp(planned.reviewPath),currencyResolutionCount:0};
    }else review=require('./pricing-upgrade').planPricingUpgradeFile(index);
    const metadata = require('./backup-stream').exportMetadata(Object.fromEntries(['app','companyName','companyPhone','companyPhones'].filter(key => index.has('/'+key)).map(key => [key,index.read('/'+key)])));
    result = { sourceBackup:backupInformation({ ...index.information, ...(Object.keys(metadata).length ? { metadata } : {}) }),
      postUpgradeRequirements:postUpgradeRequirementsForDatabase(db),
      sourceFingerprint:index.checksum(''), sourceDatabaseHash:database.fileSha256,
      sourceRevision:revision, sourceGeneration:generation, sourceSchemaVersion:legacy?17:18, review,
      sourceDatabaseStamp:database.stamp, sourceFileStamp:json.stamp,...reviewFields };
  } finally { normalized?.close();db?.close(); index?.close(); }
  signal?.throwIfAborted();
  return { ...result, sourceIndexHash:native.hashFile(path.join(root,'source.index.sqlite')), sourceIndexStamp:fileStamp(path.join(root,'source.index.sqlite')) };
}

async function verifyTaskFiles(task, { onProgress, signal, candidate=true } = {}) {
  const { directory, record } = task;
  signal?.throwIfAborted(); onProgress?.({ phase:'verifying-migration-source' });
  native.assertSealedDatabase(path.join(directory,'source.sqlite'), record.sourceDatabaseHash);
  if (native.hashFile(path.join(directory,'source.json')) !== record.sourceBackup.fileSha256
      || native.hashFile(path.join(directory,'source.index.sqlite')) !== record.sourceIndexHash) fail('迁移来源文件已改变，不能继续。');
  if(record.reviewFile && (native.hashFile(path.join(directory,record.reviewFile))!==record.reviewFileHash
      || native.hashFile(path.join(directory,record.baselineReviewFile))!==record.baselineReviewFileHash))fail('币种核对文件已改变，不能继续。');
  signal?.throwIfAborted();
  if (!candidate) return sourceDescriptor(directory, record);
  onProgress?.({ phase:'verifying-migration-candidate' });
  const result = candidateDescriptor(directory, record);
  native.assertSealedDatabase(result.sourceDatabasePath, record.candidateHash);
  if (native.hashFile(result.path) !== record.candidateBackup.fileSha256) fail('恢复候选的业务证据已改变。');
  const db = native.openImmutableDatabase(result.sourceDatabasePath);
  try {
    const control = require('./money-maintenance').readControl(db, native.sqlRows);
    if (control.stage !== 'candidate-review' || control.task_id !== record.id || control.source_database_hash !== record.sourceDatabaseHash
        || control.source_snapshot_hash !== record.review.sourceChecksum || control.source_revision !== record.sourceRevision
        || control.ledger_generation !== record.targetGeneration || control.confirmation_hash !== record.confirmationHash) fail('候选维护屏障与迁移任务证据不一致。');
    if (native.scalar(db,'PRAGMA quick_check',{},'') !== 'ok') fail('候选库完整性检查失败。');
  } finally { db.close(); }
  signal?.throwIfAborted();
  return result;
}

async function prepareFileCandidate(task, options) {
  const source = await verifyTaskFiles(task, { ...options, candidate:false });
  return require('./money-candidate').prepareMoneyCandidate(source, { ...options,
    sourceDatabasePath:source.sourceDatabasePath, sourceDatabaseHash:task.record.sourceDatabaseHash,
    sourceSnapshotPath:source.path, sourceSnapshotHash:source.fileSha256,
    sourceIndexPath:path.join(task.directory,'source.index.sqlite'), sourceFingerprint:task.record.sourceFingerprint,
    ...(task.record.sourceAmountFormatVersion===1?{previousReviewPath:path.join(task.directory,task.record.reviewFile),previousReviewHash:task.record.reviewFileHash,
      migrationOptions:task.record.review.migrationOptions,confirmationHash:task.record.review.fingerprint}:{}),
    migrationTaskId:task.record.id });
}

async function updateFileReview(task, options) {
  await verifyTaskFiles(task,{...options,candidate:false});
  const index=backup.openSnapshotIndex(path.join(task.directory,'source.index.sqlite'),{expectedHash:task.record.sourceBackup.fileSha256});
  const db=native.openImmutableDatabase(path.join(task.directory,'source.sqlite'));
  try{
    const planner=require('./money-migration-file');let baseline;
    const migrationOptions=options.reviewMigrationOptions || task.record.review.migrationOptions;
    if(options.recheck)baseline=await planner.createMoneyMigrationFilePlan(index,db,{...options,reviewPath:path.join(options.workDirectory,'baseline.sqlite'),
      resolutions:undefined,bulkResolutions:undefined,migrationOptions:{...migrationOptions,currencyResolutions:{}}});
    const result=await planner.createMoneyMigrationFilePlan(index,db,{...options,reviewPath:path.join(options.workDirectory,'review.sqlite'),
      previousReviewPath:path.join(task.directory,task.record.reviewFile),migrationOptions});
    return {...result,postUpgradeRequirements:postUpgradeRequirementsForDatabase(db),...(baseline?{baselineReviewPath:baseline.reviewPath,baselineReviewHash:baseline.reviewHash}:{})};
  }
  finally{db.close();index.close();}
}

function readFileReview(task,page,filter) {
  const result=require('./money-migration-file').readMoneyReviewPage(path.join(task.dir,task.record.reviewFile),path.join(task.dir,task.record.baselineReviewFile),page,filter);
  if(result.fingerprint!==task.record.review.fingerprint || result.sourceChecksum!==task.record.sourceBackup.snapshotChecksum)fail('币种核对元数据与任务不一致。');
  if(!result.issues.length)return result;
  const db=native.openImmutableDatabase(path.join(task.dir,'source.sqlite'));let sourceIndex;
  try{
    const aliases=require('./money-migration').migrationMetadata().collections;
    const allowed=new Set(Object.keys(task.record.sourceBackup.counts));
    const modules=Object.fromEntries(Object.entries(backup.tableGroups([...allowed])).flatMap(([group,tables])=>tables.map(table=>[table,group])));
    result.issues=result.issues.map(issue=>{
      const table=aliases[issue.table] || issue.table;
      if(!allowed.has(table)||issue.id==null)return issue;
      const info=native.sqlRows(db,'PRAGMA table_info('+native.quoted(table)+')');let row;
      if(info.some(column=>column.name==='id'))row=db.native.prepare('SELECT * FROM '+native.quoted(table)+' WHERE id=? LIMIT 1').get(issue.id);
      else if(Number.isSafeInteger(Number(issue.id))&&Number(issue.id)>=0){
        sourceIndex ||= require('./backup-review-index').openLocalBackupReviewIndex(task);
        row=sourceIndex.page('/snapshot/modules/'+modules[table]+'/tables/'+table,{offset:Number(issue.id),limit:1}).rows[0];
      }
      if(!row)return issue;
      const owner=table==='sales_rep_salary_history'?db.native.prepare('SELECT * FROM sales_representative WHERE id=?').get(row.sales_rep_id)
        :table==='goods_price_history'?db.native.prepare('SELECT * FROM goods WHERE id=?').get(row.goods_id):null;
      let recordLabel=String(owner?.name || row.name || issue.id);
      if(table==='goods_price_history'){
        const categories=[],seen=new Set();let categoryId=owner?.category_id;
        while(categoryId&&!seen.has(categoryId)&&categories.length<128){seen.add(categoryId);const category=db.native.prepare('SELECT * FROM goods_category WHERE id=?').get(categoryId);if(!category)break;
          categories.push({...category,name:require('../shared/person-name').replaceLegacyPersonNameInText(category.name)});categoryId=category.parent_id;}
        recordLabel=require('../shared/goods-name').fullGoodsDisplayName({goodsCategories:categories},{...owner,categoryId:owner?.category_id,itemName:row.goods_name,fallback:String(issue.id)});
      }
      return {...issue,recordLabel:recordLabel.slice(0,512),recordDate:String(row.effective_period || row.changed_at || row.created_at || '').slice(0,256),
        originalValues:Object.fromEntries((issue.fields || []).filter(field=>row[field]!=null).map(field=>[field,typeof row[field]==='string'?row[field].slice(0,256):row[field]]))};
    });
    return result;
  }finally{sourceIndex?.close();db.close();}
}

module.exports = { validHash, fileStamp, sameStamp, assertStamp, assertNoJournal, copyFileChecked, hashFileChecked, backupInformation,
  sourceDescriptor, candidateDescriptor, postUpgradeRequirementsForDatabase, createFileSource, verifyTaskFiles, prepareFileCandidate, updateFileReview, readFileReview };
