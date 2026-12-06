'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const {createRequire} = require('node:module');
const ExcelJS = require('../vendor/ai-runtime/node_modules/exceljs');
const unzipper = require('../vendor/ai-runtime/node_modules/unzipper');
const {createTodayReportWriter} = require('../src/today-report-workbook');
const root = fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-report-inventory-style-'));
const metadata = {amountFormatVersion:2,amountEncoding:'decimal'};
const rows = [
  {stock:2,warn:5}, {stock:5,warn:5}, {stock:8,warn:5}, {stock:0,warn:0},
  {stock:-1,warn:0}, {stock:'',warn:5}, {stock:'unknown',warn:5}, {stock:1,warn:0}
].map((row,index)=>({...row,itemName:'库存边界样例 '+(index+1),size:'14',color:'NATURE',discount:1,customerCommissionRate:0.05,status:'启用',currencyCode:'NGN',price:'100.00'}));
const sale={itemName:'真人发假发 Straight',size:'14',color:'NATURE',currencyCode:'NGN',salesQuantity:5,salesAmount:'100.00',receivedAmount:'50.00',
  returnQuantity:1,returnAmount:'20.00',netSalesQuantity:4,netSalesAmount:'80.00'};
const customer={customer:'样例客户',salesRep:'样例销售',currencyCode:'NGN',orderCount:1,salesAmount:'100.00',payableAmount:'100.00',receivedAmount:'50.00',arrearsAmount:'50.00',returnAmount:'20.00'};
function verifyAlignments(book) {
  for(const [name,center,right,left] of [
    ['商品销售',[1,3,6,8],[4,5,7,9],[2]],
    ['商品规格明细',[1,3,4,5,8,10],[6,7,9,11],[2]],
    ['客户购买',[1,4],[5,6,7,8,9],[2,3]]
  ]) {
    const sheet=book.getWorksheet(name);assert(sheet);
    for(const [columns,alignment] of [[center,'center'],[right,'right'],[left,'left']])for(const column of columns) {
      assert.equal(sheet.getCell(5,column).alignment.horizontal,alignment,`${name} column ${column} must align its content by data type`);
      assert.equal(sheet.getCell(5,column).alignment.vertical,'middle');
    }
    for(let column=1;column<=sheet.columnCount;column++)assert.equal(sheet.getCell(4,column).alignment.horizontal,'center');
  }
}
async function verify(file, expectedParts) {
  const book=new ExcelJS.Workbook();await book.xlsx.readFile(file);
  const sheets=book.worksheets.filter(sheet=>sheet.name.startsWith('商品库存'));
  assert.equal(sheets.length,expectedParts.length);
  sheets.forEach((sheet,index)=>{
    const end=4+expectedParts[index];
    assert.equal(sheet.conditionalFormattings.length,expectedParts[index]?1:0,'Use one bounded stock warning rule per worksheet');
    if(!expectedParts[index])return;
    const [format]=sheet.conditionalFormattings;
    assert.equal(format.ref,`E5:E${end}`,'The rule must exclude titles, thresholds and blank rows');
    assert.equal(format.rules.length,1);
    const [rule]=format.rules;
    assert.equal(rule.type,'expression');
    assert.deepEqual(rule.formulae,['AND(ISNUMBER($E5),ISNUMBER($F5),$E5<$F5)'],'Warn only below the matching threshold; equality, empty and non-numeric cells stay neutral');
    assert.equal(rule.style.fill.fgColor.argb,'FFDC2626');assert.equal(rule.style.fill.bgColor.argb,'FFDC2626','WPS must receive the red background as well as the foreground fill');
    assert.equal(rule.style.font.color.argb,'FFFFFFFF');assert.equal(rule.style.font.bold,true);
    for(let row=5;row<=end;row++) {
      assert.notEqual(sheet.getCell(row,5).fill?.fgColor?.argb,'FFDC2626','Warning color must clear after stock edits');
      for(const column of [4,6])assert.notEqual(sheet.getCell(row,column).fill?.fgColor?.argb,'FFDC2626','Only the inventory quantity is red');
      for(const column of [1,3,4,5,6,8,9,10]) {
        const cell=sheet.getCell(row,column);
        if(cell.value!==null && cell.value!=='')assert.equal(cell.alignment?.horizontal,'center',`${sheet.name} row ${row}, column ${column} must center its visible value`);
      }
      assert.equal(sheet.getCell(row,2).alignment.horizontal,'left');assert.equal(sheet.getCell(row,7).alignment.horizontal,'right');
    }
  });
  const zip=await unzipper.Open.file(file),style=(await zip.files.find(entry=>entry.path==='xl/styles.xml').buffer()).toString('utf8');
  if(rows.length)assert(style.includes('FFDC2626')&&style.includes('FFFFFFFF'),'The warning must survive XLSX serialization');
  return book;
}
(async()=>{
  try {
    const file=path.join(root,'streamed.xlsx'),writer=createTodayReportWriter(file,{date:'2026-11-20',maxSheetRows:8});
    try {
      for(const batch of [rows.slice(0,3),rows.slice(3,6),rows.slice(6)])await writer.appendBusinessBatch({...metadata,section:'inventory',rows:batch});
      for(const [section,records] of [['productSummary',[sale]],['products',[sale]],['customers',[customer]]])await writer.appendBusinessBatch({...metadata,section,rows:records});
      await writer.finalize();
    } finally {await writer.abort();}
    const streamed=await verify(file,[4,4]);
    verifyAlignments(streamed);
    for(const sheet of streamed.worksheets.filter(sheet=>sheet.name.startsWith('商品库存')))for(let row=5;row<=sheet.rowCount;row++)for(let column=1;column<=11;column++) {
      assert.equal(sheet.getCell(row,column).border.top?.style,'thin');assert.equal(sheet.getCell(row,column).border.bottom?.style,'thin');
    }
    streamed.getWorksheet('商品库存').getCell('E5').value=10;
    streamed.getWorksheet('商品库存').getCell('E7').value=1;
    const edited=path.join(root,'edited.xlsx');await streamed.xlsx.writeFile(edited);await verify(edited,[4,4]);
    const main=fs.readFileSync(require.resolve('../src/main.js'),'utf8');
    const start=main.indexOf('const DAILY_REPORT_COLORS'),end=main.indexOf('function financeTransactionTypeLabel',start);
    assert(start>=0&&end>start);
    // ExcelJS checks arrays with instanceof. Run the captured main helpers in
    // the host realm so the test exports real rows, as the application does.
    const legacyBuilder=new Function('require',main.slice(start,end)+'\nreturn todayReportWorkbook;')(createRequire(require.resolve('../src/main.js')));
    const report=legacyBuilder({date:'2026-11-20',currencyCode:'NGN',inventory:rows,productSummary:[sale],products:[sale],customers:[customer]});
    const legacy=path.join(root,'legacy.xlsx');await report.workbook.xlsx.writeFile(legacy);const legacyBook=await verify(legacy,[8]);verifyAlignments(legacyBook);
    const emptyFile=path.join(root,'empty.xlsx'),empty=createTodayReportWriter(emptyFile,{date:'2026-11-20'});
    try {await empty.finalize();} finally {await empty.abort();}
    const emptyBook=new ExcelJS.Workbook();await emptyBook.xlsx.readFile(emptyFile);
    assert.equal(emptyBook.getWorksheet('商品库存').conditionalFormattings.length,0,'An empty inventory sheet needs no warning range');
    console.log('REPORT_INVENTORY_STYLE_PASS (legacy/streamed XLSX, typed column alignment, stock thresholds, white-on-red warning, edits, batch/sheet rollover and empty inventory)');
  } finally {
    assert.equal(path.dirname(path.resolve(root)),path.resolve(os.tmpdir()));fs.rmSync(root,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
