'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { setImmediate: yieldTask } = require('node:timers/promises');
const backup = require('./business-backup'), native = require('./backup-native');
const streaming = require('./backup-stream'), codec = require('./backup-file-crypto');
const files = require('./money-migration-task-files'), { Rows } = require('./backup-validation-store');
const journal = require('../shared/maintenance-journal');
const ARRAY_SOURCES = require('./relational-array-sources');
const AI_LISTS = ['providers','models','routes','conversations','messages','toolExecutions','reminders','documents','generatedFiles','health'];
const TRANSIENT_AI = new Set(['createdAt','updatedAt','healthStatus','latencyMs','lastCheckedAt','lastError']);
const MAX_FRAGMENT_BYTES = 2 * 1024 * 1024, MAX_FRAGMENT_ROWS = 1000;
function fail(message, code='BACKUP_INTEGRITY_INVALID') { throw Object.assign(new Error(message), {code,status:400}); }

function contractFrom(information, options) {
  if (options.allowLegacyFull === true && information.legacy) fail('旧数据 JSON 需要使用有大小限制的兼容导入。', 'BACKUP_LEGACY_JSON_COMPATIBILITY_REQUIRED');
  if (options.allowLegacyFull === true && information.amountFormatVersion === 1
      && [7,8].includes(information.schemaVersion) && information.snapshotVersion === information.schemaVersion - 6) {
    return { amountFormatVersion:1, databaseSchemaVersion:17, backupSchemaVersion:information.schemaVersion, snapshotVersion:information.snapshotVersion };
  }
  if (information.amountFormatVersion !== 2 || ![3,4].includes(information.snapshotVersion) || ![9,10].includes(information.schemaVersion)) {
    fail('旧金额格式备份需要先通过受控金额升级核对。', 'BACKUP_MONEY_REVIEW_REQUIRED');
  }
  return { amountFormatVersion:2, databaseSchemaVersion:information.snapshotVersion >= 4 ? 19 : 18,
    backupSchemaVersion:information.schemaVersion, snapshotVersion:information.snapshotVersion };
}
function tablePointers(index) {
  const result = {};
  for (const module of index.keys('/snapshot/modules')) for (const table of index.keys('/snapshot/modules/'+module+'/tables')) result[table] = '/snapshot/modules/'+module+'/tables/'+table;
  return result;
}
function parentFirst(db, tables) {
  const pending = new Set(tables), ordered = [], parents = new Map();
  for (const table of pending) parents.set(table,native.sqlRows(db,'PRAGMA foreign_key_list('+native.quoted(table)+')').map(row=>row.table));
  while (pending.size) {
    const next = [...pending].filter(table => parents.get(table).every(parent => parent === table || !pending.has(parent)));
    if (!next.length) fail('备份表依赖存在循环，无法在隔离库中恢复。');
    for (const table of next) { ordered.push(table); pending.delete(table); }
  }
  return ordered;
}
async function restoreIsolatedTables(db, index, progress, guard) {
  const pointers = tablePointers(index), tableNames = Object.keys(pointers);
  // Schema-7 backups predate return accounts. Clear the empty schema's account
  // tables as well; their initialization belongs to the reviewed migration.
  if (index.information.snapshotVersion === 1) tableNames.push('customer_return_account_state','customer_return_account');
  const ordered = parentFirst(db,tableNames);
  const validateNumeric = index.information.amountFormatVersion === 1
    ? require('./backup-numeric').validateBackupNumericRow : require('./money-v2-integrity').validateV2NumericRow;
  db.run('PRAGMA defer_foreign_keys=ON');
  // This database was just created in the private preview directory. Defaults
  // must not add seed identities or counters to the source being validated.
  for (const table of [...ordered].reverse()) db.run('DELETE FROM '+native.quoted(table));
  for (const table of ordered) {
    if (!pointers[table]) continue;
    const columns = native.sqlRows(db,'PRAGMA table_info('+native.quoted(table)+')'), allowed = new Set(columns.map(row=>row.name));
    if (!columns.length) fail('隔离来源库缺少关系表：'+table);
    const prepared = new Map(); let count = 0;
    progress({phase:'restoring-backup-table',table,rows:0,totalRows:index.count(pointers[table])});
    for (const row of index.iterateArray(pointers[table])) {
      guard();
      if (!row || Array.isArray(row) || typeof row !== 'object' || !Object.keys(row).length
          || Object.keys(row).some(key=>!allowed.has(key)) || Object.values(row).some(value=>value !== null && !['string','number'].includes(typeof value))) fail('备份关系表字段或类型无效：'+table);
      validateNumeric(table,row,columns);
      const names = columns.filter(column=>Object.hasOwn(row,column.name)).map(column=>column.name), key = JSON.stringify(names);
      let statement = prepared.get(key);
      if (!statement) {
        statement = db.native.prepare('INSERT INTO '+native.quoted(table)+' ('+names.map(native.quoted).join(',')+') VALUES ('+names.map(()=>'?').join(',')+')');
        if (prepared.size >= 32) prepared.delete(prepared.keys().next().value);
        prepared.set(key,statement);
      }
      statement.run(...names.map(name=>row[name]));
      if (++count % 500 === 0) { progress({phase:'restoring-backup-table',table,rows:count,totalRows:index.count(pointers[table])}); await yieldTask(); }
    }
  }
}
function initializeIsolatedRuntime(db) {
  // These are identities of the sealed import source, not imported business
  // settings or the destination ledger. Never copy them from the live ledger.
  for (const [key,value] of Object.entries({ledger_generation:crypto.randomUUID(),mobile_ledger_identity:crypto.randomUUID()})) {
    db.run('INSERT INTO app_meta(key,value) VALUES($key,$value) ON CONFLICT(key) DO UPDATE SET value=excluded.value',{$key:key,$value:value});
  }
  db.run('DELETE FROM dashboard_revision');
  db.run('INSERT INTO dashboard_revision(id,revision) VALUES(1,0)');
}
function aiRows(index, progress, guard) {
  return Object.fromEntries(AI_LISTS.map(key => [key,new Rows(function* () {
    let count = 0;
    for (const row of index.iterateArray('/snapshot/ai/'+key)) {
      guard(); yield row;
      if (++count % 500 === 0) progress({phase:'restoring-backup-ai',collection:key,rows:count});
    }
  },()=>index.count('/snapshot/ai/'+key))]));
}

