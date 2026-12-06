'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
const XLSX = require('../vendor/ai-runtime/node_modules/@e965/xlsx');
const layout = require('../src/shared/report-layout');
const source = fs.readFileSync(require.resolve('../src/main.js'), 'utf8');
const capture = (start, end) => {
  const from = source.indexOf(start), to = source.indexOf(end, from + start.length);
  assert(from >= 0 && to > from); return source.slice(from, to);
};
const context = {
  require: name => require('../src/' + name.slice(2)), REPORT_EXPORT_PAGE_SIZE: 2, REPORT_EXPORT_WORKSHEET_MAX_ROWS: 1048576,
  safeSheetName: name => name,
  escapeXml: value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&apos;' }[char])),
  normalizeReportExportColumns: columns => columns, normalizeReportExportRow: (sheet, row) => ({ ...row }),
  authError: (code, message) => Object.assign(new Error(message), { code })
};
vm.createContext(context);
vm.runInContext(capture('function excelCell(', 'const REPORT_EXPORT_PAGE_SIZE') + '\n'
  + capture('function reportExportCell(', 'function normalizeReportExportRow') + '\n'
  + capture('function reportWorkbookXmlHead(', 'function reportWorkbookXmlFoot') + '\n'
  + capture('async function writeDatabaseReportSheet(', 'async function writeDatabaseReportWorkbookXml'), context);
