'use strict';
const { once } = require('node:events');
const { moneyContext, decimalToMinor } = require('./shared/money');
const { createReportDashboard } = require('./report-dashboard');
const reportLayout = require('./shared/report-layout');
const C = (header, key, type = 'text', width = 16) => ({ header, key, type, width });
const BUSINESS = {
  overviewByCurrency: { name: '今日汇总', title: '今日经营汇总', columns: [] },
  orderPaymentRows: { name: '订单与收款', title: '今日订单与收款', groupOrders: true, columns: [
    C('今日事件','eventType'),C('订单日期','accountingDate','text',21),C('今日最后收款','lastPaymentTime','text',21),C('订单号','orderNo','text',24),
    C('客户','customer','text',24),C('销售代表','salesRep'),C('商品数量','quantity','integer'),C('订单金额','orderAmount','money'),C('应收金额','payableAmount','money'),
    C('今日收款次数','todayPaymentCount','integer'),C('今日收款方式','paymentMethods','text',26),C('今日现金实收','todayCashAmount','money'),
    C('今日预收抵扣','todayPrepaymentDeduction','money'),C('今日佣金抵扣','todayCommissionDeduction','money'),C('今日退货抵扣','todayReturnDeduction','money'),
    C('今日收款合计','todayReceivedAmount','money'),C('累计收款','cumulativeReceivedAmount','money'),C('当前欠款','currentArrearsAmount','money'),C('订单状态','status'),C('币种','currencyCode','text',10)] },
  returnItems: { name: '今日退货', title: '今日退货明细', columns: [C('退货时间','returnDate','text',21),C('退货单号','returnNo','text',24),C('关联订单','sourceOrderNo','text',24),
    C('客户','customer','text',24),C('销售代表','salesRep'),C('商品完整名称','itemName','text',42),C('尺寸','size','text',10),C('颜色','color'),
    C('退货数量','quantity','integer'),C('单价','unitPrice','money'),C('商品行退货额','amount','money'),C('本单退货总额（首行）','grossReturnAmount','money'),
    C('冲减原订单欠款（首行）','receivableReduction','money'),C('进入客户退货账户（首行）','returnAccountCreditAmount','money'),
    C('线下实际退款（首行）','offlineRefundAmount','money'),C('收回即时佣金抵扣（首行）','commissionBenefitRetained','money'),
    C('恢复佣金账户余额（首行）','commissionBalanceRestored','money'),C('冲减方式','method'),C('币种','currencyCode','text',10)] },
  productSummary: { name: '商品销售', title: '今日商品品种销售汇总', columns: [C('序号','index','integer',9),C('商品完整名称','itemName','text',42),
    C('销售数量','salesQuantity','integer'),C('销售金额','salesAmount','money'),C('今日实收','receivedAmount','money'),C('退货数量','returnQuantity','integer'),
    C('退货金额','returnAmount','money'),C('净销售数量','netSalesQuantity','integer'),C('净销售金额','netSalesAmount','money'),C('币种','currencyCode','text',10)] },
  products: { name: '商品规格明细', title: '今日商品规格销售明细', columns: [C('序号','index','integer',9),C('商品完整名称','itemName','text',42),C('尺寸','size','text',10),C('颜色','color'),
    C('销售数量','salesQuantity','integer'),C('销售金额','salesAmount','money'),C('今日实收','receivedAmount','money'),C('退货数量','returnQuantity','integer'),
    C('退货金额','returnAmount','money'),C('净销售数量','netSalesQuantity','integer'),C('净销售金额','netSalesAmount','money'),C('币种','currencyCode','text',10)] },
  inventory: { name: '商品库存', title: '商品库存快照', columns: [C('序号','index','integer',9),C('商品完整名称','itemName','text',42),C('尺寸','size','text',10),C('颜色','color'),
    C('当前库存','stock','integer'),C('库存预警','warn','integer'),C('单价','price','money'),C('折扣','discount','decimal'),C('客户佣金比例','customerCommissionRate','percent'),C('状态','status'),C('币种','currencyCode','text',10)] },
  customers: { name: '客户购买', title: '今日客户购买排行', columns: [C('排名','index','integer',9),C('客户','customer','text',26),C('销售代表','salesRep'),C('订单数','orderCount','integer'),
    C('销售额','salesAmount','money'),C('应收额','payableAmount','money'),C('今日收款','receivedAmount','money'),C('今日新增欠款','arrearsAmount','money'),C('今日退货','returnAmount','money'),C('币种','currencyCode','text',10)] }
};
const ledgerColumns = [C('发生时间','occurredAt','text',21),C('录入时间','enteredAt','text',25),C('流水号','transactionNo','text',24),C('账户','accountName','text',24),
  C('币种','currencyCode','text',10),C('类型','typeLabel'),C('金额','amount','money'),C('交易后余额','balanceAfter','money'),C('资金类型','categoryName'),
  C('对方','counterparty'),C('用途/备注','description','text',38),C('来源','sourceType'),C('关联编号','sourceId'),C('操作人','actor')];
