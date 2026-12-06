'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
const assert = require('node:assert/strict'), crypto = require('node:crypto');
const money = require('../src/shared/money');
const { source, sourcePath } = require('./fixtures/renderer-review-source.cjs')();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-finance-display-'));
const report = { sourcePath, sourceSha256: crypto.createHash('sha256').update(source).digest('hex'), checks: [] };
function fixture() {
  const nodes = [];
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.innerHTML = ''; this.dataset = {}; this.style = {}; this.classList = { add() {}, remove() {}, toggle() {} }; nodes.push(this); }
    append(...children) { this.children.push(...children); }
    appendChild(child) { this.children.push(child); return child; }
    querySelector() { return null; }
    setAttribute() {}
  }
  const context = { document: { createElement: tag => new Element(tag) }, dom: { filters: new Element('div'), actions: new Element('div'), stats: new Element('div'),
      tableWrap: new Element('div'), tableHead: new Element('thead'), tableBody: new Element('tbody') },
    state: { financePeriodMonth: '2026-10' }, window: { desktopAPI: {} }, text: value => String(value ?? ''), escapeHtml: value => String(value ?? ''),
    money: (value, currency = 'USD') => money.minorToDecimal(Number(value || 0), currency),
    financePeriodAccountCaption: row => row.accountName, current: true, renderTaskIsCurrent: () => context.current, nodes };
  vm.createContext(context);
  for (const name of ['financePeriodSnapshotTable','renderFinanceUtilityPage','renderFinancePeriodsPage']) {
    vm.runInContext(source.match(new RegExp('(?:async )?function ' + name + '\\([^]*?\\n\\}'))[0], context);
  }
  return context;
}
async function check(name, run) {
  try { report.checks.push({ name, passed: true, evidence: await run() }); }
  catch (error) { report.checks.push({ name, passed: false, error: error.stack }); }
}
(async () => {
  await check('period snapshots format each row currency, including zero-digit XOF', () => {
    const context = fixture();
    for (const [currency, value] of [['XOF',1234],['USD',1234],['NGN',10000],['XOF',-1234]]) {
      const row = { accountName: 'Fixture ' + currency, currency, carriedOpeningBalance: value, closingBalance: value };
      const result = context.financePeriodSnapshotTable({ rows: [row] });
      const cells = result.children[0].children[0].children[0].children;
      const expected = Number(money.minorToDecimal(value, currency));
      assert.equal(Number(cells[2].textContent.replaceAll(',', '')), expected, currency + ' opening balance');
      assert.equal(Number(cells[9].textContent.replaceAll(',', '')), expected, currency + ' closing balance');
    }
    return { currencies: ['XOF','USD','NGN'], positiveAndNegative: true };
  });
  await check('transfer account cards preserve zero-digit currency amounts', async () => {
    const context = fixture();
    context.financeReferenceData = async () => ({ accounts: [{ id: 1, name: 'XOF bank', status: 'active', currency: 'XOF', balance: 1234 }], settings: {} });
    await context.renderFinanceUtilityPage({ id: 'financeTransfer', title: 'Transfer' }, 1, 'financeTransfer');
    const card = context.nodes.find(node => node.className === 'finance-balance-card');
    assert(card); assert.match(card.innerHTML, /XOF 1234(?:\.0+)?<\/strong>/);
    return { rendered: card.innerHTML };
  });
  await check('commission settlement account options use account currency', async () => {
    const context = require('./fixtures/renderer-review-runtime.cjs')(require('./fixtures/renderer-review-source.cjs')());
    context.userHasPermission = () => true;
    context.commissionQuery = async () => ({ rows: [{ id: 1, name: 'XOF bank', status: 'active', currency: 'XOF', balance: 1234 }] });
    context.commissionMoney = (value, code) => context.currencyMoneyFor(value, code);
    context.loadFunctions('openCommissionPayableSettlement');
    await context.openCommissionPayableSettlement({ id: 1, payableNo: 'PAYABLE', customerName: 'Fixture', currencyCode: 'XOF', netPayable: 100 });
    const label = context.state.modal.fields.find(field => field.key === 'financeAccountId').options[1].label;
    assert.match(label, /XOF 1234(?:\.0+)?$/);
    return { label };
  });
  await check('payment confirmation tender lines use tender currency', () => {
    const context = require('./fixtures/renderer-review-runtime.cjs')(require('./fixtures/renderer-review-source.cjs')());
    context.loadFunctions('paymentConfirmMessage', 'orderRemainingAmount');
    context.commissionOrderRuleLock = () => ({ ruleName: 'Fixture', versionLabel: 'v1', typeLabel: 'Fixture', sourceLabel: 'Fixture' });
    context.financePaymentAccountLabel = () => '';
    const text = context.paymentConfirmMessage({ orderNo: 'XOF-ORDER', currencyCode: 'XOF', payableAmount: 2000 },
      { cashAmount: 1234, total: 1234 }, [{ currency: 'XOF', method: 'Cash', amount: 1234 }]);
    assert.match(text, /Cash · XOF 1234(?:\.0+)?\n/);
    return { text };
  });
  for (const name of ['renderFinancePeriodsPage','renderFinanceUtilityPage']) {
    await check(name + ' cannot publish a stale error into another page', async () => {
      const context = fixture(); let reject;
      const pending = new Promise((_resolve, fail) => { reject = fail; });
      context.financeReferenceData = () => pending;
      context.window.desktopAPI.queryDatabaseList = () => pending;
      const moduleId = name === 'renderFinancePeriodsPage' ? 'financePeriods' : 'financeTransfer';
      const work = context[name]({ id: moduleId }, 1, moduleId);
      context.current = false; context.dom.stats.innerHTML = 'NEW_PAGE_SENTINEL';
      reject(new Error('Old page request failed')); await work;
      assert.equal(context.dom.stats.innerHTML, 'NEW_PAGE_SENTINEL');
      return { newerPagePreserved: true };
    });
    await check(name + ' still shows a current request error', async () => {
      const context = fixture();
      context.financeReferenceData = async () => { throw new Error('Current request failed'); };
      context.window.desktopAPI.queryDatabaseList = context.financeReferenceData;
      const moduleId = name === 'renderFinancePeriodsPage' ? 'financePeriods' : 'financeTransfer';
      await context[name]({ id: moduleId }, 1, moduleId);
      assert.match(context.dom.stats.innerHTML, /Current request failed/);
      return { currentErrorVisible: true };
    });
  }
  report.passed = report.checks.every(item => item.passed);
  fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ evidence: root, checks: report.checks.map(({ name, passed }) => ({ name, passed })) }, null, 2));
  assert(report.passed, 'Renderer finance display or stale-error regression failed');
  console.log('RENDERER_FINANCE_DISPLAY_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
