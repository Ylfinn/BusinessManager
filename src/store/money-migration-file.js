'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const native=require('./backup-native'),validation=require('./backup-validation-store'),backup=require('./business-backup');
const engine=require('./money-migration'),files=require('./money-migration-task-files');
const journal=require('../shared/maintenance-journal');
const CURRENCY_REVIEW='MONEY_CURRENCY_REVIEW_REQUIRED';
const fail=message=>{throw Object.assign(new Error(message),{code:'MONEY_MIGRATION_TASK_INVALID',status:409});};
const CURRENCY_TABLE_ALIASES=Object.freeze({sampleRecords:'sample_record',inventoryMoves:'inventory_move'});
const canonicalCurrencyTable=table=>CURRENCY_TABLE_ALIASES[table]||table;
function canonicalCurrencyKey(key){const delimiter=String(key).indexOf(':');return delimiter<0?String(key):canonicalCurrencyTable(String(key).slice(0,delimiter))+String(key).slice(delimiter);}
function normalizedResolutions(values={}) {
  const output={};
  for(const [key,value]of Object.entries(values)){
    const canonical=canonicalCurrencyKey(key),currency=value===null?null:require('../shared/money').moneyContext(value).currencyCode;
    if(Object.hasOwn(output,canonical)&&output[canonical]!==currency)fail('同一单据的币种别名确认冲突，请统一后重新提交。');
    output[canonical]=currency;
  }
  return output;
}
const currencyTableSql=column=>`CASE ${column} WHEN 'sampleRecords' THEN 'sample_record' WHEN 'inventoryMoves' THEN 'inventory_move' ELSE ${column} END`;
const currencyKeySql=column=>`CASE substr(${column},1,instr(${column},':')-1) WHEN 'sampleRecords' THEN 'sample_record:'||substr(${column},instr(${column},':')+1) WHEN 'inventoryMoves' THEN 'inventory_move:'||substr(${column},instr(${column},':')+1) ELSE ${column} END`;
function assertChoiceAliases(db,schema='main') {
  if(native.scalar(db,`SELECT 1 FROM ${schema}.migration_choice GROUP BY ${currencyKeySql('key')} HAVING COUNT(DISTINCT value_json)>1 LIMIT 1`,{},0))fail('已保存的同一单据币种别名互相冲突，请先核对原确认记录。');
}

