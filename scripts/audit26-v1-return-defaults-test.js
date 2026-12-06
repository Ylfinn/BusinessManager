'use strict';
const assert=require('node:assert/strict'),{checksum}=require('../src/store/business-backup'),{planMoneyMigration}=require('../src/store/money-migration');
function sign(backup){for(const module of Object.values(backup.snapshot.modules)){module.counts=Object.fromEntries(Object.entries(module.tables).map(([table,rows])=>[table,rows.length]));module.checksum=checksum(module.tables);}const{checksum:old,...value}=backup.snapshot;backup.snapshot.checksum=checksum(value);return backup;}
function fixture(currency='NGN'){
 const record={id:1,returnNo:'RT-legacy-zero',currencyCode:currency,quantity:1,deductionAmount:1000,items:[]};
 const tables={system_config:[{id:1,code:'currency_code',value:currency}],return_order:[{id:1,return_no:record.returnNo,deduction_amount:1000,commission_reversal:0,commission_recovery:0,payload_json:JSON.stringify(record)}],return_order_item:[]};
 return sign({schemaVersion:8,snapshot:{version:2,amountFormatVersion:1,data:{configs:[{code:'currency_code',value:currency}],returns:[record]},modules:{business:{version:1,tables}},meta:{}}});
}
const checks=[];
for(const currency of ['NGN','USD','XOF']){
 const original=fixture(currency),before=JSON.stringify(original),result=planMoneyMigration(original);
 assert.equal(result.canConvert,true,JSON.stringify(result.issues));assert.equal(JSON.stringify(original),before);
 const row=result.proposedBackup.snapshot.modules.business.tables.return_order[0];
 assert.equal(row.deduction_amount,currency==='XOF'?1000:100000);assert.equal(row.commission_reversal,0);assert.equal(row.commission_recovery,0);
 checks.push(currency+' omitted optional zeros accepted without changing the source');
}
for(const field of ['commissionReversal','commissionRecovery']){
 const column=field.replace(/[A-Z]/g,c=>'_'+c.toLowerCase());
 for(const mode of ['nonzero-sql','explicit-payload','explicit-presentation']){
  const b=fixture(),row=b.snapshot.modules.business.tables.return_order[0];
  if(mode==='nonzero-sql')row[column]=100;
  if(mode==='explicit-payload'){const saved=JSON.parse(row.payload_json);saved[field]=0;row.payload_json=JSON.stringify(saved);}
  if(mode==='explicit-presentation')b.snapshot.data.returns[0][field]=100;
  const result=planMoneyMigration(sign(b));assert.equal(result.canConvert,false);
  assert(result.issues.some(issue=>issue.code==='MONEY_PRESENTATION_SNAPSHOT_CONFLICT'&&issue.location==='.'+field));
  checks.push(field+' '+mode+' still rejected');
 }
}
const missingPrincipal=fixture();delete missingPrincipal.snapshot.data.returns[0].deductionAmount;assert.equal(planMoneyMigration(sign(missingPrincipal)).canConvert,false);
const unknown=fixture();unknown.snapshot.data.returns[0].unknownAmount=0;assert(planMoneyMigration(sign(unknown)).issues.some(issue=>issue.code==='MONEY_FIELD_REVIEW_REQUIRED'));
const mixed=fixture();mixed.snapshot.data.returns[0].amountFormatVersion=2;assert.throws(()=>planMoneyMigration(sign(mixed)),{code:'MONEY_MIGRATION_SOURCE_VERSION'});
console.log('AUDIT26_V1_RETURN_DEFAULTS_PASS '+JSON.stringify({checks:checks.length+3,sourceUnchanged:true,nonzeroAndUnknownStillRejected:true}));
