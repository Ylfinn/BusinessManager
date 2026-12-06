'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'fixtures/scale-ui-scenarios.cjs'),'utf8');
const start=source.indexOf('async function prepareScenario('),end=source.indexOf('\nasync function runScenario(',start);
const chosen=[],model={year:'2026',month:'11'},box={assert,dailySalesSourceSql:'independent test SQL',ui:{closeModal:async()=>{},navigate:async()=>{}},
  dismissPrint:async()=>{},chooseSmart:async(_page,control,value)=>{chosen.push([control.selector,value]);if(control.selector.includes('年份'))model.year=value;else model.month=value;}};
vm.createContext(box);vm.runInContext(source.slice(start,end),box);
(async()=>{const result=await box.prepareScenario({fixture:{expansion:{hotDay:'2026-10-14'}},page:{locator:selector=>({selector})},
  asyncSql:async(_sql,values)=>{assert.deepEqual(Array.from(values),['2026-10-14']);return[{currency:'NGN'}];}},'daily-sales-hot-day','marker');
  assert.equal(model.year,'2026');assert.equal(model.month,'10','A later device month must not replace the fixed fixture hot month');
  assert.equal(chosen.length,2);assert.equal(result.hotDay,'2026-10-14');console.log('SCALE_UI_MONTH_PREPARATION_PASS');})().catch(error=>{console.error(error.stack);process.exitCode=1;});
