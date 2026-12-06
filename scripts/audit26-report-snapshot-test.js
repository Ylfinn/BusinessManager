const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
(async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native});
  const s=f.store,act=(a,p)=>s.mutateActionInDatabase(a,{...p,actor:'admin',actorId:1});
  const category=await act('desktop-goods-category-save',{name:'Snapshot'});
  const goods=[];
  for(const [name,size] of [['A','8'],['B','10']])goods.push(await act('desktop-goods-save',{categoryId:category.id,name,size,color:'NATURE',originalPrice:'12.34',stock:1}));
  let allowed=true;
  const reader=await s.createReportReadSnapshot({assertCurrent(){if(!allowed)throw Object.assign(Error('changed session'),{code:'TEST_SESSION_CHANGED'});}});
  try {
    const first=await reader.query('list',{module:'goodsManage',page:1,pageSize:1});assert.equal(first.total,2);assert.equal(first.rows[0].price,1234);
    await act('desktop-goods-save',{id:goods[1].id,categoryId:category.id,name:'B',size:'10',color:'NATURE',originalPrice:'20.00',stock:1});
    const second=await reader.query('list',{module:'goodsManage',page:2,pageSize:1});assert.equal(second.total,2);assert.equal(second.rows[0].price,1234,'same record count cannot hide a concurrent price change across report pages');
    const live=await s.queryDatabaseList({module:'goodsManage',page:2,pageSize:1});assert.equal(live.rows[0].price,2000);
    allowed=false;await assert.rejects(reader.query('list',{module:'goodsManage'}),{code:'TEST_SESSION_CHANGED'});
  } finally {reader.dispose();}
  assert.equal(fs.readdirSync(path.join(f.root,'.report-snapshots')).length,0);
  console.log('AUDIT26_REPORT_SNAPSHOT_PASS '+(native?'native':'sqljs')+' '+f.root);
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
