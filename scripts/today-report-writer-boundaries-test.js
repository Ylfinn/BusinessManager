'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { createTodayReportWriter } = require('../src/today-report-workbook');
const XLSX = require('../vendor/ai-runtime/node_modules/@e965/xlsx');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-today-writer-boundaries-'));
const checks = [];
async function check(name, run) { try { await run(); checks.push({ name, passed: true }); } catch (error) { checks.push({ name, passed: false, message: error.message }); } }
const metadata = { amountFormatVersion: 2, amountEncoding: 'decimal' };
(async () => {
  await check('unknown inherited section cannot alter Object.prototype', async () => {
    const writer = createTodayReportWriter(path.join(root, 'unknown.xlsx'), { date: '2026-11-07' });
    const keys = ['count', 'pageRows'], before = keys.map(key => Object.getOwnPropertyDescriptor(Object.prototype, key));
    try {
      await assert.rejects(writer.appendBusinessBatch({ ...metadata, section: '__proto__', rows: [{ currencyCode: 'USD', value: '10.00' }] }));
      keys.forEach((key, index) => assert.deepEqual(Object.getOwnPropertyDescriptor(Object.prototype, key), before[index], 'No inherited worksheet state may be mutated'));
      await writer.appendBusinessBatch({ ...metadata, section: 'inventory', rows: [{ itemName: '历史商品名', currencyCode: 'USD', price: '90071992547409.91', stock: 3 }] });
    } finally {
      keys.forEach((key, index) => before[index] ? Object.defineProperty(Object.prototype, key, before[index]) : delete Object.prototype[key]);
      await writer.abort();
    }
  });
  const returnFile = path.join(root, 'return-settlement.xlsx');
  const returnWriter = createTodayReportWriter(returnFile, { date: '2026-11-07', maxSheetRows: 5 });
  try {
    await returnWriter.appendBusinessBatch({ ...metadata, section: 'returnItems', rows: [
      { returnId: 12, returnNo: 'RT-12', currencyCode: 'NGN', itemName: 'Returned A', quantity: 1, unitPrice: '30.00', amount: '30.00',
        grossReturnAmount: '50.00', receivableReduction: '20.00', returnAccountCreditAmount: '15.00', offlineRefundAmount: '10.00',
        commissionBenefitRetained: '3.00', commissionBalanceRestored: '2.00' }
    ] });
    await returnWriter.appendBusinessBatch({ ...metadata, section: 'returnItems', rows: [
      { returnId: 12, returnNo: 'RT-12', currencyCode: 'NGN', itemName: 'Returned B', quantity: 1, unitPrice: '20.00', amount: '20.00',
        grossReturnAmount: '50.00', receivableReduction: '20.00', returnAccountCreditAmount: '15.00', offlineRefundAmount: '10.00',
        commissionBenefitRetained: '3.00', commissionBalanceRestored: '2.00' },
      { returnId: 13, returnNo: 'RT-13', currencyCode: 'USD', itemName: 'Returned C', quantity: 1, unitPrice: '12.34', amount: '12.34',
        grossReturnAmount: '12.34', receivableReduction: '3.21', returnAccountCreditAmount: '9.13', offlineRefundAmount: '0.00',
        commissionBenefitRetained: '0.00', commissionBalanceRestored: '0.00' }
    ] });
    await returnWriter.finalize();
  } catch (error) { await returnWriter.abort(); throw error; }
  const returnBook = XLSX.readFile(returnFile);
  const returnPages = ['今日退货','今日退货 (2)','今日退货 (3)'].map(name=>XLSX.utils.sheet_to_json(returnBook.Sheets[name], { header: 1, defval: '' }));
  await check('return settlement detail preserves line amounts across batches and sheets without duplicate totals', () => {
    const header = returnPages[0][3], first = returnPages[0][4], second = returnPages[1][4], third = returnPages[2][4];
    const value = (row, label) => row[header.indexOf(label)];
    assert.equal(value(first, '商品行退货额'), 30);
    assert.equal(value(first, '本单退货总额（首行）'), 50);
    assert.equal(value(first, '冲减原订单欠款（首行）'), 20);
    assert.equal(value(first, '进入客户退货账户（首行）'), 15);
    assert.equal(value(first, '线下实际退款（首行）'), 10);
    assert.equal(value(first, '收回即时佣金抵扣（首行）'), 3);
    assert.equal(value(first, '恢复佣金账户余额（首行）'), 2);
    assert.equal(value(second, '商品行退货额'), 20);
    for (const label of ['本单退货总额（首行）','冲减原订单欠款（首行）','进入客户退货账户（首行）','线下实际退款（首行）',
      '收回即时佣金抵扣（首行）','恢复佣金账户余额（首行）']) assert.equal(value(second, label), '', `${label} must not duplicate a return total`);
    assert.equal(value(third,'币种'),'USD');
    assert.deepEqual(['商品行退货额','本单退货总额（首行）','冲减原订单欠款（首行）','进入客户退货账户（首行）']
      .map(label=>value(third,label)),[12.34,12.34,3.21,9.13]);
  });
  for (const fullAccount of [false, true]) {
    const file = path.join(root, 'finance-' + fullAccount + '.xlsx');
    const writer = createTodayReportWriter(file, { date: '2026-11-07', business: false, finance: true, fullAccount });
    try {
      await writer.appendFinanceBatch([{ transactionType: 'transfer_in', transactionNo: 'TRANSFER-1', currency: 'USD', amount: '12.34', balanceAfter: '12.34', exchangeRate: '1.1234567890123456' },
        { transactionType: 'transfer_in', transactionNo: 'TRANSFER-2', currency: 'USD', amount: '1.00', balanceAfter: '13.34', exchangeRate: '1.25' }], metadata);
      await writer.finishFinance({ ...metadata, accounts: [{ id: 1, name: '银行账户', accountType: 'bank', bankName: 'Test Bank',
        accountNumber: 'TEST-ACCOUNT-00009999', currency: 'USD', openingBalance: '0.00', balance: '13.34', status: 'active' }] });
      await writer.finalize();
    } finally { await writer.abort(); }
    const book = XLSX.readFile(file, { cellNF: true, cellText: true });
    await check('bank account visibility ' + fullAccount, () => {
      const values = XLSX.utils.sheet_to_json(book.Sheets['账户余额'], { header: 1 });
      assert.equal(values[4][4], fullAccount ? 'TEST-ACCOUNT-00009999' : '****9999');
    });
    await check('long historical rate stays exact ' + fullAccount, () => {
      const cell = book.Sheets['转账明细'].H5;
      assert.equal(cell.v, '1.1234567890123456'); assert.equal(cell.t, 's');
    });
    await check('ordinary rate stays numeric ' + fullAccount, () => {
      assert.equal(book.Sheets['转账明细'].H6.v, 1.25); assert.equal(book.Sheets['转账明细'].H6.t, 'n');
    });
  }
  const failed = checks.filter(row => !row.passed);
  console.log(JSON.stringify({ kind: 'actual-xlsx-writer-boundaries', root, total: checks.length, passed: checks.length - failed.length, failed, success: failed.length === 0 }));
  if (failed.length) process.exitCode = 1;
  else require('./test-paths').removeDir(root);
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