function indexedValue(index,pointer,guard=()=>{}) {
  const node=index.node(pointer);if(!node)return undefined;
  if(node.kind==='array')return new validation.Rows(function*(){for(const row of index.iterateArray(pointer)){guard();yield row;}},()=>index.count(pointer));
  if(node.kind==='value')return index.read(pointer);
  const child=require('./backup-parser').childPath;
  return Object.fromEntries(index.keys(pointer).map(key=>[key,indexedValue(index,child(pointer,key),guard)]));
}
function verifyFileSourceFormat(index,guard=()=>{}) {
  const info=index.information;
  if(info.amountFormatVersion!==1 || ![7,8].includes(info.schemaVersion) || ![1,2].includes(info.snapshotVersion))throw Object.assign(new Error('该预检只接受金额格式 1 的完整备份，不能重复换算已转换的金额。'),{code:'MONEY_MIGRATION_SOURCE_VERSION',status:409});
  const child=require('./backup-parser').childPath;
  const visit=pointer=>{
    guard();const node=index.node(pointer);
    if(node.kind==='array'){for(const row of index.iterateArray(pointer)){guard();engine.verifyLegacyFormat(row);}}
    else if(node.kind==='value')engine.verifyLegacyFormat(index.read(pointer));
    else for(const key of index.keys(pointer)){
      const next=child(pointer,key),entry=index.node(next);
      if(entry.kind==='value')engine.verifyLegacyFormat({[key]:index.read(next)});else visit(next);
    }
  };
  visit('');
}
function newReviewDatabase(file,onCreate) {
  file=journal.safePath(path.resolve(file));
  const descriptor=fs.openSync(file,'wx',0o600);fs.closeSync(descriptor);onCreate?.();
  const db=native.openNativeDatabase(file);
  try{db.run(`CREATE TABLE migration_issue(sequence INTEGER PRIMARY KEY,code TEXT NOT NULL,table_name TEXT,record_id TEXT,currency_position INTEGER,other_position INTEGER,detail_json TEXT NOT NULL);
    CREATE INDEX migration_issue_identity ON migration_issue(code,table_name,record_id);
    CREATE UNIQUE INDEX migration_issue_currency_page ON migration_issue(currency_position);
    CREATE UNIQUE INDEX migration_issue_other_page ON migration_issue(other_position);
    CREATE TABLE migration_choice(sequence INTEGER PRIMARY KEY,key TEXT NOT NULL UNIQUE,value_json TEXT NOT NULL);
    CREATE TABLE migration_resolved_currency(key TEXT PRIMARY KEY,currency_code TEXT NOT NULL);
    CREATE TABLE migration_plan(singleton INTEGER PRIMARY KEY CHECK(singleton=1),value_json TEXT NOT NULL);
    BEGIN IMMEDIATE;`);}catch(error){db.close();throw error;}
  return db;
}
function copyChoices(db,previous) {
  if(!previous)return;
  const old=native.openNativeDatabase(previous,{readonly:true}),put=db.native.prepare('INSERT OR IGNORE INTO migration_choice(key,value_json) VALUES(?,?)');
  try{assertChoiceAliases(old);for(const row of old.iterate('SELECT key,value_json FROM migration_choice ORDER BY sequence'))put.run(canonicalCurrencyKey(row.key),row.value_json);}
  finally{old.close();}
}
function writeChoices(db,choices,{updates=false}={}) {
  if(!choices)return;
  const put=db.native.prepare('INSERT INTO migration_choice(key,value_json) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json');
  const remove=db.native.prepare('DELETE FROM migration_choice WHERE key=?');
  for(const [key,value]of Object.entries(normalizedResolutions(choices))){
    if(updates&&value===null){remove.run(key);continue;}
    const encoded=JSON.stringify(value);if(encoded===undefined)fail('币种确认值必须是 JSON 数据。');
    put.run(key,encoded);
  }
}
function choiceValue(db,key){const row=db.native.prepare('SELECT value_json FROM migration_choice WHERE key=?').get(key);return row?JSON.parse(row.value_json):undefined;}
function applyBulkChoices(db,bulk,guard) {
  if(!bulk)return;
  normalizeReviewFilter({table:bulk.table});
  const code=require('../shared/money').moneyContext(bulk.currencyCode).currencyCode;
  if(!Number.isSafeInteger(bulk.count)||bulk.count<1)fail('批量确认数量无效。');
  const put=db.native.prepare('INSERT INTO migration_choice(key,value_json) VALUES(?,?)'),params=bulk.table?[CURRENCY_REVIEW,canonicalCurrencyTable(bulk.table)]:[CURRENCY_REVIEW];
  const contains=db.native.prepare('SELECT 1 FROM migration_choice WHERE key=?'),selection=native.openNativeDatabase(bulk.currentReviewPath,{readonly:true});
  let count=0;
  try {
    assertChoiceAliases(selection);
    // Native SQLite cannot write a table while this connection is executing
    // the selection that reads it. The frozen previous review supplies the
    // streamed selection on its own readonly connection; choices are written
    // only to the new private review. No full key list is held in JavaScript.
    for(const row of selection.iterate(`SELECT ${currencyTableSql('i.table_name')}||':'||i.record_id AS key FROM migration_issue i
      LEFT JOIN (SELECT DISTINCT ${currencyKeySql('key')} AS key FROM migration_choice) c ON c.key=${currencyTableSql('i.table_name')}||':'||i.record_id
      WHERE i.code=? AND i.table_name IS NOT NULL AND i.record_id IS NOT NULL AND c.key IS NULL${bulk.table?' AND '+currencyTableSql('i.table_name')+'=?':''}
      GROUP BY ${currencyTableSql('i.table_name')},i.record_id ORDER BY key`,params)) {
      guard();if(contains.get(row.key))continue;put.run(row.key,JSON.stringify(code));count++;
    }
  }finally{selection.close();}
  if(count!==bulk.count)fail('批量确认范围已变化，请重新预览。');
}
function issueSink(db) {
  const put=db.native.prepare('INSERT INTO migration_issue(sequence,code,table_name,record_id,currency_position,other_position,detail_json) VALUES(?,?,?,?,?,?,?)');
  let count=0,currency=0,other=0;
  return {push(issue){const isCurrency=issue.code===CURRENCY_REVIEW;put.run(count++,issue.code,issue.table??null,issue.id==null?null:String(issue.id),isCurrency?currency++:null,isCurrency?null:other++,JSON.stringify(issue));},
    get length(){return count;},get currencyCount(){return currency;},get otherCount(){return other;}};
}
function orderedFingerprint(sourceChecksum,options,totals,db) {
  const hash=crypto.createHash('sha256');let parts=[],bytes=0;
  const write=value=>{parts.push(value);bytes+=value.length;if(bytes>=65536){hash.update(parts.join(''));parts=[];bytes=0;}};
  write('{"source":'+JSON.stringify(sourceChecksum)+',"options":{');let first=true;
  for(const key of Object.keys(options)){
    if(options[key]===undefined || typeof options[key]==='function')continue;
    if(!first)write(',');first=false;write(JSON.stringify(key)+':');
    if(key==='currencyResolutions' && options[key] && typeof options[key]==='object'){
      write('{');let initial=true;for(const row of db.iterate('SELECT key,value_json FROM migration_choice ORDER BY sequence')){if(!initial)write(',');initial=false;write(JSON.stringify(row.key)+':'+row.value_json);}write('}');
    }else write(JSON.stringify(options[key]));
  }
  write('},"totals":'+JSON.stringify(totals)+',"issues":[');first=true;
  for(const row of db.iterate('SELECT detail_json FROM migration_issue ORDER BY sequence')){if(!first)write(',');first=false;write(row.detail_json);}
  write(']}');if(parts.length)hash.update(parts.join(''));return hash.digest('hex');
}
function reviewSummary(db) {
  const row=db.native.prepare('SELECT value_json FROM migration_plan WHERE singleton=1').get();
  if(!row)fail('币种核对扫描尚未完成。');return JSON.parse(row.value_json);
}