// The legacy permission fingerprint sorts canonical rows with localeCompare.
// Merge sorted runs in disposable SQLite so even unusually large permission
// scopes keep that exact contract without loading their arrays in main or RAM.
async function orderedJsonSource(scratch, name, iterable, { transform=value=>value, sortKey=json=>json, guard, progress }) {
  const insert = scratch.native.prepare('INSERT INTO preview_sorted_row(list_name,pass,run,position,sort_key,value_json) VALUES(?,?,?,?,?,?)');
  let chunk = [], chunkBytes = 0, runCount = 0, processed = 0;
  const flush = () => {
    chunk.sort((a,b)=>a.key.localeCompare(b.key));
    for (let position=0; position<chunk.length; position++) insert.run(name,0,runCount,position,chunk[position].key,chunk[position].json);
    runCount++; chunk=[]; chunkBytes=0;
  };
  for (const value of iterable) {
    guard(); const mapped = transform(value), json = backup.canonicalJson(mapped), key = sortKey(json,mapped);
    chunk.push({key,json}); chunkBytes += Buffer.byteLength(json)+Buffer.byteLength(key); processed++;
    if (chunk.length >= 1000 || chunkBytes >= 1024*1024) { flush(); progress({phase:'summarizing-backup-permissions',collection:name,rows:processed}); await yieldTask(); }
  }
  if (chunk.length) flush();
  let pass = 0;
  const read = scratch.native.prepare('SELECT sort_key,value_json FROM preview_sorted_row WHERE list_name=? AND pass=? AND run=? AND position=?');
  while (runCount > 1) {
    let nextRun = 0;
    for (let start=0; start<runCount; start+=4) {
      // Indexed point reads release the native statement before writing the
      // next merge pass on this same disposable connection.
      const heads = Array.from({length:Math.min(4,runCount-start)},(_,offset)=>({run:start+offset,position:0,row:read.get(name,pass,start+offset,0)}));
      let position = 0;
      for (;;) {
        let selected = -1;
        for (let item=0; item<heads.length; item++) if (heads[item].row && (selected<0 || heads[item].row.sort_key.localeCompare(heads[selected].row.sort_key)<0)) selected=item;
        if (selected<0) break;
        guard(); const head=heads[selected],row=head.row;
        insert.run(name,pass+1,nextRun,position++,row.sort_key,row.value_json);head.row=read.get(name,pass,head.run,++head.position);
        if (position % 1000 === 0) await yieldTask();
      }
      nextRun++;
    }
    scratch.native.prepare('DELETE FROM preview_sorted_row WHERE list_name=? AND pass=?').run(name,pass);
    pass++; runCount=nextRun;
  }
  const finalPass = pass;
  return streaming.arraySource(function* () {
    const query = scratch.native.prepare('SELECT value_json FROM preview_sorted_row WHERE list_name=? AND pass=? AND run=0 ORDER BY position');
    for (const row of query.iterate(name,finalPass)) { guard(); yield JSON.parse(row.value_json); }
  });
}