const records = [
  ['A','同一订单商品一',1,'12.34'], ['A','同一订单商品二',2,'24.68'], ['A','同一订单商品三',3,'37.02'],
  ['B','第二个订单',1,'0.00'], ['C','第三个订单',1,'-12.34'], ['C','超大金额',2,'90071992547409.91']
].map(([orderNo, itemName, quantity, amount]) => ({ orderNo, itemName, quantity, amount, currencyCode:'USD' }));
async function exportSheet(module, rows = records, columns = [
  {key:'itemName',label:'商品'}, {key:'quantity',label:'数量'}, {key:'amount',label:'金额'}, {key:'currencyCode',label:'币种'}
], maxRows = 1048576) {
  const chunks = [], pages = [];
  context.REPORT_EXPORT_WORKSHEET_MAX_ROWS = maxRows;
  context.writeStreamChunk = async (stream, text) => chunks.push(text);
  context.queryReportExportPage = async (query, page) => {
    pages.push(page); return { rows: rows.slice((page-1)*2, page*2), page, pageSize:2, total:rows.length,
      pageCount:Math.max(1,Math.ceil(rows.length/2)), amountFormatVersion:2, amountEncoding:'decimal' };
  };
  const summary = await context.writeDatabaseReportSheet({}, {name:'订单明细',columns,query:{kind:'list',module}},0,new Set(),{});
  return { xml:context.reportWorkbookXmlHead()+chunks.join('')+'</Workbook>', summary, pages };
}
function worksheetRows(xml, name = '订单明细') {
  let start = xml.indexOf('<Worksheet ss:Name="'+name+'"'); if(start < 0)start=xml.indexOf('<Worksheet');
  const sheet=xml.slice(start,xml.indexOf('</Worksheet>',start));
  return [...sheet.matchAll(/<Row\b[^>]*\/>|<Row\b[^>]*>[\s\S]*?<\/Row>/g)].map(match=>match[0]);
}
function borderPositions(xml, row, column) {
  const styles = [...row.matchAll(/ss:StyleID="([^"]+)"/g)];
  const id = styles[column-1][1], style = xml.match(new RegExp('<Style ss:ID="'+id+'">([\\s\\S]*?)</Style>'))[1];
  return [...style.matchAll(/ss:Position="([^"]+)"/g)].map(match=>match[1]).sort();
}
function horizontalAlignment(xml, row, column) {
  const styles = [...row.matchAll(/ss:StyleID="([^"]+)"/g)];
  const id = styles[column - 1][1], style = xml.match(new RegExp('<Style ss:ID="' + id + '">([\\s\\S]*?)</Style>'))[1];
  return style.match(/ss:Horizontal="([^"]+)"/)[1];
}
(async () => {
  const grouped = await exportSheet('orderItemDetails'), rows = worksheetRows(grouped.xml);
  assert.equal(grouped.summary.rows,6); assert.equal(grouped.summary.total,6); assert.deepEqual(grouped.pages,[1,2,3]);
  assert.equal(rows.length,11); assert.equal(rows[6],'<Row ss:Height="10"/>'); assert.equal(rows[8],'<Row ss:Height="10"/>');
  assert.deepEqual(borderPositions(grouped.xml,rows[3],1),['Left','Top']);
  assert.deepEqual(borderPositions(grouped.xml,rows[4],1),['Left']);
  assert.deepEqual(borderPositions(grouped.xml,rows[5],4),['Bottom','Right']);
  assert.deepEqual(borderPositions(grouped.xml,rows[7],1),['Bottom','Left','Top']);
  assert.deepEqual(borderPositions(grouped.xml,rows[10],4),['Bottom','Right']);
  const parsed = XLSX.read(grouped.xml,{type:'string',cellNF:true,cellText:true}).Sheets['订单明细'];
  assert.equal(parsed.B4.w,'1'); assert.equal(parsed.C8.v,0); assert.equal(parsed.C10.v,-12.34);
  assert.equal(parsed.C11.v,'90071992547409.91'); assert.equal(parsed.C11.t,'s');
  assert.equal(parsed.A7,undefined); assert.equal(parsed.A9,undefined);
  const rollover = await exportSheet('orderItemDetails',records,undefined,9);
  const rolloverBook=XLSX.read(rollover.xml,{type:'string'});
  assert.deepEqual(rolloverBook.SheetNames,['订单明细','订单明细 (2)']);assert.equal(rollover.summary.rows,6);
  assert.equal(worksheetRows(rollover.xml).length,8);assert.equal(worksheetRows(rollover.xml,'订单明细 (2)').length,5);
  assert.equal(rolloverBook.Sheets['订单明细 (2)'].A4.v,'第三个订单');
  const longOrder=await exportSheet('orderItemDetails',Array.from({length:10},(_,index)=>({...records[0],itemName:'同行-'+index})),undefined,9);
  const firstPart=worksheetRows(longOrder.xml),lastPart=worksheetRows(longOrder.xml,'订单明细 (2)');
  assert.equal(firstPart.length,9);assert.equal(lastPart.length,7);
  assert.deepEqual(borderPositions(longOrder.xml,firstPart.at(-1),4),['Bottom','Right']);
  assert.deepEqual(borderPositions(longOrder.xml,lastPart[3],1),['Left','Top']);
  assert.deepEqual(borderPositions(longOrder.xml,lastPart.at(-1),4),['Bottom','Right']);
  const ungrouped = await exportSheet('merchandisingStats');
  assert.equal(worksheetRows(ungrouped.xml).length,9); assert(!ungrouped.xml.includes('<Row ss:Height="10"/>'));
  const empty = await exportSheet('orderItemDetails',[]);
  assert.equal(empty.summary.rows,0); assert.equal(worksheetRows(empty.xml).length,3);
  const singleColumn = context.buildReportWorkbookXml({sheets:[{name:'销售订单',title:'销售订单',query:{module:'orderManage'},
    columns:[{key:'orderNo',label:'订单号'}],rows:[['A'],['A'],['B']]}]});
  const staticRows = worksheetRows(singleColumn);
  assert.equal(staticRows.length,6);
  assert.deepEqual(borderPositions(singleColumn,staticRows[2],1),['Left','Right','Top']);
  assert.deepEqual(borderPositions(singleColumn,staticRows[3],1),['Bottom','Left','Right']);
  assert.deepEqual(borderPositions(singleColumn,staticRows[5],1),['Bottom','Left','Right','Top']);
  assert.equal(layout.orderGroups({query:{module:'inventoryMaintain'}}),false);
  assert.equal(layout.orderGroups({query:{module:'orderItemDetails'}}),true);
  assert(layout.rowHeight(['中文商品名称'.repeat(20)],[23])>100);
  assert.equal(layout.rowHeight(['first\nsecond'],[23]),36);
  const wrapped=layout.xmlRow([{value:'真人发假发 Body Wave',type:'String'}],'single',[{key:'itemName'}],{},true,context.excelCell);
  assert(wrapped.includes('ss:Height="36"'),'Common full product names must fit print-time wrapping within their order border');
  const aligned=layout.xmlRow([
    {value:1,type:'Number'}, {value:'短发',type:'String'}, {value:2,type:'Number'}, {value:'90071992547409.91',type:'String'}
  ],'single',[
    {key:'id',label:'序号'}, {key:'itemName',label:'商品名称'}, {key:'quantity',label:'数量'}, {key:'amount',label:'金额',type:'money'}
  ],{currencyCode:'USD'},true,context.excelCell);
  const alignmentStyles=layout.xmlStyles()+aligned;
  assert.equal(horizontalAlignment(alignmentStyles,aligned,1),'Center','XML sequence cells should be centered');
  assert.equal(horizontalAlignment(alignmentStyles,aligned,2),'Left','XML product names should remain left aligned');
  assert.equal(horizontalAlignment(alignmentStyles,aligned,3),'Center','XML quantity cells should be centered');
  assert.equal(horizontalAlignment(alignmentStyles,aligned,4),'Right','Exact string amounts should remain right aligned');
  const appSource=fs.readFileSync(require.resolve('../src/renderer/app.js'),'utf8');
  const draftSource=appSource.slice(appSource.indexOf('function reportDraft('),appSource.indexOf('function reportFilterKeySet('));
  const definition={id:'productSalesStats',columns:[{key:'name'},{key:'salesQty'},{key:'salesAmount'}]};
  const draftContext={state:{reportExportDrafts:{productSalesStats:{filters:{},columns:['size','color','sizeSubtotal']}}},
    reportDefinitions:()=>[definition],reportDefaultFilters:()=>({}),REPORT_PREVIEW_ROW_OPTIONS:[20,50,100]};
  vm.createContext(draftContext);vm.runInContext(draftSource,draftContext);
  assert.deepEqual(Array.from(draftContext.reportDraft('productSalesStats').columns),['name','salesQty','salesAmount'],'Retired SKU column preferences must not leave the new family report empty');
  draftContext.state.reportExportDrafts.productSalesStats.columns=['name','size','salesQty'];
  assert.deepEqual(Array.from(draftContext.reportDraft('productSalesStats').columns),['name','salesQty'],'Preserve the user selection of surviving columns');
  console.log('REPORT_LAYOUT_PASS (cross-page groups, hidden order number, borders, empty rows, precision and empty export)');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