// The common engine retains the old conversion/issue order. Only its lists,
// lookup caches and accumulated review evidence live in disposable SQLite.
async function createMoneyMigrationFilePlan(index,sourceDb,options={}) {
  const guard=()=>{options.signal?.throwIfAborted();options.assertCurrent?.();};
  const progress=value=>{guard();options.onProgress?.(value);};
  progress({phase:'checking-legacy-money-format'});
  verifyFileSourceFormat(index,guard);
  const tableNames=[];for(const module of index.keys('/snapshot/modules'))for(const table of index.keys('/snapshot/modules/'+module+'/tables'))tableNames.push(table);
  const state=validation.createValidationTables(sourceDb,{tableNames,workDirectory:options.workDirectory});
  const file=journal.safePath(path.resolve(options.reviewPath));let review,finished=false,retained=false,created=false;
  try{
    review=newReviewDatabase(file,()=>{created=true;});copyChoices(review,options.previousReviewPath);
    const migrationOptions={...(options.migrationOptions || {currencyResolutions:{}})};
    if(migrationOptions.currencyResolutions)writeChoices(review,migrationOptions.currencyResolutions);
    writeChoices(review,options.resolutions,{updates:true});
    applyBulkChoices(review,options.bulkResolutions,guard);
    if(options.previousReviewPath || options.resolutions || options.bulkResolutions)migrationOptions.currencyResolutions ||= {};
    let getChoice=review.native.prepare('SELECT value_json FROM migration_choice WHERE key=?');
    const resolutionProxy=new Proxy({}, {get(_target,key){if(typeof key!=='string')return undefined;const row=getChoice.get(canonicalCurrencyKey(key));return row?JSON.parse(row.value_json):undefined;}});
    const operationOptions={...migrationOptions,currencyResolutions:resolutionProxy};
    const sink=issueSink(review),data=indexedValue(index,'/snapshot/data',guard);
    for(const table of tableNames){const original=state.tables[table];state.tables[table]=new validation.Rows(function*(){let n=0;for(const row of original){guard();if(++n%1000===0)progress({phase:'planning-money-migration',table,rows:n});yield row;}},()=>index.information.counts[table]);}
    const snapshot={version:index.information.snapshotVersion,amountFormatVersion:1,checksum:index.information.snapshotChecksum,data};
    const context=engine.createMoneyMigrationContext(snapshot,state.tables,operationOptions,{issues:sink,currencies:validation.accumulatorMap(state.tables),assertCurrent:guard,onProgress:progress});
    context.verifyReturnCurrencies();
    const metadata=engine.migrationMetadata();
    for(const table of Object.keys(metadata.sqlFields)){
      if(metadata.derivedTables.includes(table))continue;
      let position=0;for(const row of state.tables[table] || [])context.convertTableRow(table,row,position++);
    }
    for(const row of state.tables.historical_repair || [])context.convertHistoryRow(row);
    for(const collection of Object.keys(metadata.collections).filter(key=>!['sampleRecords','inventoryMoves'].includes(key)))for(const row of data[collection] || [])context.convertDataRecord(collection,row);
    for(const collection of ['inventoryMoves','sampleRecords'])for(const row of data[collection] || [])context.convertDataRecord(collection,row);
    context.finalizeReview?.();
    const putResolved=review.native.prepare('INSERT INTO migration_resolved_currency(key,currency_code) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET currency_code=excluded.currency_code');
    for(const [key,value]of context.currencies){guard();if(value)putResolved.run(canonicalCurrencyKey(key),value);}
    const summary={canConvert:sink.length===0,runtimeActivationReady:false,sourceChecksum:snapshot.checksum,
      fingerprint:orderedFingerprint(snapshot.checksum,migrationOptions,context.totals,review),issueCount:sink.length,currencyIssueCount:sink.currencyCount,otherIssueCount:sink.otherCount,
      counts:{...index.information.counts},totals:context.totals,sourceAmountFormatVersion:1,sourceSchemaVersion:17,targetSchemaVersion:19,
      currencyResolutionCount:Number(native.scalar(review,'SELECT COUNT(*) FROM migration_choice',{},0)),
      ...(context.reconciliationSummary?{reconciliation:context.reconciliationSummary()}:{}),
      migrationOptions:Object.fromEntries(Object.entries(migrationOptions).map(([key,value])=>[key,key==='currencyResolutions'?{}:value]))};
    guard();review.native.prepare('INSERT INTO migration_plan(singleton,value_json) VALUES(1,?)').run(JSON.stringify(summary));review.run('COMMIT');
    review.close();review=null;finished=true;
    const result={summary,reviewPath:file,reviewHash:(await files.hashFileChecked(file,{signal:options.signal,onProgress:progress,phase:'hashing-migration-review'})).fileSha256};
    if(options.keepContext){
      const choices=native.openNativeDatabase(file,{readonly:true});getChoice=choices.native.prepare('SELECT value_json FROM migration_choice WHERE key=?');
      retained=true;let closed=false;Object.assign(result,{context,state,data,close(){if(closed)return;closed=true;try{state.close();}finally{choices.close();}}});
    }
    return result;
  }finally{
    if(review){try{review.run('ROLLBACK');}catch{}review.close();}
    if(!retained)state.close();
    if(created&&!finished&&fs.existsSync(file))fs.unlinkSync(file);
  }
}
function normalizeReviewFilter(value={}) {
  if(!value || Array.isArray(value) || typeof value!=='object')fail('核对筛选条件无效。');
  const filter={kind:value.kind||'all',table:canonicalCurrencyTable(value.table||''),status:value.status||'all'};
  if(!['all','currency','conflict'].includes(filter.kind)||!['all','unconfirmed','confirmed'].includes(filter.status)
    ||typeof filter.table!=='string'||!/^\w{0,80}$/.test(filter.table))fail('核对筛选条件无效。');
  return filter;
}
function attachReview(db,file) { db.native.prepare('ATTACH DATABASE ? AS baseline').run(journal.safePath(path.resolve(file))); }
function reviewRowsSql(hasResolved=false) {return `WITH
  baseline_currency AS (SELECT MIN(sequence) sequence,code,${currencyTableSql('table_name')} table_name,record_id,detail_json FROM baseline.migration_issue WHERE code='${CURRENCY_REVIEW}' GROUP BY ${currencyTableSql('table_name')},record_id),
  current_currency AS (SELECT MIN(sequence) sequence,code,${currencyTableSql('table_name')} table_name,record_id,detail_json FROM main.migration_issue WHERE code='${CURRENCY_REVIEW}' GROUP BY ${currencyTableSql('table_name')},record_id),
  currency_records AS (SELECT * FROM baseline_currency UNION ALL SELECT i.* FROM current_currency i WHERE NOT EXISTS(SELECT 1 FROM baseline_currency b WHERE b.table_name=i.table_name AND b.record_id=i.record_id)),
  canonical_choices AS (SELECT ${currencyKeySql('key')} key,MIN(value_json) value_json FROM main.migration_choice GROUP BY ${currencyKeySql('key')}),
  review_rows AS (
    SELECT 0 kind_order,i.sequence,i.code,i.table_name,i.record_id,i.detail_json,c.value_json,
      ${hasResolved?'r.currency_code':'NULL'} resolved_currency,
      CASE WHEN p.record_id IS NOT NULL AND c.key IS NULL THEN 1 ELSE 0 END pending
    FROM currency_records i LEFT JOIN canonical_choices c ON c.key=i.table_name||':'||i.record_id
      LEFT JOIN current_currency p ON p.table_name=i.table_name AND p.record_id=i.record_id
      ${hasResolved?'LEFT JOIN main.migration_resolved_currency r ON r.key=i.table_name||\':\'||i.record_id':''}
    UNION ALL
    SELECT 1,i.sequence,i.code,i.table_name,i.record_id,i.detail_json,NULL,NULL,1 FROM main.migration_issue i WHERE i.code!='${CURRENCY_REVIEW}'
  )`;}
