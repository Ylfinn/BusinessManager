'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const native=require('../src/store/backup-native'),validation=require('../src/store/backup-validation-store');
if(process.argv.includes('--native')&&!process.versions.electron) {
  const run=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,'--native'],{
    env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'
  });process.exit(run.status??1);
}
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-accumulators-')),db=native.openNativeDatabase(path.join(root,'source.sqlite'));
const context=validation.createValidationTables(db,{tableNames:[],workDirectory:root});
try{
  const expected=new Map(),disk=validation.accumulatorMap(context.tables);
  const values=[
    ['amounts',new Map([['USD',12345678901234567890n],['NGN',-1n]])],
    ['currencies',new Set(['USD','NGN'])],['missing-value',undefined],
    [17,{nested:[1n,new Map([['x',new Set([1,2])]])]}]
  ];
  for(const [key,value] of values){expected.set(key,value);disk.set(key,value);}
  for(const [key,value] of expected){assert(disk.has(key));assert.deepEqual(disk.get(key),value);}
  const changed=disk.get('amounts');changed.set('XOF',3n);disk.set('amounts',changed);expected.set('amounts',changed);
  assert.deepEqual([...disk], [...expected]);assert.equal(disk.delete('currencies'),expected.delete('currencies'));
  for(let n=0;n<1000;n++){const value={n,minor:BigInt(n)};disk.set('key-'+n,value);expected.set('key-'+n,value);}
  assert(disk.cache.size<=256);assert(disk.cacheBytes<=4*1024*1024);assert.deepEqual([...disk],[...expected]);
  assert(!disk.has('absent'));assert.equal(disk.get('absent'),undefined);
  const other=validation.accumulatorMap(context.tables);
  for(const [key,value] of disk)other.set(key,value);
  assert.deepEqual([...other],[...expected],'Reading one accumulator may write another on the native scratch connection.');
  const duringIteration=map=>{
    map.set('first',1);map.set('last',2);const iterator=map.entries(),seen=[iterator.next().value,iterator.next().value];
    map.delete('last');map.set('appended',3);seen.push(iterator.next().value);assert(iterator.next().done);return seen;
  };
  assert.deepEqual(duringIteration(validation.accumulatorMap(context.tables)),duringIteration(new Map()),'Deleted last positions must not be reused while a Map iterator is live.');
  console.log('BACKUP_DISK_ACCUMULATOR_TEST_PASS');
}finally{context.close();db.close();}
