'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../src/main.js'), 'utf8');
function extract(name, next) {
  const start = source.indexOf('function ' + name + '('), end = source.indexOf('\n' + next, start);
  assert(start >= 0 && end > start, name); return source.slice(start, end);
}
const context = { require: module => {
  assert(['./shared/money-wire','./shared/report-layout','./shared/money'].includes(module)); return require('../src/' + module.slice(2));
} };
vm.createContext(context);
vm.runInContext([
  extract('escapeXml', 'function safeFileName'), extract('safeSheetName', 'function excelCell'),
  extract('excelCell', 'function excelRow'), extract('excelRow', 'function buildReportWorkbookXml'),
  extract('buildReportWorkbookXml', 'const REPORT_EXPORT_PAGE_SIZE'), extract('reportExportCell', 'function normalizeReportExportRow')
].join('\n'), context);
const rows = ['12.34', '-12.34', '0.00', '90071992547409.91', '-90071992547409.91', '9007199254740991'].map(value => [
  context.reportExportCell({ key: 'orderAmount' }, { orderAmount: value }, true),{value:'USD',type:'String'}
]);
const columns = [{ key: 'orderAmount', label: 'Amount' },{key:'currencyCode',label:'币种'}];
const xml = context.buildReportWorkbookXml({ sheets: [{ name: 'Exact amounts', columns, rows }] });
const XLSX = require('../vendor/ai-runtime/node_modules/@e965/xlsx'), workbook = XLSX.read(xml, { type: 'string', cellText: true });
const sheet = workbook.Sheets['Exact amounts'];
for (const [address, value, type] of [['A3', 12.34, 'n'], ['A4', -12.34, 'n'], ['A5', 0, 'n'],
  ['A6', '90071992547409.91', 's'], ['A7', '-90071992547409.91', 's'], ['A8', '9007199254740991', 's']]) {
  assert.equal(sheet[address].v, value, 'The actual SpreadsheetML parser must retain the exact exported amount at ' + address);
  assert.equal(sheet[address].t, type);
  assert.equal(sheet[address.replace('A','B')].v,'USD');
}
assert.throws(()=>context.buildReportWorkbookXml({sheets:[{columns:[columns[0]],rows}]}),{code:'MONEY_CURRENCY_MISSING'});
assert.throws(()=>context.buildReportWorkbookXml({sheets:[{columns,rows:[[rows[0][0],{value:'',type:'String'}]]}]}),{code:'MONEY_CURRENCY_MISSING'});
assert.throws(()=>context.buildReportWorkbookXml({sheets:[{columns,rows:[[rows[0][0],{value:'not-a-currency',type:'String'}]]}]}));
assert.equal(context.reportExportCell({ key: 'orderAmount' }, { orderAmount: null }, true).value, '待核对');
assert.equal(context.reportExportCell({ key: 'id' }, { id: 12345 }, true).type, 'Number');
console.log('REPORT_EXPORT_MONEY_PRECISION_PASS (SpreadsheetML small numeric values and exact large signed money strings)');