async function reportData(index, db, root, progress, guard) {
  const settings = index.read('/snapshot/data/settings');
  const securitySettings = Object.fromEntries(Object.entries(settings || {}).filter(([key])=>/admin|auth|recovery|credential|password/i.test(key)));
  const metadata = streaming.exportMetadata(Object.fromEntries(['app','companyName','companyPhone','companyPhones'].filter(key=>index.has('/'+key)).map(key=>[key,index.read('/'+key)])));
  const modules = Object.fromEntries(index.keys('/snapshot/modules').map(name=>[name,{complete:true,version:1,counts:index.read('/snapshot/modules/'+name+'/counts')}])) ;
  const summary = { metadata, counts:Object.fromEntries(ARRAY_SOURCES.map(([key])=>[key,index.count('/snapshot/data/'+key)])),
    modules, financeRecordCounts:modules.finance.counts, aiCounts:Object.fromEntries(AI_LISTS.map(key=>[key,index.count('/snapshot/ai/'+key)])),
    authStateDigests:{ users: index.checksum('/snapshot/data/users'), roles:index.checksum('/snapshot/data/roles'),
      securitySettings:backup.checksum(securitySettings), systemAdminRoleId:Number(settings?.systemAdminRoleId || 0) } };
  const administratorId = summary.authStateDigests.systemAdminRoleId;
  const protectedRole = administratorId > 0 ? db.native.prepare('SELECT * FROM role WHERE id=?').get(administratorId) : null;
  summary.hasProtectedAdminRole = Boolean(protectedRole); summary.hasEnabledSystemAdmin = false; summary.blockingErrors = [];
  if (!protectedRole) summary.blockingErrors.push('The protected system administrator role is missing.');
  summary.protectedAdminRoleIdentityHash = protectedRole ? backup.checksum({id:administratorId,
    name:String(protectedRole.name || '').trim().toLowerCase(),code:String(protectedRole.code || '').trim().toLowerCase()}) : null;
  let userIndex = 0;
  for (const row of db.iterate('SELECT role_id,status,payload_json FROM app_user ORDER BY id')) {
    guard(); const user = JSON.parse(row.payload_json);
    if (administratorId > 0 && row.role_id === administratorId && !['disabled','inactive','off','0','禁用','停用'].includes(String(row.status || '').trim().toLowerCase())) summary.hasEnabledSystemAdmin = true;
    if (!String(user.password || '').trim() && summary.blockingErrors.length < 198) summary.blockingErrors.push('users['+userIndex+'] is missing a desktop password hash.');
    userIndex++;
  }
  if (!summary.hasEnabledSystemAdmin) summary.blockingErrors.push('At least one enabled user must remain assigned to the protected system administrator role.');
  summary.canCommit = summary.blockingErrors.length === 0;
  const scratchPath = path.join(root,'.preview-permission-'+crypto.randomUUID()+'.sqlite'), scratch = native.openNativeDatabase(scratchPath);
  try {
    scratch.run('PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; CREATE TABLE preview_sorted_row(list_name TEXT,pass INTEGER,run INTEGER,position INTEGER,sort_key TEXT,value_json TEXT,PRIMARY KEY(list_name,pass,run,position)) WITHOUT ROWID; BEGIN');
    const relations = {};
    for (const table of ['role_permission','finance_account_scope']) relations[table] = await orderedJsonSource(scratch,table,db.iterate('SELECT * FROM '+native.quoted(table)),{guard,progress});
    summary.authorizationRelationsHash = (await streaming.hashCanonicalValue(relations)).fileSha256;
    const ai = {};
    for (const key of ['providers','models','routes']) ai[key] = await orderedJsonSource(scratch,'ai-'+key,index.iterateArray('/snapshot/ai/'+key),{
      guard,progress, transform:row=>Object.fromEntries(Object.entries(row).filter(([name])=>!TRANSIENT_AI.has(name))), sortKey:(_json,row)=>backup.checksum(row)
    });
    summary.aiConfigurationHash = (await streaming.hashCanonicalValue(ai)).fileSha256;
  } finally { scratch.close(); if (fs.existsSync(scratchPath)) fs.unlinkSync(scratchPath); }
  let remaining = MAX_FRAGMENT_BYTES;
  const fragment = pointer => {
    const total = index.count(pointer);
    if (total > MAX_FRAGMENT_ROWS) return {rows:[],total,complete:false};
    const rows = []; let bytes = 2;
    for (const row of index.iterateArray(pointer)) {
      bytes += Buffer.byteLength(backup.canonicalJson(row))+1;
      if (bytes > remaining) return {rows:[],total,complete:false};
      rows.push(row);
    }
    remaining -= bytes; return {rows,total,complete:true};
  };
  summary.fragments = Object.fromEntries(['users','roles','configs'].map(key=>[key,fragment('/snapshot/data/'+key)]));
  for (const key of ['providers','models','routes']) summary.fragments['ai'+key[0].toUpperCase()+key.slice(1)] = fragment('/snapshot/ai/'+key);
  const settingsBytes = Buffer.byteLength(backup.canonicalJson(settings));
  summary.fragments.settings = settingsBytes <= remaining ? {value:settings,complete:true} : {value:null,complete:false};
  summary.fragmentsComplete = Object.values(summary.fragments).every(value=>value.complete);
  return summary;
}

