'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { checksum } = require('./business-backup');
const fileTasks = require('./money-migration-task-files');
const planMoneyMigration = (source, options) => require('./pricing-upgrade').isPricingUpgradeSource(source)
  ? require('./pricing-upgrade').planPricingUpgrade(source) : require('./money-migration').planMoneyMigration(source, options);
const { moneyContext } = require('../shared/money');
const { writeJsonAtomic } = require('../update-compatibility');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const COMPATIBILITY_PREPARATION_POLICY = 1;
function fail(message, code='MONEY_MIGRATION_TASK_INVALID') { throw Object.assign(new Error(message), { code, status:409 }); }
function abortError(reason) { return reason instanceof Error ? reason : Object.assign(new Error('迁移任务已取消。'), { code:'ABORT_ERR', name:'AbortError' }); }

function inWorker(operation, source, options={}) {
  const { onProgress, signal, ...workerOptions } = options;
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancellation = new SharedArrayBuffer(4), flag = new Int32Array(cancellation);
    const runtime=require('./runtime-environment'),inherited=runtime.getStoreEnvironment();let application;
    if(!inherited)try{application=runtime.storeApplication();}catch(error){if(process.versions.electron)throw error;}
    const dataRoot=workerOptions.candidateDirectory||workerOptions.workDirectory||workerOptions.directory||source?.directory;
    if(typeof dataRoot!=='string'||!path.isAbsolute(dataRoot))throw new Error('迁移工作线程缺少独立工作目录。');
    const environment={role:'reader',dataRoot:path.resolve(dataRoot),appDataRoot:path.resolve(dataRoot),appPath:inherited?.appPath||path.resolve(__dirname,'../..'),
      resourcesPath:inherited?.resourcesPath||process.resourcesPath||'',isPackaged:inherited?.isPackaged||application?.isPackaged===true,
      dataContract:inherited?.dataContract||require('../release-config').loadReleaseConfig(application).dataContract,persistentConnections:false};
    const worker = new (require('node:worker_threads').Worker)(path.join(__dirname,'money-candidate-worker.js'), {
      workerData:{ operation, source, options:workerOptions, cancellation, environment }
    });
    let settled = false, failure = null, received = null, timer;
    const finish = (error, result) => {
      if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
      error ? reject(error) : resolve(result);
    };
    const cancel = reason => {
      if (failure || settled) return;
      failure = abortError(reason); Atomics.store(flag, 0, 1);
      try { worker.postMessage({ type:'cancel' }); } catch {}
      // A synchronous legacy stage may not yield. It only writes disposable
      // candidates; terminate it before the caller cleans its private directory.
      timer = setTimeout(() => { worker.terminate().catch(error => finish(error)); }, 2000); timer.unref();
    };
    const onAbort = () => cancel(signal.reason);
    signal?.addEventListener('abort', onAbort, { once:true });
    if (signal?.aborted) onAbort();
    worker.on('message', message => {
      if (message?.type === 'progress') {
        if (!failure) try { onProgress?.(message.progress); } catch (error) { cancel(error); }
        return;
      }
      if (!message || message.type !== 'result') return;
      received = message;
    });
    worker.once('error', error => { failure ||= error; });
    worker.once('exit', code => {
      const error = failure || (!received ? new Error(`候选生成进程未完成（${code}）。`) : received.ok ? null
        : Object.assign(new Error(received.error?.message || '候选生成失败。'), { code:received.error?.code, name:received.error?.name || 'Error' }));
      if (error && !failure && typeof received?.error?.stack === 'string') error.stack += '\nWorker cause:\n' + received.error.stack;
      finish(error, received?.result);
    });
  });
}

