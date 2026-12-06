const assert=require('node:assert/strict');
const wire=require('../src/shared/money-wire');
const input={currencyCode:null,rows:[{currencyCode:'USD',orderAmount:1234,quantity:3,id:7,items:[{unitPrice:411,amount:1234}]},
  {currencyCode:'XOF',orderAmount:1234,quantity:4,id:8}],summary:{orderAmount:null}};
const original=JSON.stringify(input);
const encoded=wire.envelope(input,'NGN');
assert.equal(encoded.rows[0].orderAmount,'12.34');assert.equal(encoded.rows[1].orderAmount,'1234');
assert.equal(encoded.rows[0].items[0].unitPrice,'4.11');assert.equal(encoded.rows[0].quantity,3);assert.equal(encoded.rows[0].id,7);
const decoded=wire.transform(encoded,{direction:'decode',currencyCode:'NGN'});
assert.equal(decoded.rows[0].orderAmount,1234);assert.equal(decoded.rows[1].orderAmount,1234);
assert.equal(JSON.stringify(input),original);
assert.throws(()=>wire.envelope(Promise.resolve({}),'USD'));
assert.throws(()=>wire.envelope({currencyCode:null,amount:100},'USD'),{code:'MONEY_WIRE_CURRENCY_REQUIRED'});
assert.throws(()=>wire.transform({amount:'12.345'},{direction:'decode',currencyCode:'USD'}));
assert.deepEqual(wire.transform({amount:1234,quantity:2},{currencyCode:'USD',input:true}),{amount:'12.34',quantity:2});
assert.deepEqual(wire.transform({amount:'12.34',quantity:2},{currencyCode:'USD',input:true}),{amount:'12.34',quantity:2});
assert.equal(wire.envelope({currencyCode:'USD',amount:-1234},'NGN').amount,'-12.34');
assert.deepEqual(wire.transform({amount:1234,targetAmount:2000,feeAmount:50},{currencyCode:'USD',input:true,
  fieldCurrency:field=>field==='targetAmount'?'XOF':null}),{amount:'12.34',targetAmount:'2000',feeAmount:'0.50'});
const balances={balancesByCurrency:{USD:1234,XOF:2000},balancesByAccountType:{bank:{USD:1234},cash:{XOF:2000}}};
const encodedBalances=wire.envelope(balances,'NGN');
assert.deepEqual(encodedBalances.balancesByCurrency,{USD:'12.34',XOF:'2000'});
assert.deepEqual(wire.transform(encodedBalances,{direction:'decode'}).balancesByAccountType,balances.balancesByAccountType);
const pairs={currencyCode:null,balances:[['NGN',300000],['XOF',100],['USD',-1234]]};
assert.deepEqual(wire.envelope(pairs,'NGN').balances,[['NGN','3000.00'],['XOF','100'],['USD','-12.34']]);
assert.deepEqual(wire.transform(wire.envelope(pairs,'NGN'),{direction:'decode'}).balances,pairs.balances);
const history=require('../src/store/history-money');
const oldResult={
  before:{reversedAmount:100},after:{reversedAmount:0},balances:[['XOF',100]],
  customers:[{id:1,returnBalance:999}],auditRows:[{id:1}],
  __statePatch:{upsert:{customers:[{id:1}]}},setup:{status:'historical'},
  reversal:{__statePatch:{upsert:{orders:[{id:2}]}}},
  entries:[{result:{customers:[{id:9}],__statePatch:{}}}]
};
const originalRecord={source_amount_format_version:1,proposal_json:JSON.stringify({currencyCode:'XOF'}),result_json:JSON.stringify(oldResult),evidence_json:'{"original":true}',evidence_hash:'unchanged'};
const replay=history.historicalAppliedResultView(originalRecord,2);
assert.equal(wire.envelope(replay,'NGN').before.reversedAmount,'100');
assert.deepEqual(wire.envelope(replay,'NGN').balances,[['XOF','100']]);
for(const key of ['__statePatch','customers','auditRows','setup'])assert.equal(replay[key],undefined);
assert.equal(replay.reversal.__statePatch,undefined);assert.equal(replay.entries[0].result.__statePatch,undefined);assert.equal(replay.entries[0].result.customers,undefined);
assert.deepEqual(JSON.parse(originalRecord.result_json),oldResult);
assert.deepEqual(history.historicalRepairRecordView(originalRecord,1).evidence,{original:true});
const money=require('../src/shared/money');
assert.equal(money.scaleMinorAmount(1005,'0.1'),101);
assert.equal(money.scaleMinorAmount(-1005,'0.1'),-101);
assert.equal(money.scaleMinorAmount(1234,'0.95'),1172);
assert.throws(()=>money.scaleMinorAmount(Number.MAX_SAFE_INTEGER,'1.01'),/无损|范围/);
console.log('MONEY_WIRE_PASS');