/**
 * Preview only. callbacks.createEmptyDatabase(file, contract) must create and
 * close a NEW native database in workDirectory, using schema definitions only.
 * callbacks.replaceAiSnapshotRows(db, rows) receives reusable iterable Rows.
 * allowLegacyFull:true is internal to controlled money migration; raw/data
 * JSON still requires the separate size-limited compatibility importer.
 * Neither callback may read the live ledger or mix current counters/identities
 * into this isolated source. Actual restore and authorization belong to store.
 */
async function prepareBackupFileImport(input, options = {}) {
  const descriptor = typeof input === 'string' ? {path:input} : input;
  if (!descriptor || typeof descriptor.path !== 'string' || typeof input !== 'string' && descriptor.kind !== 'business-backup-file') fail('备份预览需要文件路径或文件备份描述符。');
  const sourcePath = journal.safePath(path.resolve(descriptor.path));
  if (typeof options.workDirectory !== 'string' || !path.isAbsolute(options.workDirectory)) fail('备份预览需要独立的工作目录。');
  const root = journal.safePath(path.resolve(options.workDirectory));
  if (root === path.parse(root).root || fs.existsSync(root) && (!fs.statSync(root).isDirectory() || fs.readdirSync(root).length)) fail('备份预览工作目录必须是新的空目录。');
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  // Claim a caller-supplied empty directory before any asynchronous work. The
  // losing preview must not remove files owned by a concurrent successful run.
  const reservation=fs.openSync(path.join(root,'.preview-owner'),'wx',0o600);fs.closeSync(reservation);
  const guard = () => { options.signal?.throwIfAborted(); options.assertCurrent?.(); };
  const progress = value => { guard(); options.onProgress?.(value); };
  let index, db, completed = false;
  try {
    guard();
    const inspected = codec.inspectBackupFile(sourcePath), sourceStamp = files.fileStamp(sourcePath), expectedFileHash = options.expectedFileHash || descriptor.fileSha256;
    if (expectedFileHash && !files.validHash(expectedFileHash)) fail('备份来源哈希无效。');
    if (options.expectedFileHash && descriptor.fileSha256 && options.expectedFileHash !== descriptor.fileSha256) fail('备份描述符与来源哈希不一致。');
    const plaintextPath = path.join(root,'backup.json');
    let plaintext, sourceFileHash;
    if (inspected.encrypted) {
      const hashed = await files.hashFileChecked(sourcePath,{signal:options.signal,onProgress:progress,phase:'hashing-encrypted-backup'});
      if (expectedFileHash && hashed.fileSha256 !== expectedFileHash) fail('备份来源文件已改变。');
      sourceFileHash=hashed.fileSha256;
      plaintext = await codec.decryptBackupFile(sourcePath,plaintextPath,options.password,{signal:options.signal,assertCurrent:guard,onProgress:progress});
    } else {
      plaintext = await codec.copyBackupFile(sourcePath,plaintextPath,{signal:options.signal,assertCurrent:guard,onProgress:progress,expectedOutputHash:expectedFileHash});
      sourceFileHash=plaintext.fileSha256;
    }
    if (!files.sameStamp(sourceStamp,files.fileStamp(sourcePath))) fail('读取期间备份来源发生变化。');
    index = await backup.openSnapshotFile(plaintextPath,{workDirectory:root,indexPath:path.join(root,'backup.index.sqlite'),expectedHash:plaintext.fileSha256,
      allowLegacy:true,onProgress:progress,signal:options.signal});
    const contract = contractFrom(index.information,options);
    for (const key of ['schemaVersion','snapshotVersion','amountFormatVersion','snapshotChecksum']) if (descriptor[key] !== undefined && descriptor[key] !== index.information[key]) fail('备份描述符与文件内容不一致：'+key);
    const reconstructedSource = !descriptor.sourceDatabasePath;
    let sourceDatabasePath, sourceDatabaseHash;
    if (!reconstructedSource) {
      if (!files.validHash(descriptor.sourceDatabaseHash)) fail('已封存数据库来源缺少有效哈希。');
      sourceDatabasePath = journal.safePath(path.resolve(descriptor.sourceDatabasePath)); files.assertNoJournal(sourceDatabasePath);
      const physical = await files.hashFileChecked(sourceDatabasePath,{signal:options.signal,onProgress:progress,phase:'hashing-backup-database'});
      if (physical.fileSha256 !== descriptor.sourceDatabaseHash) fail('已封存数据库来源已改变。');
      db = require('./money-replacement-validation').openImmutable(sourceDatabasePath);
      if (native.scalar(db,'SELECT MAX(version) FROM schema_migrations') !== contract.databaseSchemaVersion) fail('已封存数据库结构与备份版本不一致。');
    } else {
      if (typeof options.callbacks?.createEmptyDatabase !== 'function' || typeof options.callbacks?.replaceAiSnapshotRows !== 'function') fail('缺少隔离来源库的受信结构和 AI 恢复回调。');
      sourceDatabasePath = path.join(root,'source.sqlite');
      await options.callbacks.createEmptyDatabase(sourceDatabasePath,contract); guard();
      files.assertNoJournal(sourceDatabasePath); db = native.openNativeDatabase(sourceDatabasePath);
      if (require('./money-format').moneyFormatVersion(db,native.scalar) !== contract.amountFormatVersion || native.scalar(db,'SELECT MAX(version) FROM schema_migrations') !== contract.databaseSchemaVersion) fail('隔离来源库的金额或结构版本与备份不一致。');
      db.run('BEGIN IMMEDIATE');
      await restoreIsolatedTables(db,index,progress,guard);
      for (const key of backup.BACKUP_META_KEYS) db.run('DELETE FROM app_meta WHERE key=$key',{$key:key});
      for (const [key,value] of Object.entries(index.read('/snapshot/meta'))) db.run('INSERT INTO app_meta(key,value) VALUES($key,$value)',{$key:key,$value:value});
      initializeIsolatedRuntime(db);
      progress({phase:'restoring-backup-ai',rows:0});
      await options.callbacks.replaceAiSnapshotRows(db,aiRows(index,progress,guard),index.information.aiAsOf); guard();
    }
    let normalized, information;
    try {
      if (contract.amountFormatVersion === 1) normalized = await require('../store').createBackupDataSource({db,
        iterate:(sql,params)=>db.iterate(sql,params),arraySource:streaming.arraySource,workDirectory:root,signal:options.signal,assertCurrent:guard,onProgress:progress});
      information = await backup.verifySnapshotFile(index,db,{workDirectory:root,onProgress:progress,signal:options.signal,normalizedData:normalized?.data});
    } finally { normalized?.close(); }
    if (native.scalar(db,'PRAGMA quick_check',{},'') !== 'ok') fail('隔离来源库完整性检查失败。');
    if (reconstructedSource) db.run('COMMIT');
    const sourceRevision = Number(native.scalar(db,'SELECT revision FROM dashboard_revision WHERE id=1',{},0));
    const ledgerGeneration = native.scalar(db,"SELECT value FROM app_meta WHERE key='ledger_generation'",{},'');
    const report = await reportData(index,db,root,progress,guard); db.close(); db=null;
    files.assertNoJournal(sourceDatabasePath);
    const physical = await files.hashFileChecked(sourceDatabasePath,{signal:options.signal,onProgress:progress,phase:'hashing-backup-database'});
    sourceDatabaseHash=physical.fileSha256;
    if (!reconstructedSource && sourceDatabaseHash !== descriptor.sourceDatabaseHash) fail('验证期间已封存数据库来源发生变化。');
    const verifiedBackup = { ...files.backupInformation({...index.information,metadata:report.metadata}),path:plaintextPath,sourceDatabasePath,sourceDatabaseHash };
    const indexPath = index.indexPath; index.close(); index=null;
    const indexHash = (await files.hashFileChecked(indexPath,{signal:options.signal,onProgress:progress,phase:'hashing-backup-index'})).fileSha256;
    guard();
    const result = {kind:'prepared-business-backup-file',workDirectory:root,indexPath,indexHash,sourceFileHash,encrypted:inspected.encrypted,
      sourceSchemaVersion:contract.databaseSchemaVersion,sourceAmountFormatVersion:contract.amountFormatVersion,sourceRevision,ledgerGeneration,
      sourceDatabasePath,sourceDatabaseHash,candidateDatabasePath:sourceDatabasePath,candidateDatabaseHash:sourceDatabaseHash,
      reconstructedSource,backup:verifiedBackup,information,reportData:report};
    if (Buffer.byteLength(JSON.stringify(result)) > 4*1024*1024) fail('备份预览描述符超过允许大小。');
    completed=true; return result;
  } catch (error) {
    if (db && !db.__readOnly) try { db.run('ROLLBACK'); } catch {}
    throw error;
  } finally {
    db?.close(); index?.close();
    if (!completed) {
      const checked = journal.safePath(root);
      if (checked === root && root !== path.parse(root).root) fs.rmSync(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});
    }
  }
}
module.exports = { prepareBackupFileImport, MAX_FRAGMENT_BYTES, MAX_FRAGMENT_ROWS };
