'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const backup=require('../src/store/business-backup'),native=require('../src/store/backup-native'),stream=require('../src/store/backup-stream');
const person=require('../src/shared/person-name'),money=require('../src/shared/money');
function productionNormalizer(){
  const code=fs.readFileSync(path.resolve(__dirname,'../src/store.js'),'utf8');
  const source=(name,next)=>{const start=code.indexOf('function '+name+'('),end=code.indexOf(next,start);assert(start>=0&&end>start);return code.slice(start,end).trim();};
  return new Function('normalizeLegacyPersonNameInPlace','normalizeMoneyState','strictFiniteNumber','roundMoney',
    '"use strict";\n'+source('text','function normalizedCurrencySymbol(')+'\n'+source('number','const ALLOWED_TABLES')+'\nreturn ('+source('normalizeStateForSchemaV3','function migrationMoneyTotals(')+');')(
      person.normalizeLegacyPersonNameInPlace,money.normalizeMoneyState,money.strictFiniteNumber,money.roundMoney);
}
(async()=>{
  let original,sourcePath;
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',beforeMigration:async store=>{
    original=await store.queryBusinessBackupSnapshot();sourcePath=path.join(path.dirname(store.getSqliteStorePath()),'legacy-verify-source.sqlite');
    await native.copyDatabaseConsistent(store.getSqliteStorePath(),sourcePath);return {};
  }});
  const db=native.openNativeDatabase(sourcePath),legacyName=person.legacyPersonName();let file;
  const raw=structuredClone(original.snapshot.data);raw.settings.validationNote=legacyName+' 的设置';
  const company=raw.configs.find(row=>row.code==='company_name');company.value=legacyName+' 的公司';
  const normalized=productionNormalizer()(structuredClone(raw),{preserveExistingMoney:true});
  assert.notEqual(normalized.settings.validationNote,raw.settings.validationNote);
  const expected=()=>({...normalized,...Object.fromEntries(require('../src/store/relational-array-sources').map(([key])=>[key,stream.arraySource(function*(){yield* normalized[key];})]))});
  try{
    db.run("UPDATE app_meta SET value=? WHERE key='settings_json'",[JSON.stringify(raw.settings)]);
    db.run('UPDATE system_config SET value=?,payload_json=? WHERE id=?',[company.value,JSON.stringify(company),company.id]);
    file=await backup.captureSnapshotFile({db,outputPath:path.join(f.root,'normalized-v1.json'),dataSource:normalized,aiAsOf:original.snapshot.aiAsOf});
  }finally{db.close();}
  const read=native.openNativeDatabase(sourcePath,{readonly:true}),index=await backup.openSnapshotFile(file.path,{workDirectory:f.root});
  try{
    await assert.rejects(backup.verifySnapshotFile(index,read,{workDirectory:f.root}),{code:'BACKUP_LEGACY_NORMALIZATION_REQUIRED'});
    await assert.rejects(backup.verifySnapshotFile(index,read,{workDirectory:f.root,expectedDataSource:()=>null}),{code:'BACKUP_LEGACY_NORMALIZATION_REQUIRED'});
    assert.equal((await backup.verifySnapshotFile(index,read,{workDirectory:f.root,normalizedData:expected()})).requiresRelationalValidation,false);
    assert.equal((await backup.verifySnapshotFile(index,read,{workDirectory:f.root,expectedDataSource:context=>{assert.equal(context.db,read);return expected();}})).validation,'relational-and-financial');
    await assert.rejects(backup.verifySnapshotFile(index,read,{workDirectory:f.root,normalizedData:{...expected(),settings:{...normalized.settings,validationNote:'forged'}}}),/规范化预览/);
    const forged={...expected(),configs:stream.arraySource(function*(){for(const row of normalized.configs)yield row.code==='company_name'?{...row,value:'forged'}:row;})};
    await assert.rejects(backup.verifySnapshotFile(index,read,{workDirectory:f.root,normalizedData:forged}),/预览内容/);
  }finally{index.close({remove:true});read.close();}
  const changed=native.openNativeDatabase(sourcePath);
  try{changed.run('UPDATE system_config SET value=? WHERE id=?',['changed raw row',company.id]);}finally{changed.close();}
  const modified=native.openNativeDatabase(sourcePath,{readonly:true}),again=await backup.openSnapshotFile(file.path,{workDirectory:f.root});
  try{await assert.rejects(backup.verifySnapshotFile(again,modified,{workDirectory:f.root,normalizedData:expected()}),/关系表内容不一致/);}
  finally{again.close({remove:true});modified.close();}
  console.log('BACKUP_LEGACY_VALIDATION_TEST_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
