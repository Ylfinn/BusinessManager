// Extra legal V1 history, created with the archived application's own API.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),Module=require('node:module');
const data=path.resolve(process.env.BUSINESS_MANAGER_USER_DATA),relative=path.relative(os.tmpdir(),data);
if(!relative.startsWith('business-manager-money-install-')||relative.startsWith('..')||path.isAbsolute(relative))throw Error('Isolated legacy fixture required');
const load=Module._load;Module._load=function(name,...args){return name==='electron'?{app:{getPath:()=>data}}:load.call(this,name,...args);};
(async()=>{
 const store=require(path.join(process.env.BUSINESS_MANAGER_UPDATE_SOURCE_APP,'resources/app.asar/src/store.js'));
 const state=await store.loadState(),order=state.orders.find(row=>row.customer==='Upgrade customer');
 await store.mutateActionInDatabase('desktop-return-save',{sourceOrderNo:order.orderNo,customer:order.customer,
   items:[{goodsId:order.items[0].goodsId,sourceOrderLineId:order.items[0].lineId,quantity:1,unitPrice:1000,size:'8',color:'NATURE'}],actor:'admin',actorId:1});
 const opening=await store.mutateActionInDatabase('desktop-customer-save',{name:'Legacy opening customer',salesRep:'Upgrade rep',returnBalance:3000,commissionBalance:0,actor:'admin',actorId:1});
 // This archived customer form does not write an opening balance. Provision
 // that separate historical fixture through its supported complete-backup
 // import API, maintaining the original backup checksums and both views.
 let saved=await store.loadState();const customer=saved.customers.find(row=>row.name==='Legacy opening customer');
 if(customer?.returnBalance!==3000){
   const backup=await store.queryBusinessBackupSnapshot(),snapshot=backup.snapshot;
   const row=snapshot.modules.business.tables.customer.find(row=>row.id===customer.id);row.return_balance=3000;row.payload_json=JSON.stringify({...JSON.parse(row.payload_json),returnBalance:3000});
   snapshot.data.customers.find(row=>row.id===customer.id).returnBalance=3000;
   const {checksum}=require(path.join(process.env.BUSINESS_MANAGER_UPDATE_SOURCE_APP,'resources/app.asar/src/store/business-backup.js'));
   for(const module of Object.values(snapshot.modules)){module.counts=Object.fromEntries(Object.entries(module.tables).map(([name,rows])=>[name,rows.length]));module.checksum=checksum(module.tables);}
   const {checksum:previous,...content}=snapshot;snapshot.checksum=checksum(content);
   await store.importStateAndAiSnapshot(snapshot.data,snapshot.ai,null,snapshot);saved=await store.loadState();
 }
 if(saved.returns.length!==1||saved.customers.find(row=>row.name==='Legacy opening customer')?.returnBalance!==3000)throw Error('Archived API did not retain the historical fixture');
 const tables=(await store.queryBusinessBackupSnapshot()).snapshot.modules.business.tables;
 const returned=tables.return_order.find(row=>row.return_no===saved.returns[0].returnNo),lines=tables.return_order_item.filter(row=>row.return_id===returned.id);
 const originalGoods=tables.goods.filter(row=>lines.some(line=>line.goods_id===row.id));
 const returnedCustomer=tables.customer.find(row=>row.id===saved.customers.find(row=>row.name==='Upgrade customer').id);
 const assert=require('node:assert/strict');
 assert.equal(returned.deduction_amount,1000);assert.equal(returned.quantity,1);assert.equal(returned.commission_reversal,0);assert.equal(returned.commission_recovery,0);
 assert.equal(returnedCustomer.return_balance,1000);assert.equal(lines.length,1);assert.equal(lines[0].unit_price,1000);assert.equal(lines[0].amount,1000);assert.equal(lines[0].quantity,1);
 assert.equal(originalGoods.length,1);assert.equal(originalGoods[0].stock,9,'10 opening units - 2 sold + 1 returned');
 const sourceEvidence={returned:{id:returned.id,quantity:returned.quantity,deductionAmount:returned.deduction_amount,commissionReversal:returned.commission_reversal,commissionRecovery:returned.commission_recovery},
   returnCustomerBalance:returnedCustomer.return_balance,lines:lines.map(row=>({id:row.id,lineIndex:row.line_index,goodsId:row.goods_id,sourceOrderLineId:row.source_order_line_id,quantity:row.quantity,unitPrice:row.unit_price,amount:row.amount})),
   goods:originalGoods.map(row=>({id:row.id,stock:row.stock,price:row.price}))};
 fs.writeFileSync(path.join(data,'archived-return-history.json'),JSON.stringify({returnNo:saved.returns[0].returnNo,returnCustomerId:returnedCustomer.id,openingCustomerId:customer.id,openingMajor:3000,openingProvision:'archived complete-backup import API; synthetic historical opening',sourceEvidence},null,2));
 console.log('ARCHIVED_LEGAL_RETURN_HISTORY_READY');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
