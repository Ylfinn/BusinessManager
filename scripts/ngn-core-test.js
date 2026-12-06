const assert = require("node:assert/strict");
const { manualFinancePayload } = require("../src/shared/finance-manual");
const { validateBackupNumericRow } = require("../src/store/backup-numeric");
const { aiQuestionDateFilters, buildAiBusinessBundle } = require("../src/ai-context");
for (const type of ["income", "expense"]) assert.equal(manualFinancePayload({ type }).sourceType, "manual");
for (const payload of [{ type:"reversal" },{ transactionType:"transfer_in" },{ type:"reconciliation" },{ type:"income",transactionType:"expense" },
  { type:"income", sourceType:"order_payment" },{ type:"income",sourceId:"1" },{type:"expense",reversalOfId:1},{type:"income",transferGroup:"forged"}]) {
  assert.throws(()=>manualFinancePayload(payload),{code:"FINANCE_MANUAL_INPUT_INVALID"});
}
const columns=[{name:"commission_amount",type:"REAL",notnull:1},{name:"commission_earned",type:"INTEGER",notnull:1},{name:"commission_base",type:"INTEGER",notnull:1}];
validateBackupNumericRow("order_payment_item_allocation",{commission_amount:1.5,commission_earned:0,commission_base:1000},columns);
for(const value of [NaN,Infinity,"1.5",Number.MAX_SAFE_INTEGER+1])assert.throws(()=>validateBackupNumericRow("order_payment_item_allocation",{commission_amount:value},columns));
assert.throws(()=>validateBackupNumericRow("order_payment_item_allocation",{commission_earned:1.5},columns));
assert.throws(()=>validateBackupNumericRow("order_payment_item_allocation",{commission_base:1.5},columns));
const now=new Date(2026,9,3);
for(const q of ["2026年2月31日销售额","2026年13月1日销售额","2026年10月5日至2026年10月1日销售额","2月31日销售额","2026年13月销售额"])assert.throws(()=>aiQuestionDateFilters(q,now),{code:"AI_PERIOD_CONFIRMATION_REQUIRED"});
assert.equal(aiQuestionDateFilters("前年3月销售额",now).startDate,"2024-03-01");
assert.equal(aiQuestionDateFilters("去年3月5日销售额",now).startDate,"2025-03-05");
assert.equal(aiQuestionDateFilters("2024年2月29日",now).startDate,"2024-02-29");
assert.equal(aiQuestionDateFilters("今天",new Date("2026-10-02T23:30:00Z"),"Africa/Lagos").startDate,"2026-10-03");
(async()=>{
 let calls=0;
 await assert.rejects(buildAiBusinessBundle({question:"2026年2月31日销售额",session:{access:{admin:true}},can:()=>true,queryStats:async()=>{calls++;},queryList:async()=>{calls++;}}),{code:"AI_PERIOD_CONFIRMATION_REQUIRED"});
 assert.equal(calls,0);console.log("NGN_CORE_TEST_PASS");
})().catch(e=>{console.error(e);process.exitCode=1;});
