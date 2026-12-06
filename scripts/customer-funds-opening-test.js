const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
(async()=>{
 const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native}),s=f.store;
 const action=(name,payload)=>s.mutateActionInDatabase(name,{...payload,actor:'admin',actorId:1});
 await action('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0});
 const customer=await action('desktop-customer-save',{name:'Opening buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
 await s.mutateFinanceInDatabase('desktop-finance-account-save',{name:'Bank',currency:'NGN',accountType:'cash',openingBalance:'0',openingDate:'2026-01-01',actorId:1});
 await s.mutateFinanceInDatabase('desktop-finance-link-toggle',{enabled:1,actorId:1});
 const request=(id,extra={})=>({actorId:1,customerId:customer.id,requestId:id,ledgerGeneration:f.readTable('app_meta').find(row=>row.key==='ledger_generation').value,
   expectedLedgerRevision:f.readTable('dashboard_revision')[0].revision,sourceKind:'prepayment',amount:'12050',evidence:'管理员核对的旧预收对账单',receivedAt:'2026-01-01T00:00:00.000Z',...extra});
 const mutate=(payload,options)=>s.mutateCustomerFundsInDatabase('desktop-customer-funds-opening',payload,options);
 const initial=request('opening-1'),beforeRevision=initial.expectedLedgerRevision;
 await assert.rejects(mutate(initial),{code:'CUSTOMER_FUNDS_OPENING_REVIEW_REQUIRED'});
 const preview=await mutate(initial,{preview:true});
 assert.equal(preview.bankChanged,false);assert.equal(preview.openingAmountMinor,1205000);
 assert.equal(f.readTable('customer_fund_source').length,0);assert.equal(f.readTable('dashboard_revision')[0].revision,beforeRevision);
 const confirmed={...initial,confirmed:true,evidenceFingerprint:preview.evidenceFingerprint};
 const backupDirectory=path.join(path.dirname(f.file),'backups','customer-funds'),originalRead=fs.readFileSync;
 let result;
 try {
   if(native)fs.readFileSync=function(file,...args){
     if(typeof file==='string' && path.dirname(path.resolve(file))===backupDirectory && file.endsWith('.sqlite')) {
       throw Object.assign(new Error('Customer opening must hash its backup with bounded streaming reads'),{code:'FULL_BACKUP_READ_FORBIDDEN'});
     }
     return originalRead.call(this,file,...args);
   };
   result=await mutate(confirmed);
 } finally {fs.readFileSync=originalRead;}
 assert.equal(result.openingAmountMinor,1205000);
 assert.equal(f.readTable('finance_transaction').length,0,'carryover must not book a second bank receipt');
 assert.equal(f.readTable('customer_receipt').length,0);
 assert.equal(f.readTable('customer_fund_source')[0].available_minor,1205000);
 const backupDir=path.join(f.root,'data','backups','customer-funds');
 const actualBackupDir=fs.existsSync(backupDir)?backupDir:path.join(path.dirname(f.file),'backups','customer-funds');
 const backups=fs.readdirSync(actualBackupDir).filter(name=>name.endsWith('.sqlite'));
 assert.equal(backups.length,1,'a verified backup precedes the opening');
 assert.equal(f.readTable('customer_fund_opening')[0].backup_hash,
   require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(actualBackupDir,backups[0]))).digest('hex'),
   'the opening evidence stores the hash of the complete pre-action database');
 const oldDb=new f.SQL.Database(fs.readFileSync(path.join(actualBackupDir,backups[0])));
 try{assert.equal(f.rows(oldDb,'SELECT COUNT(*) AS count FROM customer_fund_source')[0].count,0);}finally{oldDb.close();}
 const replay=await mutate(confirmed);assert.equal(replay.replayed,true);assert.equal(f.readTable('customer_fund_source').length,1);
 assert.equal(fs.readdirSync(actualBackupDir).filter(name=>name.endsWith('.sqlite')).length,1,'replay does not create redundant safety backups');
 const category=await action('desktop-goods-category-save',{name:'Return evidence'});
 const goods=await action('desktop-goods-save',{categoryId:category.id,name:'Item',size:'8',color:'NATURE',originalPrice:'1000',stock:10});
 await action('desktop-return-save',{customer:'Opening buyer',unlinkedReturn:true,priceOverrideReason:'Confirmed original return receipt',items:[{goodsId:goods.id,quantity:1,unitPrice:'1000',size:'8',color:'NATURE'}]});
 const carry=request('return-opening',{sourceKind:'return_credit',amount:'500',refundable:true,evidence:'旧退货单和原实际收款凭证已经核对'});
 const quoted=await mutate(carry,{preview:true});await mutate({...carry,confirmed:true,evidenceFingerprint:quoted.evidenceFingerprint});
 assert.equal(f.readTable('customer_return_account')[0].available_balance,100000,'tracking an existing balance must not duplicate it');
 assert.equal(f.readTable('customer_fund_source').filter(row=>row.source_kind==='return_credit')[0].available_minor,50000);
 await assert.rejects(mutate(request('excess',{sourceKind:'return_credit',amount:'600'}),{preview:true}),{code:'CUSTOMER_FUNDS_OPENING_EXCESS'});
 const backup=await s.queryBusinessBackupSnapshot();await s.importStateAndAiSnapshot(null,null,null,backup.snapshot);
 assert.equal(f.readTable('customer_fund_opening').length,2);assert.equal(f.readTable('finance_transaction').length,0);
 await require('./fixtures/backup-integrity.cjs').rejectsResignedBackup(s,backup.snapshot,(_snapshot,tables)=>{
   const opening=tables.customer_fund_opening.find(row=>row.source_kind==='prepayment');
   opening.amount_minor+=10000;
   const source=tables.customer_fund_source.find(row=>row.id===opening.source_id);source.amount_minor+=10000;source.available_minor+=10000;
   tables.customer_fund_movement.find(row=>row.source_id===source.id && row.movement_kind==='create').available_delta+=10000;
 },/期初金额与已确认方案/);
 console.log('CUSTOMER_FUNDS_OPENING_PASS',native?'native':'sqljs',f.root);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