function checkedDirectory(directory) {
  const absolute = path.resolve(directory); let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) fail('迁移目录不能经过符号链接或目录联接。');
  }
  return absolute;
}
function createMoneyMigrationTasks(root) {
  root = checkedDirectory(root); fs.mkdirSync(root, { recursive:true });
  const inFlight = new Set();
  function directory(id) {
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(id)) fail('迁移任务编号无效。');
    return checkedDirectory(path.join(root, id));
  }
  function file(dir, name) {
    if (typeof name !== 'string' || !name || path.basename(name) !== name || name === '.' || name === '..') fail('迁移文件名无效。');
    const value = path.join(dir, name);
    if (fs.existsSync(value) && fs.lstatSync(value).isSymbolicLink()) fail('迁移文件不能是链接。');
    return value;
  }
  function removePrivateDirectory(target, parent, prefix) {
    const resolved = checkedDirectory(target), expected = checkedDirectory(parent);
    if (path.dirname(resolved) !== expected || !path.basename(resolved).startsWith(prefix)) fail('不能清理迁移工作目录以外的文件。');
    fs.rmSync(resolved, { recursive:true, force:true, maxRetries:3, retryDelay:100 });
  }
  function assertFileRecord(record) {
    const legacy=record.sourceAmountFormatVersion===1;
    if (record.storageMode !== 'files' || record.sourceSchemaVersion !== (legacy?17:18) || ![1,2].includes(record.sourceAmountFormatVersion)
        || record.targetSchemaVersion !== 19 || !fileTasks.validHash(record.sourceDatabaseHash) || !fileTasks.validHash(record.sourceFingerprint)
        || !fileTasks.validHash(record.sourceIndexHash) || (legacy ? ![7,8].includes(record.sourceBackup?.schemaVersion) || record.sourceBackup?.snapshotVersion!==record.sourceBackup.schemaVersion-6 || record.sourceBackup.amountFormatVersion!==1 : !require('./pricing-upgrade').isPricingUpgradeSource(record.sourceBackup))
        || !fileTasks.validHash(record.sourceBackup?.fileSha256) || !fileTasks.validHash(record.sourceBackup?.snapshotChecksum)
        || !Number.isSafeInteger(record.sourceRevision) || record.sourceRevision < 0 || typeof record.sourceGeneration !== 'string' || !record.sourceGeneration
        || typeof record.review?.canConvert !== 'boolean' || record.review.sourceChecksum !== record.sourceBackup.snapshotChecksum
        || (legacy ? !fileTasks.validHash(record.review.fingerprint) || !Number.isSafeInteger(record.review.issueCount)
          : !record.review.canConvert || record.review.fingerprint !== checksum({ source:record.sourceBackup.snapshotChecksum, target:require('../shared/money-contract').MONEY_V2_TARGET, kind:'order-pricing-structure' }) || !Array.isArray(record.review.issues) || record.review.issues.length)
        || checksum(record.review.counts) !== checksum(record.sourceBackup.counts)) fail('文件迁移任务记录无效。');
    if(legacy)for(const [name,hash]of [[record.reviewFile,record.reviewFileHash],[record.baselineReviewFile,record.baselineReviewFileHash]])if(!/^review-[0-9a-f-]{36}\.sqlite$/i.test(name||'')||!fileTasks.validHash(hash))fail('币种核对文件记录无效。');
  }
  function preparationOptions(task) {
    return task.fileMode ? task.record.review?.migrationOptions : task.record.migrationOptions;
  }
  function assertCompatibilityPreparation(task) {
    const evidence = task.record.compatibilityPreparation;
    const options = preparationOptions(task);
    if (!evidence) {
      if (options?.automaticCompatibilityPolicyVersion !== undefined) fail('自动兼容准备缺少可信证据，请重新检查升级任务。');
      return;
    }
    const { summaryHash, ...content } = evidence;
    const current = task.fileMode ? task.record.review : planMoneyMigration(task.source, { ...options, currencyResolutions:canonicalChoices(task) });
    const reconciliation = current.reconciliation || { changeCount:0, blockedCount:0, fingerprint:checksum({changeCount:0,blockedCount:0}) };
    if (evidence.policyVersion !== COMPATIBILITY_PREPARATION_POLICY || !fileTasks.validHash(summaryHash) || checksum(content) !== summaryHash
        || evidence.sourceChecksum !== current.sourceChecksum || evidence.sourceDatabaseHash !== task.record.sourceDatabaseHash
        || evidence.sourceFingerprint !== task.record.sourceFingerprint || evidence.reviewFingerprint !== current.fingerprint
        || evidence.evidenceFingerprint !== reconciliation.fingerprint || evidence.changeCount !== reconciliation.changeCount
        || evidence.blockedCount !== reconciliation.blockedCount || !Number.isSafeInteger(evidence.changeCount) || evidence.changeCount < 0
        || !Number.isSafeInteger(evidence.blockedCount) || evidence.blockedCount < 0 || !Number.isSafeInteger(evidence.triggeredByActorId) || evidence.triggeredByActorId <= 0
        || !Number.isFinite(Date.parse(evidence.preparedAt)) || task.record.purpose === 'backup-restore'
        || task.record.sourceAmountFormatVersion === 1 && options?.automaticCompatibilityPolicyVersion !== COMPATIBILITY_PREPARATION_POLICY) {
      fail('自动兼容准备证据与当前来源或核对结果不一致，请重新检查升级任务。');
    }
  }
  function load(id) {
    const dir = directory(id), manifest = file(dir,'manifest.json');
    if (fs.statSync(manifest).size > 1024 * 1024) fail('迁移任务记录过大。');
    const record = JSON.parse(fs.readFileSync(manifest,'utf8'));
    if (record.id !== id || ![1,2].includes(record.version) || !Number.isSafeInteger(record.revision) || record.revision < 1
        || typeof record.createdAt !== 'string' || !record.currencyResolutions || Array.isArray(record.currencyResolutions) || typeof record.currencyResolutions !== 'object') fail('迁移任务记录无效。');
    if (record.purpose && record.purpose !== 'backup-restore') fail('迁移任务用途无效。');
    if (record.purpose === 'backup-restore' && (!Number.isSafeInteger(record.destinationRevision) || record.destinationRevision < 0 || !record.destinationGeneration)) fail('备份恢复目标账本证据不完整。');
    if (!['review','candidate-ready'].includes(record.stage)) fail('迁移任务阶段无效。');
    let source, sourceBytes;
    const fileMode = record.version === 2;
    if (fileMode) {
      assertFileRecord(record);
      fileTasks.assertStamp(file(dir,'source.sqlite'), record.sourceDatabaseStamp, '迁移来源文件已改变，不能继续。');
      fileTasks.assertStamp(file(dir,'source.json'), record.sourceFileStamp, '迁移来源文件已改变，不能继续。');
      fileTasks.assertStamp(file(dir,'source.index.sqlite'), record.sourceIndexStamp, '迁移来源索引已改变，不能继续。');
      if(record.sourceAmountFormatVersion===1){
        fileTasks.assertStamp(file(dir,record.reviewFile),record.reviewFileStamp,'币种核对文件已改变，不能继续。');
        fileTasks.assertStamp(file(dir,record.baselineReviewFile),record.baselineReviewFileStamp,'原币种核对文件已改变，不能继续。');
      }
      source = fileTasks.sourceDescriptor(dir, record);
    } else {
      // Compatibility for already persisted small object-mode task records.
      // New file captures use the native V1 or V2 path above.
      sourceBytes = fs.readFileSync(file(dir,'source.sqlite'));
      source = JSON.parse(fs.readFileSync(file(dir,'source.json'),'utf8'));
      if (hash(sourceBytes) !== record.sourceDatabaseHash || checksum(source) !== record.sourceFingerprint) fail('迁移来源文件已改变，不能继续。');
    }
    if (record.stage === 'candidate-ready') {
      if (!/^candidate-[0-9a-f-]{36}\.sqlite$/i.test(record.candidateFile || '')) fail('候选库文件记录无效。');
      const candidate = file(dir,record.candidateFile);
      if (!fs.existsSync(candidate)) fail('候选库缺失或无法读取，请重新核对迁移任务。');
      if (fileMode) {
        if (!fileTasks.validHash(record.candidateHash) || !/^candidate-[0-9a-f-]{36}\.json$/i.test(record.candidateBackupFile || '')
            || !fileTasks.validHash(record.candidateBackup?.fileSha256) || record.candidateBackup?.schemaVersion !== 10
            || record.candidateBackup?.snapshotVersion !== 4 || record.candidateBackup?.amountFormatVersion !== 2
            || record.candidateBackup?.snapshotChecksum !== record.candidateBackupChecksum) fail('候选业务备份记录无效。');
        fileTasks.assertStamp(candidate, record.candidateStamp, '候选库已损坏或改变，请重新核对迁移任务。');
        fileTasks.assertStamp(file(dir,record.candidateBackupFile), record.candidateBackupStamp, '候选业务备份已损坏或改变。');
      } else if (hash(fs.readFileSync(candidate)) !== record.candidateHash) fail('候选库已损坏或改变，请重新核对迁移任务。');
    }
    const task = { dir, record, source, sourceBytes, fileMode };
    assertCompatibilityPreparation(task);
    return task;
  }
  const canonicalChoices=task=>require('./money-migration-file').normalizedResolutions(task.record.currencyResolutions);
  function plan(task) { return task.fileMode ? task.record.review : planMoneyMigration(task.source, { ...task.record.migrationOptions,currencyResolutions:canonicalChoices(task) }); }
  function postUpgradeRequirements(task) {
    if(Array.isArray(task.record.postUpgradeRequirements))return task.record.postUpgradeRequirements;
    if(task.record.sourceAmountFormatVersion!==1)return [];
    // Older saved tasks lack the advisory cache. Only readonly configuration
    // and indexed business-presence queries are needed; no business lists or
    // settings are rewritten to invent a company-default confirmation.
    const db=require('./backup-native').openImmutableDatabase(file(task.dir,'source.sqlite'));
    try{return fileTasks.postUpgradeRequirementsForDatabase(db);}finally{db.close();}
  }
  function describe(task, page=1,requestedFilter={}) {
    const planner=require('./money-migration-file'),filter=planner.normalizeReviewFilter(requestedFilter);
    const fileReview=task.fileMode&&task.record.sourceAmountFormatVersion===1?fileTasks.readFileReview(task,page,filter):null;
    const result = fileReview || plan(task), size = 50,choices=canonicalChoices(task);
    const pendingKeys=new Set((result.issues||[]).filter(issue=>issue.code==='MONEY_CURRENCY_REVIEW_REQUIRED').map(issue=>planner.canonicalCurrencyKey(issue.table+':'+issue.id)).filter(key=>!choices[key]));
    let reviewItems=fileReview?fileReview.issues:[];
    if(!task.fileMode){
      const currencies=new Map(),resolved=result.proposedBackup?.snapshot?.migration?.currencyResolutions||{};
      for(const issue of [...planMoneyMigration(task.source).issues,...result.issues].filter(issue=>issue.code==='MONEY_CURRENCY_REVIEW_REQUIRED')){
        const key=planner.canonicalCurrencyKey(issue.table+':'+issue.id);if(currencies.has(key))continue;
        currencies.set(key,{...issue,table:planner.canonicalCurrencyTable(issue.table),resolutionKey:key,selectedCurrency:choices[key]||resolved[key]||'',resolutionStatus:pendingKeys.has(key)?'unconfirmed':choices[key]?'confirmed':'inherited'});
      }
      reviewItems=[...currencies.values(),...result.issues.filter(issue=>issue.code!=='MONEY_CURRENCY_REVIEW_REQUIRED')];
    }
    const currencyItems=reviewItems.filter(issue=>issue.code==='MONEY_CURRENCY_REVIEW_REQUIRED');
    const groupMap=new Map();
    if(!fileReview)for(const issue of currencyItems){const table=issue.table||'',group=groupMap.get(table)||{table,total:0,pending:0,confirmed:0};group.total++;group[pendingKeys.has(issue.resolutionKey)?'pending':'confirmed']++;groupMap.set(table,group);}
    const groups=[...groupMap.values()],confirmedCount=fileReview?.summary?.confirmedCount ?? groups.reduce((sum,row)=>sum+row.confirmed,0);
    const summary=fileReview?.summary || {currencyIssueCount:currencyItems.length,otherIssueCount:result.issues.filter(issue=>issue.code!=='MONEY_CURRENCY_REVIEW_REQUIRED').length,
      pendingCurrencyCount:currencyItems.length-confirmedCount,confirmedCount,explicitConfirmedCount:currencyItems.filter(issue=>choices[issue.resolutionKey]).length,groups};
    const reviewOptions=preparationOptions(task);
    summary.reconciled=Boolean(task.record.reconciliationConfirmation || reviewOptions?.rebuildCompatibilitySnapshots && reviewOptions.automaticCompatibilityPolicyVersion===undefined);
    summary.automaticallyPrepared=Boolean(task.record.compatibilityPreparation);
    const filtered=fileReview?reviewItems:reviewItems.filter(issue=>{
      const currency=issue.code==='MONEY_CURRENCY_REVIEW_REQUIRED',confirmed=currency&&!pendingKeys.has(issue.resolutionKey);
      return (filter.kind==='all'||(filter.kind==='currency')===currency)&&(!filter.table||filter.table===issue.table)
        &&(filter.status==='all'||filter.status==='confirmed'&&currency&&confirmed||filter.status==='unconfirmed'&&!confirmed);
    });
    const pageCount = fileReview?.pageCount || Math.max(1, Math.ceil(filtered.length / size));
    page = fileReview?.page || Math.min(pageCount, Math.max(1, Math.trunc(Number(page) || 1)));
    const tables = task.fileMode ? {} : Object.assign({}, ...Object.values(task.source.snapshot.modules).map(module => module.tables));
    const evidence = issue => {
      const row = (tables[issue.table] || []).find(row => String(row.id) === String(issue.id)); if (!row) return {};
      const owner = issue.table === 'sales_rep_salary_history' ? (tables.sales_representative || []).find(item => item.id === row.sales_rep_id)
        : issue.table === 'goods_price_history' ? (tables.goods || []).find(item => item.id === row.goods_id) : null;
      const recordLabel = issue.table === 'goods_price_history' ? require('../shared/goods-name').fullGoodsDisplayName(task.source.snapshot.data, { ...owner, categoryId:owner?.category_id, itemName:row.goods_name, fallback:String(issue.id) }) : String(owner?.name || row.name || issue.id);
      return { recordLabel, recordDate:String(row.effective_period || row.changed_at || row.created_at || ''),
        originalValues:Object.fromEntries((issue.fields || []).filter(field => row[field] != null).map(field => [field,row[field]])) };
    };
    return { taskId:task.record.id, taskRevision:task.record.revision, stage:task.record.stage, sourceRevision:task.record.sourceRevision,
      purpose:task.record.purpose || 'migration', sourceSchemaVersion:task.record.sourceSchemaVersion, targetSchemaVersion:task.record.targetSchemaVersion,
      destinationRevision:task.record.destinationRevision, destinationGeneration:task.record.destinationGeneration,
      sourceFileName:task.record.sourceFileName || '', requiresFinanceClear:task.record.requiresFinanceClear === true,
      sourceGeneration:task.record.sourceGeneration, canConvert:result.canConvert, runtimeActivationReady:false, totalIssues:fileReview?fileReview.issueCount:result.issues.length, page, pageCount,
      filter,summary,filteredTotal:fileReview?.filteredTotal ?? filtered.length,reviewFingerprint:result.fingerprint,sourceChecksum:result.sourceChecksum,
      reconciliation:result.reconciliation || null,
      compatibilityPreparation:task.record.compatibilityPreparation || null,
      postUpgradeRequirements:postUpgradeRequirements(task),
      reconciliationConfirmation:task.record.reconciliationConfirmation ? {reason:task.record.reconciliationConfirmation.reason,confirmedAt:task.record.reconciliationConfirmation.confirmedAt}:null,
      issues:(fileReview?reviewItems:filtered.slice((page-1)*size, page*size)).map(issue => ({ ...issue, ...evidence(issue), issueKey:issue.issueKey || checksum(issue), resolutionKey:issue.table && issue.id != null ? `${issue.table}:${issue.id}` : null,
        selectedCurrency:issue.selectedCurrency || '' })),
      counts:result.counts, totals:result.totals, confirmedCount,
      currencies:Object.keys(require('../shared/money').CURRENCY_DEFINITIONS), candidateReady:task.record.stage === 'candidate-ready' };
  }
  function bulkSelection(task,request={}) {
    const planner=require('./money-migration-file'),table=planner.normalizeReviewFilter({table:request.table}).table;
    if(typeof request.currencyCode!=='string'||!Object.hasOwn(require('../shared/money').CURRENCY_DEFINITIONS,request.currencyCode.trim().toUpperCase()))fail('请明确选择受支持的币种。');
    const currencyCode=moneyContext(request.currencyCode.trim().toUpperCase()).currencyCode,selection=crypto.createHash('sha256');let count=0;
    const add=key=>{selection.update(JSON.stringify(key)+'\n');count++;};
    if(task.fileMode&&task.record.sourceAmountFormatVersion===1)planner.pendingCurrencySelection(file(task.dir,task.record.reviewFile),file(task.dir,task.record.baselineReviewFile),{table},add);
    else if(!task.fileMode){const choices=canonicalChoices(task),keys=new Set(plan(task).issues.filter(issue=>issue.code==='MONEY_CURRENCY_REVIEW_REQUIRED'&&issue.table&&issue.id!=null&&(!table||table===planner.canonicalCurrencyTable(issue.table))).map(issue=>planner.canonicalCurrencyKey(issue.table+':'+issue.id)).filter(key=>!choices[key]));for(const key of [...keys].sort())add(key);}
    const selectionFingerprint=checksum({taskId:task.record.id,taskRevision:task.record.revision,source:task.record.sourceFingerprint,
      review:task.record.reviewFileHash || plan(task).fingerprint,currencyCode,table,count,keys:selection.digest('hex')});
    return {currencyCode,table,count,selectionFingerprint};
  }
  function previewBulk(id,request) {const task=load(id);if(task.record.stage!=='review')fail('候选库已生成，不能再确认币种。');return {taskId:id,taskRevision:task.record.revision,sourceGeneration:task.record.sourceGeneration,destinationGeneration:task.record.destinationGeneration,bulkPreview:bulkSelection(task,request)};}
  async function exclusive(id, operation) {
    if (inFlight.has(id)) fail('该迁移任务正在处理，请稍候。'); inFlight.add(id);
    let lock;
    try {
      // SQLite releases this coordination lock on process death. It contains no
      // business amounts and cannot be stolen using a stale PID-file heuristic.
      const { DatabaseSync } = require('node:sqlite');
      checkedDirectory(root); lock = new DatabaseSync(file(root,'coordination.sqlite'));
      try { lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); }
      catch { fail('另一项迁移操作正在处理，请稍后重新读取任务。', 'MONEY_MIGRATION_TASK_BUSY'); }
      return await operation();
    } finally { if (lock) { try { lock.exec('ROLLBACK'); } catch {} lock.close(); } inFlight.delete(id); }
  }
  async function create(source, { actorId, assertContext, restoreTarget, onProgress, signal }) {
    assertContext(); signal?.throwIfAborted();
    if (!Number.isSafeInteger(actorId) || actorId <= 0) fail('迁移操作人无效。');
    if (restoreTarget && (!Number.isSafeInteger(restoreTarget.revision) || restoreTarget.revision < 0 || !restoreTarget.generation)) fail('恢复目标账本无效。');
    const fileMode = source.backup?.kind === 'business-backup-file';
    if (!fileMode && (!Buffer.isBuffer(source.sourceDatabaseBytes) || hash(source.sourceDatabaseBytes) !== source.sourceDatabaseHash)) fail('迁移物理来源无效。');
    const id = crypto.randomUUID(), dir = directory(id); fs.mkdirSync(dir);
    let published = false;
    try {
      let captured, originalPlan;
      if (fileMode) {
        captured = await inWorker('create-file-source', source, { directory:dir, signal, onProgress:progress => { assertContext(); onProgress?.(progress); } });
        originalPlan = captured.review;
      } else {
        originalPlan = planMoneyMigration(source.backup); assertContext();
        fs.writeFileSync(file(dir,'source.sqlite'), source.sourceDatabaseBytes, { flag:'wx', mode:0o600 });
        fs.writeFileSync(file(dir,'source.json'), JSON.stringify(source.backup), { flag:'wx', mode:0o600 });
      }
      const record = { version:fileMode ? 2 : 1, id, revision:1, stage:'review', actorId,
        postUpgradeRequirements:fileMode?captured.postUpgradeRequirements:postUpgradeRequirements({dir,record:{sourceAmountFormatVersion:source.backup.amountFormatVersion||1}}),
        sourceRevision:source.sourceRevision, sourceGeneration:source.ledgerGeneration,
        sourceSchemaVersion:source.sourceSchemaVersion || (source.backup.amountFormatVersion === 2 ? 18 : 17),
        sourceAmountFormatVersion:source.backup.amountFormatVersion || 1, targetSchemaVersion:require('../shared/money-contract').MONEY_V2_TARGET.databaseSchemaVersion,
        ...(restoreTarget ? { purpose:'backup-restore', destinationRevision:restoreTarget.revision, destinationGeneration:restoreTarget.generation,
          sourceFileName:path.basename(restoreTarget.fileName || 'backup.json'), sourceFinanceIncluded:restoreTarget.financeIncluded !== false,
          requiresFinanceClear:restoreTarget.requiresFinanceClear === true } : {}),
        sourceDatabaseHash:source.sourceDatabaseHash, sourceFingerprint:fileMode ? captured.sourceFingerprint : checksum(source.backup),
        currencyResolutions:{}, createdAt:new Date().toISOString(), initialIssueCount:originalPlan.issueCount ?? originalPlan.issues.length,
        ...(fileMode ? { storageMode:'files', ...captured } : {}) };
      assertContext(); signal?.throwIfAborted(); writeJsonAtomic(file(dir,'manifest.json'), record); published = true;
      return describe({ dir, record, source:fileMode ? fileTasks.sourceDescriptor(dir,record) : source.backup, fileMode });
    } finally { if (!published) removePrivateDirectory(dir, root, id); }
  }
  async function rewriteFileReview(task, { resolutions={},bulkResolutions,recheck=false,reviewMigrationOptions,assertContext,onProgress,signal,publish,recordTransform=record=>record }) {
    const id=task.record.id,taskRevision=task.record.revision,filePlan=require('./money-migration-file');
    const work=fs.mkdtempSync(path.join(task.dir,'.review-'));let published=false,reviewFile,baselineReviewFile;
    try {
      const planned=await inWorker('update-file-review',{directory:task.dir,record:task.record},{workDirectory:work,resolutions,bulkResolutions,recheck,reviewMigrationOptions,signal,onProgress:value=>{assertContext();onProgress?.(value);}});
      assertContext();signal?.throwIfAborted();reviewFile='review-'+crypto.randomUUID()+'.sqlite';
      const copied=await fileTasks.copyFileChecked(planned.reviewPath,file(task.dir,reviewFile),{expectedHash:planned.reviewHash,signal,onProgress:value=>{assertContext();onProgress?.(value);}});
      const choices=filePlan.readCurrencyResolutions(copied.path);
      let baselineFields={};
      if(planned.baselineReviewPath){
        baselineReviewFile='review-'+crypto.randomUUID()+'.sqlite';
        const baseline=await fileTasks.copyFileChecked(planned.baselineReviewPath,file(task.dir,baselineReviewFile),{expectedHash:planned.baselineReviewHash,signal,onProgress:value=>{assertContext();onProgress?.(value);}});
        baselineFields={baselineReviewFile,baselineReviewFileHash:baseline.fileSha256,baselineReviewFileStamp:baseline.stamp};
      }
      const record=recordTransform({...task.record,revision:taskRevision+1,review:planned.summary,reviewFile,reviewFileHash:copied.fileSha256,reviewFileStamp:copied.stamp,
        postUpgradeRequirements:planned.postUpgradeRequirements,
        currencyResolutions:choices.values,currencyResolutionCount:choices.count,currencyResolutionEvidence:{file:reviewFile,sha256:copied.fileSha256,count:choices.count,inlineComplete:choices.complete},
        ...baselineFields,updatedAt:new Date().toISOString()});
      const output=await publish(()=>{
        assertContext();signal?.throwIfAborted();const refreshed=load(id);if(refreshed.record.revision!==taskRevision||refreshed.record.stage!=='review')fail('币种核对期间任务已变化。');
        fileTasks.assertStamp(copied.path,copied.stamp,'币种核对结果文件已改变。');
        if(baselineReviewFile)fileTasks.assertStamp(file(task.dir,baselineReviewFile),record.baselineReviewFileStamp,'重新检查来源已改变。');
        assertCompatibilityPreparation({...task,record});
        writeJsonAtomic(file(task.dir,'manifest.json'),record);published=true;
        return describe({...task,record});
      });
      if(!published)fail('币种核对结果尚未提交。');
      if(task.record.reviewFile!==task.record.baselineReviewFile)try{fs.unlinkSync(file(task.dir,task.record.reviewFile));}catch{}
      return output;
    } finally {
      if(!published)for(const name of [reviewFile,baselineReviewFile].filter(Boolean))try{fs.unlinkSync(file(task.dir,name));}catch{}
      removePrivateDirectory(work,task.dir,'.review-');
    }
  }
  async function saveResolutions(id, { taskRevision, resolutions,bulk,recheck=false,reconcile,actorId, assertContext, onProgress, signal, publish=operation=>operation() }) { return exclusive(id, async () => {
    assertContext();signal?.throwIfAborted(); const task = load(id);
    if (task.record.stage !== 'review' || task.record.revision !== taskRevision) fail('迁移任务已变化，请重新读取。');
    if([Boolean(bulk),Boolean(recheck),Boolean(reconcile),Boolean(resolutions&&Object.keys(resolutions).length)].filter(Boolean).length>1)fail('每次只能提交一种核对操作。');
    if(recheck!==false && recheck!==true)fail('重新检查参数无效。');
    if(resolutions===undefined)resolutions={};
    if (!resolutions || Array.isArray(resolutions) || typeof resolutions !== 'object' || Object.keys(resolutions).length > 2000) fail('币种确认内容无效。');
    let bulkResolutions,reconciliationConfirmation,reviewMigrationOptions=task.fileMode?task.record.review.migrationOptions:task.record.migrationOptions;
    // A changed choice needs a fresh system preparation. A prior automatic
    // pass is never represented as the administrator's snapshot approval.
    if(reviewMigrationOptions?.automaticCompatibilityPolicyVersion!==undefined){
      reviewMigrationOptions={...reviewMigrationOptions};delete reviewMigrationOptions.automaticCompatibilityPolicyVersion;
      if(!task.record.reconciliationConfirmation)delete reviewMigrationOptions.rebuildCompatibilitySnapshots;
    }
    if(bulk){
      if(bulk.confirmed!==true)fail('请明确确认批量币种及影响范围。');
      const expected=bulkSelection(task,bulk);
      if(!expected.count || bulk.count!==expected.count || bulk.selectionFingerprint!==expected.selectionFingerprint)fail('批量确认范围已变化，请重新预览。');
      bulkResolutions={...expected,currentReviewPath:task.fileMode?file(task.dir,task.record.reviewFile):undefined};
    }
    if(reconcile){
      const current=plan(task),reason=typeof reconcile.reason==='string'?reconcile.reason.trim():'';
      if(reconcile.confirmed!==true || !reason || reason.length>500 || reconcile.reviewFingerprint!==current.fingerprint || reconcile.sourceChecksum!==current.sourceChecksum)fail('请重新核对当前差异、填写原因并明确确认。');
      if(actorId!==undefined&&(!Number.isSafeInteger(actorId)||actorId<=0))fail('迁移操作人无效。');
      reconciliationConfirmation={actorId:actorId??task.record.actorId,reason,sourceChecksum:current.sourceChecksum,priorReviewFingerprint:current.fingerprint,confirmedAt:new Date().toISOString()};
      reviewMigrationOptions={...reviewMigrationOptions,rebuildCompatibilitySnapshots:true,reconciliationConfirmationHash:checksum(reconciliationConfirmation)};
    }
    if(task.fileMode&&task.record.sourceAmountFormatVersion===1){
      const filePlan=require('./money-migration-file');filePlan.assertAllowedResolutions(file(task.dir,task.record.baselineReviewFile),resolutions);
      const confirmed=filePlan.normalizedResolutions(resolutions);
      return rewriteFileReview(task,{resolutions:confirmed,bulkResolutions,recheck,reviewMigrationOptions,assertContext,onProgress,signal,publish,
        recordTransform:record=>({...record,compatibilityPreparation:undefined,...(reconciliationConfirmation?{reconciliationConfirmation}:{}),
          ...(bulk?{lastBulkConfirmation:{...bulkSelection(task,bulk),confirmedAt:new Date().toISOString(),actorId:actorId??task.record.actorId}}:{})})});
    }
    const planner=require('./money-migration-file'),allowed = new Set((task.fileMode ? [] : planMoneyMigration(task.source).issues).filter(issue => issue.code === 'MONEY_CURRENCY_REVIEW_REQUIRED').map(issue => planner.canonicalCurrencyKey(`${issue.table}:${issue.id}`)));
    const next = canonicalChoices(task);
    if(bulk)for(const issue of plan(task).issues)if(issue.code==='MONEY_CURRENCY_REVIEW_REQUIRED'){
      const key=planner.canonicalCurrencyKey(issue.table+':'+issue.id);
      if(!next[key]&&(!bulkResolutions.table||planner.canonicalCurrencyTable(issue.table)===bulkResolutions.table))next[key]=bulkResolutions.currencyCode;
    }
    for (const [key,value] of Object.entries(planner.normalizedResolutions(resolutions))) {
      if (!allowed.has(key)) fail('只能确认缺少历史币种证据的记录。');
      if (value === null) delete next[key]; else next[key] = moneyContext(value).currencyCode;
    }
    const record = { ...task.record, revision:task.record.revision+1, currencyResolutions:next,migrationOptions:reviewMigrationOptions,compatibilityPreparation:undefined,
      ...(reconciliationConfirmation?{reconciliationConfirmation}:{}),updatedAt:new Date().toISOString() };
    const updated = { ...task, record }; plan(updated); assertContext(); writeJsonAtomic(file(task.dir,'manifest.json'), record);
    return describe(updated);
  }); }
  async function buildUnlocked(id, { taskRevision, actorId, assertContext, publish=operation => operation(), onProgress, signal }) {
    assertContext(); signal?.throwIfAborted(); const task = load(id);
    const progress = value => { assertContext(); signal?.throwIfAborted(); onProgress?.(value); };
    if (task.record.revision !== taskRevision) fail('迁移任务已变化，请重新读取。');
    if (task.record.stage === 'candidate-ready') {
      if (task.fileMode) await inWorker('verify-task-files', { directory:task.dir, record:task.record }, { signal, onProgress:progress });
      assertContext(); return describe(load(id));
    }
    if (task.record.stage !== 'review') fail('当前迁移状态不能生成候选。');
    const work = fs.mkdtempSync(path.join(task.dir,'.candidate-')), staged = [];
    let published = false;
    try {
      const options = { ...task.record.migrationOptions,currencyResolutions:task.record.currencyResolutions, migrationTaskId:id,
        sourceDatabaseHash:task.record.sourceDatabaseHash, candidateDirectory:work, signal, onProgress:progress };
      const candidate = task.fileMode
        ? await inWorker('prepare-file-candidate', { directory:task.dir, record:task.record }, options)
        : await inWorker('prepare-candidate', task.source, { ...options, sourceDatabaseBytes:task.sourceBytes });
      assertContext(); signal?.throwIfAborted();
      if (!candidate.canConvert) {
        if (!task.fileMode) return describe(task);
        if (task.record.sourceAmountFormatVersion !== 1 || !candidate.reviewPath
            || path.dirname(checkedDirectory(candidate.reviewPath)) !== work
            || candidate.sourceChecksum !== task.record.review.sourceChecksum
            || candidate.sourceFingerprint !== task.record.sourceFingerprint) {
          fail('最新候选检查发现仍需核对的问题，请重新检查此任务。', 'MONEY_MIGRATION_RECHECK_REQUIRED');
        }
        // Older programs may have persisted a successful review before these
        // checks existed. Publish the fresh review through the same authority
        // boundary as a candidate, retaining its original currency evidence.
        const reviewFile = 'review-' + crypto.randomUUID() + '.sqlite';
        const copied = await fileTasks.copyFileChecked(candidate.reviewPath, file(task.dir,reviewFile), {
          expectedHash:candidate.reviewHash, signal, onProgress:progress, phase:'saving-migration-review'
        });
        staged.push(reviewFile);
        const reviewDb = require('./backup-native').openImmutableDatabase(copied.path);
        let review;
        try { review = JSON.parse(reviewDb.native.prepare('SELECT value_json FROM migration_plan WHERE singleton=1').get().value_json); }
        finally { reviewDb.close(); }
        if (review.canConvert !== false || review.fingerprint !== candidate.fingerprint
            || review.sourceChecksum !== task.record.review.sourceChecksum
            || checksum(review.counts) !== checksum(task.record.sourceBackup.counts)) fail('最新核对结果与来源证据不一致。');
        const choices = require('./money-migration-file').readCurrencyResolutions(copied.path);
        const record = { ...task.record, revision:taskRevision+1, review, reviewFile,
          reviewFileHash:copied.fileSha256, reviewFileStamp:copied.stamp,
          currencyResolutions:choices.values, currencyResolutionCount:choices.count,
          currencyResolutionEvidence:{file:reviewFile,sha256:copied.fileSha256,count:choices.count,inlineComplete:choices.complete},
          updatedAt:new Date().toISOString() };
        if(task.record.compatibilityPreparation){
          record.compatibilityPreparation=compatibilityPreparation(record,review,actorId??task.record.compatibilityPreparation.triggeredByActorId);
        }
        const output = await publish(() => {
          assertContext(); signal?.throwIfAborted();
          const refreshed = load(id);
          if (refreshed.record.revision !== taskRevision || refreshed.record.stage !== 'review') fail('生成期间迁移任务已改变。');
          fileTasks.assertStamp(copied.path,copied.stamp,'最新核对结果文件已改变。');
          assertCompatibilityPreparation({...task,record});
          writeJsonAtomic(file(task.dir,'manifest.json'),record); published = true;
          return describe({ ...task, record });
        });
        if (!published) fail('最新核对结果尚未提交到当前任务。');
        if (task.record.reviewFile !== task.record.baselineReviewFile) try { fs.unlinkSync(file(task.dir,task.record.reviewFile)); } catch {}
        return output;
      }
      if (path.dirname(checkedDirectory(candidate.candidatePath)) !== work) fail('候选库不在当前任务工作目录内。');
      if (task.fileMode && (candidate.fingerprint !== task.record.review.fingerprint || candidate.sourceChecksum !== task.record.review.sourceChecksum)) fail('候选库与原始核对指纹不一致。');
      const name = `candidate-${crypto.randomUUID()}`, candidateFile = name + '.sqlite';
      const copied = await fileTasks.copyFileChecked(candidate.candidatePath, file(task.dir,candidateFile), { expectedHash:candidate.candidateHash, signal, onProgress:progress, phase:'saving-migration-candidate' });
      staged.push(candidateFile);
      let candidateBackupFile, copiedBackup;
      if (task.fileMode) {
        if (!candidate.candidateBackupPath || path.dirname(checkedDirectory(candidate.candidateBackupPath)) !== work
            || candidate.candidateBackupInfo?.fileSha256 !== candidate.candidateBackupFileHash
            || candidate.candidateBackupInfo?.snapshotChecksum !== candidate.candidateBackupChecksum) fail('候选库缺少经过验证的业务备份。');
        candidateBackupFile = name + '.json';
        copiedBackup = await fileTasks.copyFileChecked(candidate.candidateBackupPath, file(task.dir,candidateBackupFile), {
          expectedHash:candidate.candidateBackupFileHash, signal, onProgress:progress, phase:'saving-migration-backup'
        });
        staged.push(candidateBackupFile);
      }
      const output = await publish(() => {
        assertContext(); signal?.throwIfAborted();
        const refreshed = load(id); if (refreshed.record.revision !== taskRevision || refreshed.record.stage !== 'review') fail('生成期间迁移任务已改变。');
        fileTasks.assertStamp(file(task.dir,candidateFile), copied.stamp, '候选库已改变，请重新核对。');
        if (copiedBackup) fileTasks.assertStamp(file(task.dir,candidateBackupFile), copiedBackup.stamp, '候选业务备份已改变。');
        const record = { ...task.record, revision:taskRevision+1, stage:'candidate-ready', candidateFile, candidateHash:candidate.candidateHash,
          candidateBackupChecksum:candidate.candidateBackupChecksum, targetGeneration:candidate.ledgerGeneration,
          confirmationHash:candidate.fingerprint, updatedAt:new Date().toISOString(),
          ...(task.fileMode ? { candidateStamp:copied.stamp, candidateBackupFile, candidateBackup:candidate.candidateBackupInfo, candidateBackupStamp:copiedBackup.stamp } : {}) };
        assertContext(); writeJsonAtomic(file(task.dir,'manifest.json'), record); published = true;
        return describe({ ...task, record });
      });
      if (!published) fail('候选结果尚未提交到当前任务。');
      return output;
    } finally {
      if (!published) for (const name of staged) { try { fs.unlinkSync(file(task.dir,name)); } catch {} }
      removePrivateDirectory(work, task.dir, '.candidate-');
    }
  }
  async function build(id, options) { return exclusive(id, () => buildUnlocked(id,options)); }
  function compatibilityPreparation(record,current,actorId) {
    const reconciliation=current.reconciliation || {changeCount:0,blockedCount:0,fingerprint:checksum({changeCount:0,blockedCount:0})};
    const evidence={policyVersion:COMPATIBILITY_PREPARATION_POLICY,sourceChecksum:current.sourceChecksum,
      sourceDatabaseHash:record.sourceDatabaseHash,sourceFingerprint:record.sourceFingerprint,reviewFingerprint:current.fingerprint,
      evidenceFingerprint:reconciliation.fingerprint,changeCount:reconciliation.changeCount,blockedCount:reconciliation.blockedCount,
      triggeredByActorId:actorId,preparedAt:new Date().toISOString()};
    return {...evidence,summaryHash:checksum(evidence)};
  }
  async function prepare(id,{taskRevision,actorId,assertContext,publish=operation=>operation(),onProgress,signal}) { return exclusive(id,async()=>{
    assertContext();signal?.throwIfAborted();let task=load(id);
    if(task.record.purpose==='backup-restore')fail('备份恢复必须使用独立的恢复核对流程，不能自动准备为当前账本升级。','MONEY_PREPARE_PURPOSE');
    if(!Number.isSafeInteger(actorId)||actorId<=0)fail('迁移操作人无效。');
    if(task.record.revision!==taskRevision)fail('迁移任务已变化，请重新读取。');
    if(![1,2].includes(task.record.sourceAmountFormatVersion) || task.record.sourceAmountFormatVersion===2 && task.record.sourceSchemaVersion!==18)fail('当前来源不能自动准备升级。');
    if(task.record.stage==='candidate-ready')return buildUnlocked(id,{taskRevision,actorId,assertContext,publish,onProgress,signal});
    if(!task.record.compatibilityPreparation){
      onProgress?.({phase:'preparing-compatible-upgrade'});assertContext();signal?.throwIfAborted();
      const automaticOptions={...preparationOptions(task),rebuildCompatibilitySnapshots:true,automaticCompatibilityPolicyVersion:COMPATIBILITY_PREPARATION_POLICY};
      if(task.fileMode&&task.record.sourceAmountFormatVersion===1){
        await rewriteFileReview(task,{reviewMigrationOptions:automaticOptions,assertContext,publish,onProgress,signal,
          recordTransform:record=>({...record,compatibilityPreparation:compatibilityPreparation(record,record.review,actorId)})});
      }else{
        const migrationOptions=task.record.sourceAmountFormatVersion===1?automaticOptions:task.record.migrationOptions;
        const current=task.fileMode?task.record.review:planMoneyMigration(task.source,{...migrationOptions,currencyResolutions:canonicalChoices(task)});
        const record={...task.record,revision:taskRevision+1,migrationOptions,updatedAt:new Date().toISOString()};
        record.compatibilityPreparation=compatibilityPreparation(record,current,actorId);
        let published=false;
        await publish(()=>{
          assertContext();signal?.throwIfAborted();const refreshed=load(id);if(refreshed.record.revision!==taskRevision||refreshed.record.stage!=='review')fail('升级准备期间任务已变化。');
          assertCompatibilityPreparation({...task,record});writeJsonAtomic(file(task.dir,'manifest.json'),record);published=true;
        });
        if(!published)fail('自动兼容准备结果尚未提交。');
      }
      task=load(id);
    }
    assertContext();signal?.throwIfAborted();
    if(!plan(task).canConvert)return describe(task);
    // This trusted preparation uses the same writer-free candidate builder and
    // full worker verification as the advanced workflow. It never applies a
    // historical repair to the current SQL ledger or manufactures approval.
    await buildUnlocked(id,{taskRevision:task.record.revision,actorId,assertContext,publish,onProgress,signal});
    task=load(id);
    if(task.record.stage==='candidate-ready'&&task.fileMode)await inWorker('verify-task-files',{directory:task.dir,record:task.record},{signal,onProgress:value=>{assertContext();onProgress?.(value);}});
    assertContext();signal?.throwIfAborted();return describe(load(id));
  }); }
  async function restoreSnapshot(id, { taskRevision, assertContext, onProgress, signal }) { return exclusive(id, async () => {
    assertContext(); const task = load(id);
    if (task.record.purpose !== 'backup-restore' || task.record.stage !== 'candidate-ready' || task.record.revision !== taskRevision) fail('请重新核对备份并生成当前恢复候选。');
    if (task.fileMode) {
      const backup = await inWorker('verify-task-files', { directory:task.dir, record:task.record }, {
        signal, onProgress:progress => { assertContext(); onProgress?.(progress); }
      });
      assertContext(); load(id);
      return { backup, record:task.record };
    }
    const SQL = await require('../../vendor/sqljs/node_modules/sql.js')(), db = new SQL.Database(fs.readFileSync(file(task.dir,task.record.candidateFile)));
    const rows = (db, sql, params={}) => { const s=db.prepare(sql); try { s.bind(params); const r=[]; while(s.step()) r.push(s.getAsObject()); return r; } finally { s.free(); } };
    try {
      const backup = require('./business-backup'), inventory = require('./table-inventory.json');
      const data = JSON.parse(rows(db,"SELECT value FROM app_state WHERE key='state'")[0].value), aiAsOf = task.source.snapshot.aiAsOf;
      const ai = require('./ai-snapshot').readAiSnapshot(db,rows,aiAsOf);
      const output = backup.captureSnapshot(db,rows,inventory,data,ai,{aiAsOf}); backup.verifySnapshot(db,rows,inventory,output.snapshot);
      if (output.snapshot.checksum !== task.record.candidateBackupChecksum) fail('恢复候选的业务证据已改变。');
      const canonical = await require('../store').capturePreparedMoneyBackup(fs.readFileSync(file(task.dir,task.record.candidateFile)), { expectedHash:task.record.candidateHash, aiAsOf });
      if (checksum(canonical.snapshot.modules) !== checksum(output.snapshot.modules) || checksum(canonical.snapshot.meta) !== checksum(output.snapshot.meta)) fail('候选规范读取不能改变业务关系记录。');
      assertContext(); return { snapshot:canonical.snapshot, record:task.record };
    } finally { db.close(); }
  }); }
  async function maintenanceTask(id, { assertContext=() => {}, onProgress, signal }={}) { return exclusive(id, async () => {
    assertContext(); const task = load(id);
    if (task.record.stage !== 'candidate-ready') fail('请先完成核对并生成候选库。');
    if (task.record.purpose === 'backup-restore') fail('备份候选应通过确认恢复导入当前 V2 账本，不能作为原库格式迁移。');
    if (task.fileMode) await inWorker('verify-task-files', { directory:task.dir, record:task.record }, { signal, onProgress });
    assertContext(); load(id);
    return { directory:task.dir, record:task.record, candidate:{ taskId:id, candidatePath:file(task.dir,task.record.candidateFile), candidateHash:task.record.candidateHash,
      sourceSchemaVersion:task.record.sourceSchemaVersion, sourceAmountFormatVersion:task.record.sourceAmountFormatVersion || 1, targetSchemaVersion:task.record.targetSchemaVersion || 18,
      sourceDatabaseHash:task.record.sourceDatabaseHash, ledgerGeneration:task.record.targetGeneration, fingerprint:task.record.confirmationHash, runtimeActivationReady:false } };
  }); }
  function list() {
    return fs.readdirSync(root, { withFileTypes:true }).filter(entry => entry.isDirectory() && !entry.isSymbolicLink()).map(entry => {
      try {
        const { record } = load(entry.name);
        return { taskId:record.id, stage:record.stage, createdAt:record.createdAt, sourceRevision:record.sourceRevision,
          sourceGeneration:record.sourceGeneration, destinationGeneration:record.destinationGeneration, purpose:record.purpose || 'migration' };
      } catch {
        let record={}; try { record=JSON.parse(fs.readFileSync(file(directory(entry.name),'manifest.json'),'utf8')); } catch {}
        const generation = value => typeof value === 'string' && value.length <= 256 ? value : '';
        return { taskId:entry.name, stage:'invalid', createdAt:'', sourceRevision:null, sourceGeneration:generation(record?.sourceGeneration),
          ...(record?.purpose === 'backup-restore' ? { purpose:'backup-restore', destinationGeneration:generation(record.destinationGeneration) } : {}) };
      }
    }).filter(Boolean).sort((a,b) => b.createdAt.localeCompare(a.createdAt));
  }
  return { create, saveResolutions, prepare, build, read:(id,page,filter) => describe(load(id),page,filter),previewBulk, restoreSnapshot, maintenanceTask, list };
}
module.exports = { createMoneyMigrationTasks };