const FINANCE = {
  accounts: { name: '账户余额', title: '资金账户余额', columns: [C('序号','index','integer',9),C('账户名称','name','text',24),C('账户类型','typeLabel'),C('银行名称','bankName'),
    C('账号','accountLabel','text',24),C('币种','currencyCode','text',10),C('期初日期','openingDate'),C('期初余额','openingBalance','money'),C('当前余额','balance','money'),C('状态','statusLabel')] },
  income: { name: '收入明细', title: '今日资金收入明细', columns: ledgerColumns },
  expense: { name: '支出明细', title: '今日资金支出与调整明细', columns: ledgerColumns },
  transfer: { name: '转账明细', title: '今日账户转账明细', columns: [C('发生时间','occurredAt','text',21),C('转账组','transferGroup','text',26),C('方向','typeLabel'),C('账户','accountName','text',24),
    C('币种','currencyCode','text',10),C('金额','amount','money'),C('交易后余额','balanceAfter','money'),C('汇率','exchangeRate','decimal'),C('用途/备注','description','text',38),C('操作人','actor')] },
  reconciliations: { name: '余额对账', title: '今日余额对账记录', columns: [C('账户','accountName','text',24),C('币种','currencyCode','text',10),C('对账日期','reconciliationDate'),
    C('系统余额','systemBalance','money'),C('实际余额','actualBalance','money'),C('差额','difference','money'),C('原因','reason','text',36),C('操作人','actor'),C('录入时间','createdAt','text',25)] },
  summaries: { name: '账户流水汇总', title: '今日账户流水汇总', columns: [C('账户','accountName','text',24),C('币种','currencyCode','text',10),C('流水数','transactionCount','integer'),
    C('收入','income','money'),C('支出','expense','money'),C('转入','transferIn','money'),C('转出','transferOut','money'),C('调整','adjustments','money'),C('净变化','netChange','money'),C('当前余额','balance','money')] }
};
function moneyCell(value, currencyCode) {
  if (value === null || value === undefined || value === '') return { value: '', numFmt: 'General' };
  const digits = moneyContext(currencyCode).minorDigits, text = String(value), amount = Number(text);
  // Excel only preserves 15 significant decimal digits. Keep larger exact
  // values as text instead of silently rounding the final cents.
  const significant = text.replace(/^[+-]?0*/, '').replace('.', '').length;
  let exact = false;
  if (Number.isFinite(amount) && significant <= 15) {
    try { exact = decimalToMinor(String(amount), currencyCode, { posting: false }) === decimalToMinor(text, currencyCode, { posting: false }); }
    catch { /* Legacy values outside the minor-unit codec stay exact text. */ }
  }
  const format = '#,##0' + (digits ? '.' + '0'.repeat(digits) : '');
  return exact ? { value: amount, numFmt: format + ';[Red]-' + format } : { value: text, numFmt: '@' };
}
function numericCell(value, numFmt) {
  if (value === '') return { value, numFmt };
  const text = String(value), number = Number(text);
  const significant = text.replace(/^[+-]/, '').split(/[eE]/)[0].replace('.', '').replace(/^0*/, '').length;
  return Number.isFinite(number) && significant <= 15 ? { value: number, numFmt } : { value: text, numFmt: '@' };
}
function createTodayReportWriter(filename, { date, companyName = '', business = true, finance = false, fullAccount = false, assertCurrent, maxSheetRows = 1048576 } = {}) {
  fullAccount = fullAccount === true;
  const ExcelJS = require('../vendor/ai-runtime/node_modules/exceljs');
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ filename, useStyles: true, useSharedStrings: false });
  workbook.creator = 'BusinessManager'; workbook.created = new Date();
  const targets = Object.create(null), names = [], rowsByCurrency = new Map();
  const dataRowLimit = Math.min(1048576, Math.max(5, Math.trunc(Number(maxSheetRows) || 1048576))) - 4;
  let closed = false, streamError = null;
  workbook.stream.on('error', error => { streamError = error; });
  const dashboard = business ? createReportDashboard(workbook, { date, companyName, streaming: true, moneyCell, numericCell }) : null;
  if (dashboard) names.push(dashboard.sheet.name);
  const openSheet = target => {
    const config = target.config, suffix = target.part ? ` (${target.part + 1})` : '';
    const name = config.name.slice(0, 31 - suffix.length) + suffix;
    const sheet = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 4 }], pageSetup: { orientation: config.columns.length > 8 ? 'landscape' : 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
    names.push(name); target.sheet = sheet; target.pageRows = 0;
    target.columnWidths = config.columns.map(reportLayout.columnWidth);
    target.columnWidths.forEach((width, index) => { sheet.getColumn(index + 1).width = width; });
    sheet.mergeCells(1, 1, 1, config.columns.length); sheet.mergeCells(2, 1, 2, config.columns.length);
    const title = sheet.getCell(1, 1); title.value = config.title;
    title.font = { name: 'Microsoft YaHei', size: 16, bold: true, color: { argb: 'FFFFFFFF' } };
    title.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF17365D' } };
    sheet.getRow(1).height = 30;
    const subtitle = sheet.getCell(2, 1);
    subtitle.value = `业务日期：${date}　金额按每行币种列示，不同币种分别汇总。`
      + (config === BUSINESS.productSummary ? ' 同品种合并尺寸、颜色，按商品优先级排列。' : '')
      + (config === BUSINESS.inventory ? ' 红色库存数量表示低于预警值。' : '')
      + (config === BUSINESS.returnItems ? ' 每张退货单的结算总额仅在首个商品行列示，跨页不重复。' : '')
      + (target.finance ? (fullAccount ? ' 银行账号按权限导出。' : ' 银行账号已按权限脱敏。') : '');
    subtitle.font = { name: 'Microsoft YaHei', size: 10, color: { argb: 'FF5B6573' } }; sheet.getRow(2).height = 22;
    const header = sheet.getRow(4); header.values = config.columns.map(column => column.header);
    header.height = reportLayout.rowHeight(header.values.slice(1), target.columnWidths, 27);
    header.eachCell(cell => { cell.font = { name: 'Microsoft YaHei', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } }; cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }; });
    sheet.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: config.columns.length } };
    sheet.headerFooter.oddFooter = '第 &P 页，共 &N 页';
    for (let index = 1; index <= 4; index++) sheet.getRow(index).commit();
  };
  for (const [key, config] of [...(business ? Object.entries(BUSINESS) : []), ...(finance ? Object.entries(FINANCE) : [])]) {
    if (key === 'overviewByCurrency') continue;
    targets[key] = { config, count: 0, part: 0, finance: Boolean(FINANCE[key]) }; openSheet(targets[key]);
  }
  const prepareSheet = target => {
    if (target.config === BUSINESS.inventory) reportLayout.addLowStockFormatting(target.sheet, { endRow: 4 + target.pageRows });
  };
  let previousReturnSettlementKey = null;
  const append = (key, source) => {
    if (closed) throw new Error('日报文件已关闭。'); if (streamError) throw streamError;
    const target = targets[key]; if (!target) throw new Error('未知日报工作表：' + key);
    let separator = target.config.groupOrders && target.pageRows > 0;
    // Count physical rows, including the empty row separating orders. Never
    // leave an empty separator at the beginning or end of a rollover sheet.
    if (target.pageRows + 1 + (separator ? 1 : 0) > dataRowLimit) { prepareSheet(target); target.sheet.commit(); target.part++; openSheet(target); separator = false; }
    if (separator) { const gap = target.sheet.addRow([]); gap.height = 12; gap.commit(); target.pageRows++; }
    target.count++; target.pageRows++;
    const currencyCode = source.currencyCode || source.currency;
    let rowSource = source;
    if (key === 'returnItems') {
      const settlementKey = String(source.returnId || source.returnNo || '');
      if (settlementKey && previousReturnSettlementKey === settlementKey) {
        rowSource = { ...source, grossReturnAmount: '', receivableReduction: '', returnAccountCreditAmount: '', offlineRefundAmount: '',
          commissionBenefitRetained: '', commissionBalanceRestored: '' };
      }
      previousReturnSettlementKey = settlementKey;
    }
    let index = target.count;
    if (key === 'customers') { index = (rowsByCurrency.get(currencyCode) || 0) + 1; rowsByCurrency.set(currencyCode, index); }
    const values = target.config.columns.map(column => column.key === 'index' ? index : rowSource[column.key] ?? '');
    const row = target.sheet.addRow(values);
    row.height = reportLayout.rowHeight(values, target.columnWidths);
    target.config.columns.forEach((column, offset) => {
      const cell = row.getCell(offset + 1), money = column.type === 'money' || column.type === 'metric' && rowSource.isMoney;
      if (money) Object.assign(cell, moneyCell(rowSource[column.key], currencyCode));
      else if (['integer','decimal','percent','metric'].includes(column.type)) {
        Object.assign(cell, numericCell(cell.value, column.type === 'percent' ? '0.00%' : column.type === 'decimal' ? '0.00' : '#,##0'));
      }
      cell.font = { name: 'Microsoft YaHei', size: 10, color: { argb: typeof cell.value === 'number' && cell.value < 0 ? 'FFC00000' : 'FF243447' } };
      cell.alignment = { vertical: 'middle', horizontal: money ? 'right' : reportLayout.cellAlignment(column, cell.value), wrapText: true };
      if (target.count % 2 === 0) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F7FA' } };
      if (target.config.groupOrders) cell.border = reportLayout.border('single', offset + 1, target.config.columns.length);
      else cell.border = reportLayout.rowBorder();
    });
    row.commit();
  };
  const drain = async () => { await new Promise(resolve => setImmediate(resolve)); if (streamError) throw streamError;
    if (workbook.stream.writableNeedDrain) await once(workbook.stream, 'drain'); if (streamError) throw streamError; };
  const transaction = row => ({ ...row, currencyCode: row.currency,
    typeLabel: ({ income: '收入', expense: '支出', transfer_in: '转账转入', transfer_out: '转账转出', reconciliation: '对账调整', reversal: '反向冲销' })[row.transactionType] || row.transactionType,
    description: [...new Set([row.purpose, row.note].map(value => String(value || '').trim()).filter(Boolean))].join('；') });
  return {
    get sheets() { return [...names]; },
    async appendBusinessBatch(batch) {
      if (batch.amountFormatVersion !== 2 || batch.amountEncoding !== 'decimal' || !Object.hasOwn(BUSINESS, batch.section) || !Array.isArray(batch.rows)) throw new Error('日报金额或分页格式无效。');
      if (!business) throw new Error('当前文件不包含经营报表。');
      for (const row of batch.rows) {
        if (batch.section === 'overviewByCurrency') dashboard.append(row);
        else append(batch.section, row);
      }
      // Close the small summary before writing large detail sheets, allowing
      // the ZIP writer to drain rather than buffering later worksheet data.
      if (batch.section === 'overviewByCurrency' && batch.processed >= batch.total) dashboard.finish();
      await drain();
    },
    async appendFinanceBatch(rows, metadata = {}) {
      if (metadata.amountFormatVersion !== 2 || metadata.amountEncoding !== 'decimal') throw new Error('资金日报必须使用带币种的十进制金额。');
      for (const source of rows) {
        const row = transaction(source);
        if (['income','transfer_in'].includes(row.transactionType)) append('income', row);
        if (['expense','transfer_out','reversal','reconciliation'].includes(row.transactionType)) append('expense', row);
        if (['transfer_in','transfer_out'].includes(row.transactionType)) append('transfer', row);
      }
      await drain();
    },
    async finishFinance(data) {
      if (data.amountFormatVersion !== 2 || data.amountEncoding !== 'decimal') throw new Error('资金日报金额格式无效。');
      for (const row of data.accounts || []) append('accounts', { ...row, currencyCode: row.currency, typeLabel: row.accountType === 'cash' ? '现金账户' : '银行账户',
        accountLabel: row.accountType === 'cash' ? '现金账户' : fullAccount === true && row.accountNumber ? row.accountNumber : `****${row.accountLast4 || String(row.accountNumber || '').slice(-4)}`, statusLabel: row.status === 'archived' ? '已归档' : '启用' });
      for (const row of data.reconciliations || []) append('reconciliations', { ...row, currencyCode: row.currency });
      for (const row of data.summaries || []) append('summaries', { ...row, currencyCode: row.currency });
      await drain();
    },
    async finalize() {
      if (closed) throw new Error('日报文件已关闭。'); if (streamError) throw streamError;
      dashboard?.finish(); for (const target of Object.values(targets)) prepareSheet(target);
      await workbook.commit(); closed = true; if (streamError) throw streamError;
      await require('./report-charts').addReportCharts(filename, dashboard?.charts || [], { assertCurrent });
      return [...names];
    },
    async abort() {
      if (closed) return; closed = true;
      try { workbook.zip?.abort?.(); } catch {}
      if (workbook.stream.closed) return;
      const stopped = new Promise(resolve => workbook.stream.once('close', resolve));
      workbook.stream.destroy(); await stopped;
    }
  };
}
module.exports = { createTodayReportWriter, moneyCell, numericCell, BUSINESS, FINANCE };
