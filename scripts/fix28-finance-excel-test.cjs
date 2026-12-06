'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createRequire } = require('node:module');
const mainPath = require.resolve('../src/main.js');
const source = fs.readFileSync(mainPath, 'utf8');
const extract = (name, next) => {
  const start = source.indexOf('function ' + name + '(');
  const end = source.indexOf('\nfunction ' + next + '(', start);
  assert(start >= 0 && end > start, name);
  return source.slice(start, end);
};
const build = new Function('require', extract('reportExportCell', 'normalizeReportExportRow') + '\n'
  + extract('createFinanceReportWorkbookV6', 'financeReportHtmlEscape')
  + '\nconst financeTransactionTypeLabel = value => value; return createFinanceReportWorkbookV6;')(createRequire(mainPath));
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-fix28-excel-'));
const results = [];
for (const currency of ['NGN', 'USD', 'XOF']) {
  const amount = currency === 'XOF' ? '1234' : '12.34';
  const writer = build();
  writer.appendLedgerBatch(['income', 'expense', 'transfer_in', 'transfer_out', 'reconciliation'].map(transactionType => ({
    currency, amount, transactionType, accountName: 'Verified account'
  })));
  const periodMoney = Object.fromEntries(['carriedOpeningBalance', 'openingAdjustment', 'adjustedOpeningBalance', 'incomeAmount', 'expenseAmount',
    'transferInAmount', 'transferOutAmount', 'reconciliationAdjustment', 'reversalAdjustment', 'closingBalance', 'actualBalance', 'openingBalance', 'adjustments'].map(field => [field, amount]));
  const { XLSX, workbook } = writer.finalize({
    accounts: [{ id: 1, name: 'Verified account', currency, openingBalance: amount, balance: amount }],
    reconciliations: [{ currency, systemBalance: amount, actualBalance: amount, difference: amount }],
    summaries: [{ currency, accountId: 1, transactionCount: 5, ...Object.fromEntries(['periodOpeningBalance', 'income', 'expense', 'transferIn', 'transferOut', 'adjustments', 'netChange', 'closingBalance'].map(field => [field, amount])) }],
    periods: ['month', 'year'].map(periodType => ({ periodType, periodKey: '2026-11', version: 1, status: 'closed', accounts: [{ currency, ...periodMoney }], currencySummaries: [{ currency, accountCount: 1, ...periodMoney }] }))
  });
  const file = path.join(directory, currency + '.xlsx');
  XLSX.writeFile(workbook, file);
  const read = XLSX.readFile(file, { cellNF: true });
  const addresses = { '账户余额': ['G2', 'H2', 'I2', 'J2'], '收入明细': ['J2'], '支出明细': ['J2'], '转账明细': ['F2'],
    '余额对账': ['D2', 'E2', 'F2'], '账户流水汇总': ['D2', 'K2'], '月结余额': ['I2', 'S2'], '月度汇总': ['F2', 'L2'], '年度汇总': ['F2', 'L2'], '期初与对账调整': ['J2'] };
  for (const [sheet, cells] of Object.entries(addresses)) for (const address of cells) {
    const cell = read.Sheets[sheet][address];
    assert.equal(cell.t, 'n', sheet + ':' + address);
    assert.equal(cell.v, Number(amount));
    assert.equal(cell.z, currency === 'XOF' ? '#,##0' : '#,##0.00');
  }
  results.push({ currency, file, numericCells: Object.values(addresses).flat().length });
}
const large = build();
large.appendLedgerBatch([{ currency: 'USD', amount: '90071992547409.91', transactionType: 'income' }]);
const { XLSX, workbook } = large.finalize();
const largeFile = path.join(directory, 'precision.xlsx');
XLSX.writeFile(workbook, largeFile);
const cell = XLSX.readFile(largeFile).Sheets['收入明细'].J2;
assert.equal(cell.t, 's');
assert.equal(cell.v, '90071992547409.91');
assert.match(cell.c[0].t, /保留精确文本/);
assert.throws(() => build().appendLedgerBatch([{ amount: '12.34', transactionType: 'income' }]), /币种/);
console.log(JSON.stringify({ results, largeFile }));
console.log('FIX28_FINANCE_EXCEL_PASS');
