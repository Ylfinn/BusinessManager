'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const repo=fs.existsSync(path.join(__dirname,'../src/store.js'))?path.resolve(__dirname,'..'):path.resolve(__dirname,'../../..');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require(path.join(repo,'vendor/test-runner/node_modules/electron')),[__filename,'--native'],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:'inherit',windowsHide:true});process.exit(r.status??1);}
const hash=p=>crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const reviewed=['src/store/return-accounts.js','src/store/money-migration.js','src/store.js'];
const sourceHashes=Object.fromEntries(reviewed.map(p=>[p,hash(path.join(repo,p))]));
const {checksum}=require(path.join(repo,'src/store/business-backup'));
function sign(s){for(const m of Object.values(s.modules)){m.counts=Object.fromEntries(Object.entries(m.tables).map(([t,r])=>[t,r.length]));m.checksum=checksum(m.tables);}const{checksum:old,...body}=s;s.checksum=checksum(body);}
const names=['v1_usd','valid','xof','usd','missing','bad_code','format0','format1','payload','payload_format','payload_missing_fmt','stale','confirm_payload'];
const financialTables=['customer','customer_return_account','customer_return_account_state','sales_order','order_payment','return_order','return_order_item','goods','stock_history','finance_account','finance_transaction','business_no_counter','customer_commission_ledger','customer_commission_account','audit_log'];
let f;const ids={},checks=[];
(async()=>{
 f=await require(path.join(repo,'scripts/fixtures/money-v2-runtime.cjs')).createMoneyV2RuntimeFixture({currency:'NGN',native,beforeMigration:async store=>{
  await store.mutateActionInDatabase('desktop-sales-rep-save',{name:'Independent history rep',baseSalary:0,commissionRate:0,actor:'admin'});
  for(const name of names)ids[name]=(await store.mutateActionInDatabase('desktop-customer-save',{name:'Independent '+name,salesRep:'Independent history rep',actor:'admin'})).id;
  const b=await store.queryBusinessBackupSnapshot(),t=b.snapshot.modules.business.tables;
  for(const id of Object.values(ids)){const row=t.customer.find(r=>r.id===id),p=JSON.parse(row.payload_json);row.return_balance=3000;p.returnBalance=3000;delete p.returnOpeningCurrencyCode;row.payload_json=JSON.stringify(p);const shown=b.snapshot.data.customers.find(r=>r.id===id);shown.returnBalance=3000;delete shown.returnOpeningCurrencyCode;}
  t.customer_return_account=t.customer_return_account.filter(r=>!Object.values(ids).includes(r.customer_id));
  t.customer_return_account_state=t.customer_return_account_state.filter(r=>!Object.values(ids).includes(r.customer_id));sign(b.snapshot);
  await store.importStateAndAiSnapshot(b.snapshot.data,b.snapshot.ai,null,b.snapshot);
  const request=(a,p)=>store.mutateHistoryRepairInDatabase(a,{...p,historyRepairAuthorized:true,actor:'admin',actorId:1});
  const p=await request('desktop-history-repair-preview',{issueKey:'return-currency:'+ids.v1_usd,openingCurrencyCode:'USD'});assert(p.canApply);assert.equal(p.proposal.openingAmount,3000);
  await request('desktop-history-repair-confirm',{previewId:p.previewId,evidenceHash:p.evidenceHash,confirmAmounts:true});
  const original=await store.queryBusinessBackupSnapshot(),account=original.snapshot.modules.business.tables.customer_return_account.find(r=>r.customer_id===ids.v1_usd&&r.currency_code==='USD');
  assert.equal(account.available_balance,3000);assert.equal(account.amount_format_version,1);checks.push({case:'V1 unlabelled opening can still be explicitly assigned USD',passed:true});
  return {currencyResolutions:Object.fromEntries(Object.values(ids).map(id=>['customer:'+id,'NGN']))};
 }});
 const repair=(a,p)=>f.store.mutateHistoryRepairInDatabase(a,{...p,historyRepairAuthorized:true,actor:'admin',actorId:1});
 const financial=()=>Object.fromEntries(financialTables.map(t=>[t,f.readTable(t)]));
 const edit=(name,sql,params={})=>{const db=new f.SQL.Database(fs.readFileSync(f.file));try{db.run(sql,{$id:ids[name],...params});fs.writeFileSync(f.file,Buffer.from(db.export()));}finally{db.close();}};
 const beforeNoAuth=financial();await assert.rejects(f.store.mutateHistoryRepairInDatabase('desktop-history-repair-preview',{issueKey:'return-currency:'+ids.valid,openingCurrencyCode:'NGN'}),{code:'FORBIDDEN'});assert.deepEqual(financial(),beforeNoAuth);checks.push({case:'unauthorized preview rejected without financial writes',passed:true});
 for(const [name,selected,mutate]of [
  ['xof','XOF',null],['usd','USD',null],
  ['missing','NGN',()=>edit('missing','UPDATE customer SET money_currency_code=NULL WHERE id=$id')],
  ['bad_code','NGN',()=>edit('bad_code',"UPDATE customer SET money_currency_code='ZZZ' WHERE id=$id")],
  ['format0','NGN',()=>edit('format0','UPDATE customer SET amount_format_version=0 WHERE id=$id')],
  ['format1','NGN',()=>edit('format1','UPDATE customer SET amount_format_version=1 WHERE id=$id')],
  ['payload','NGN',()=>edit('payload',"UPDATE customer SET payload_json=json_set(payload_json,'$.currencyCode','USD') WHERE id=$id")],
  ['payload_format','NGN',()=>edit('payload_format',"UPDATE customer SET payload_json=json_set(payload_json,'$.amountFormatVersion',1) WHERE id=$id")]
 ]){
  mutate?.();const before=financial(),preview=await repair('desktop-history-repair-preview',{issueKey:'return-currency:'+ids[name],openingCurrencyCode:selected});assert.equal(preview.canApply,false,name);assert.equal(preview.proposal,null);
  await assert.rejects(repair('desktop-history-repair-confirm',{previewId:preview.previewId,evidenceHash:preview.evidenceHash,confirmAmounts:true}),e=>e.status===409);
  assert.deepEqual(financial(),before,name+' denial cannot leave financial/audit writes');
  checks.push({case:name,selected,passed:true,reason:preview.reason,financialUnchanged:true});
 }
 // Restore intentionally damaged metadata before validating an unrelated legal action.
 for(const name of ['missing','bad_code','format0','format1','payload','payload_format'])edit(name,"UPDATE customer SET money_currency_code='NGN',amount_format_version=2,payload_json=json_set(payload_json,'$.currencyCode','NGN','$.amountFormatVersion',2) WHERE id=$id");
 const stale=await repair('desktop-history-repair-preview',{issueKey:'return-currency:'+ids.stale,openingCurrencyCode:'NGN'});assert(stale.canApply);
 edit('stale',"UPDATE customer SET money_currency_code='USD',payload_json=json_set(payload_json,'$.currencyCode','USD') WHERE id=$id");
 const afterTamper=financial();await assert.rejects(repair('desktop-history-repair-confirm',{previewId:stale.previewId,evidenceHash:stale.evidenceHash,confirmAmounts:true}),e=>e.status===409);assert.deepEqual(financial(),afterTamper);checks.push({case:'metadata changes after preview rejected even without revision bump',passed:true,financialUnchanged:true});
 edit('stale',"UPDATE customer SET money_currency_code='NGN',payload_json=json_set(payload_json,'$.currencyCode','NGN') WHERE id=$id");
 edit('payload_missing_fmt',"UPDATE customer SET payload_json=json_remove(payload_json,'$.amountFormatVersion') WHERE id=$id");
 for(const name of ['valid','confirm_payload','payload_missing_fmt']){
  const preview=await repair('desktop-history-repair-preview',{issueKey:'return-currency:'+ids[name],openingCurrencyCode:'NGN'});assert(preview.canApply);assert.equal(preview.proposal.openingAmount,300000);assert.match(preview.reason,/3000\.00/);
  const before=financial();await assert.rejects(repair('desktop-history-repair-confirm',{previewId:preview.previewId,evidenceHash:preview.evidenceHash}),e=>e.status===409);assert.deepEqual(financial(),before);
  const result=await repair('desktop-history-repair-confirm',{previewId:preview.previewId,evidenceHash:preview.evidenceHash,confirmAmounts:true,...(name==='confirm_payload'?{openingCurrencyCode:'XOF'}:{})});assert(fs.existsSync(result.backupPath));
  const accounts=f.readTable('customer_return_account').filter(r=>r.customer_id===ids[name]);assert.equal(accounts.length,1);assert.equal(accounts[0].currency_code,'NGN');assert.equal(accounts[0].available_balance,300000);assert.equal(accounts[0].amount_format_version,2);
  const once=financial(),retry=await repair('desktop-history-repair-confirm',{previewId:preview.previewId,evidenceHash:preview.evidenceHash,confirmAmounts:true});assert.equal(retry.alreadyApplied,true);assert.deepEqual(financial(),once);
  checks.push({case:name,passed:true,major:'3000.00',currency:'NGN',backupExists:true,idempotent:true});
 }
 const sameRuntime=reviewed.every(p=>sourceHashes[p]===hash(path.join(repo,p)));assert(sameRuntime,'Runtime changed during independent regression');
 const evidence={passed:true,engine:native?'native':'sqljs',root:f.root,checks,sourceHashes,scope:'Synthetic V1 complete-backup provision -> explicit NGN migration -> real shared history preview/confirm actions. No installer, IPC mock, live ledger, or registry.'};
 const target=path.join(fs.existsSync(path.join(__dirname,'../src/store.js'))?f.root:__dirname,'independent-opening-currency-final-'+(native?'native':'sqljs')+'.json');fs.writeFileSync(target,JSON.stringify(evidence,null,2));console.log('INDEPENDENT_OPENING_CURRENCY_REGRESSION_PASS',checks.length,target);
})().catch(error=>{const file=path.join(fs.existsSync(path.join(__dirname,'../src/store.js'))?(f?.root||require('node:os').tmpdir()):__dirname,'independent-opening-currency-final-'+(native?'native':'sqljs')+'-failure.json');fs.writeFileSync(file,JSON.stringify({passed:false,root:f?.root,checks,error:error.stack,sourceHashes},null,2));console.error(error.stack);process.exitCode=1});