function reviewFilterSql(filter) {
  const clauses=[],params=[];
  if(filter.kind!=='all'){clauses.push('kind_order=?');params.push(filter.kind==='currency'?0:1);}
  if(filter.table){clauses.push('table_name=?');params.push(filter.table);}
  if(filter.status==='confirmed')clauses.push('kind_order=0 AND pending=0');
  if(filter.status==='unconfirmed')clauses.push('pending=1');
  return {where:clauses.length?' WHERE '+clauses.join(' AND '):'',params};
}
function readMoneyReviewPage(currentFile,baselineFile=currentFile,page=1,requestedFilter={}) {
  const current=native.openNativeDatabase(currentFile,{readonly:true});
  try{
    attachReview(current,baselineFile);
    assertChoiceAliases(current);
    const plan=reviewSummary(current),filter=normalizeReviewFilter(requestedFilter),size=50,query=reviewFilterSql(filter),rowsSql=reviewRowsSql(Boolean(native.scalar(current,"SELECT 1 FROM sqlite_master WHERE name='migration_resolved_currency' AND type='table'",{},0)));
    const groups=native.sqlRows(current,rowsSql+` SELECT table_name AS [table],COUNT(*) total,SUM(pending) pending,SUM(1-pending) confirmed FROM review_rows WHERE kind_order=0 GROUP BY table_name ORDER BY table_name`);
    const currencyIssueCount=groups.reduce((sum,row)=>sum+row.total,0),confirmedCount=groups.reduce((sum,row)=>sum+row.confirmed,0);
    const otherIssueCount=Number(native.scalar(current,"SELECT COUNT(*) FROM migration_issue WHERE code!=?",[CURRENCY_REVIEW],0));
    const explicitConfirmedCount=Number(native.scalar(current,rowsSql+' SELECT COUNT(*) FROM review_rows WHERE kind_order=0 AND value_json IS NOT NULL',{},0));
    const summary={currencyIssueCount,otherIssueCount,pendingCurrencyCount:currencyIssueCount-confirmedCount,confirmedCount,explicitConfirmedCount,groups};
    const filteredTotal=Number(native.scalar(current,rowsSql+' SELECT COUNT(*) FROM review_rows'+query.where,query.params,0));
    const pageCount=Math.max(1,Math.ceil(filteredTotal/size));page=Math.max(1,Math.min(pageCount,Math.trunc(Number(page)||1)));
    const rows=native.sqlRows(current,rowsSql+' SELECT * FROM review_rows'+query.where+' ORDER BY kind_order,sequence LIMIT ? OFFSET ?',[...query.params,size,(page-1)*size]);
    const issues=rows.map(row=>{const issue=JSON.parse(row.detail_json);return {...issue,table:row.table_name,issueKey:crypto.createHash('sha256').update(row.detail_json).digest('hex'),
      resolutionKey:row.table_name&&issue.id!=null?canonicalCurrencyKey(row.table_name+':'+issue.id):null,
      resolutionStatus:row.kind_order===1?'conflict':row.pending?'unconfirmed':row.value_json?'confirmed':'inherited',
      selectedCurrency:row.value_json?JSON.parse(row.value_json):row.resolved_currency||''};});
    return {...plan,page,pageCount,filter,filteredTotal,summary,issues};
  }finally{current.close();}
}
function pendingCurrencySelection(currentFile,baselineFile,{table=''}={},visit=()=>{}) {
  normalizeReviewFilter({table});
  const db=native.openNativeDatabase(currentFile,{readonly:true});let count=0;
  try{
    assertChoiceAliases(db);
    const canonicalTable=canonicalCurrencyTable(table),sql=`SELECT ${currencyTableSql('i.table_name')}||':'||i.record_id AS key FROM migration_issue i
      LEFT JOIN (SELECT ${currencyKeySql('key')} key FROM migration_choice GROUP BY ${currencyKeySql('key')}) c ON c.key=${currencyTableSql('i.table_name')}||':'||i.record_id
      WHERE i.code=? AND i.table_name IS NOT NULL AND i.record_id IS NOT NULL
      AND c.key IS NULL
      ${canonicalTable?' AND '+currencyTableSql('i.table_name')+'=?':''} GROUP BY ${currencyTableSql('i.table_name')},i.record_id ORDER BY key`;
    for(const row of db.iterate(sql,canonicalTable?[CURRENCY_REVIEW,canonicalTable]:[CURRENCY_REVIEW])){visit(row.key);count++;}
    return count;
  }finally{db.close();}
}
function assertAllowedResolutions(baselineFile,resolutions) {
  const db=native.openNativeDatabase(baselineFile,{readonly:true});
  try{
    const semantic=db.native.prepare('SELECT 1 FROM migration_issue WHERE code=? AND '+currencyTableSql('table_name')+'=? AND record_id=? LIMIT 1');
    for(const key of Object.keys(normalizedResolutions(resolutions))){const delimiter=key.indexOf(':');if(delimiter<0 || !semantic.get(CURRENCY_REVIEW,key.slice(0,delimiter),key.slice(delimiter+1)))fail('只能确认缺少历史币种证据的记录。');}
  }finally{db.close();}
}
function readCurrencyResolutions(file,limit=2000) {
  const db=native.openNativeDatabase(file,{readonly:true});
  try{const count=Number(native.scalar(db,'SELECT COUNT(*) FROM migration_choice',{},0));return {count,complete:count<=limit,
    values:count<=limit?Object.fromEntries([...db.iterate('SELECT key,value_json FROM migration_choice ORDER BY sequence')].map(row=>[row.key,JSON.parse(row.value_json)])): {}};
  }finally{db.close();}
}
module.exports={indexedValue,verifyFileSourceFormat,createMoneyMigrationFilePlan,readMoneyReviewPage,assertAllowedResolutions,readCurrencyResolutions,normalizeReviewFilter,pendingCurrencySelection,canonicalCurrencyTable,canonicalCurrencyKey,normalizedResolutions};
