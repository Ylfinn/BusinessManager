'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(child.status ?? 1);
}
const source = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
const wire = require('../src/shared/money-wire');
let fixture;
const report = { sourceSha256: crypto.createHash('sha256').update(source).digest('hex'),
  sharedSourceSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '../src/shared/mobile-order.js'))).digest('hex'), mutations: [] };
class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.dataset = {}; this.style = {}; this.attributes = {}; }
  appendChild(child) { this.children.push(child); return child; }
  append(...children) { children.forEach(child => this.appendChild(child)); }
  setAttribute(key, value) { this.attributes[key] = String(value); }
}
(async () => {
  fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', native, completeOnboarding: true });
  const store = fixture.store, action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  report.engine = store.databaseEngineStatus();
  const category = await action('desktop-goods-category-save', { name: 'Status freshness' });
  const created = await action('desktop-goods-save', { categoryId: category.id, name: 'Status goods', size: '8', color: 'NATURE',
    originalPrice: '100', stock: 50, warn: 5, customerCommissionRate: 0.01, promoted: 1 });
  const read = () => JSON.parse(fixture.readTable('goods').find(row => row.id === created.id).payload_json);
  const cached = read();
  // This mirrors a second writer followed by a metadata-only bootstrap and a
  // fresh paged list. The renderer's hot goods cache still has the older row.
  await action('desktop-inventory-save', { isRestock: true, asDraft: false, owner: 'admin', items: [{ goodsId: created.id, quantity: 25 }] });
  const restocked = read();
  await action('desktop-goods-save', { ...restocked, originalPrice: '200.25', price: '200.25', warn: 30, customerCommissionRate: 0.25, promoted: 1 });
  const freshPageRow = read(), stockHistoryBefore = fixture.readTable('stock_history').length;
  assert.equal(freshPageRow.stock, 75); assert.equal(freshPageRow.originalPrice, 20025);
  const context = { state: { fullDataLoaded: false, currentUser: { username: 'admin' }, goodsMaintainSelectedIds: new Set(), data: { goods: [cached], __revision: 42 } },
    window: { desktopAPI: {} }, orderLineDisplayName: row => row.name,
    goodsStatusActive: row => row.status !== '禁用', confirmRiskAction: async () => true,
    onboardingSandboxActive: () => false, applyDatabaseMutationResult() {}, renderTableAndStats() {}, console };
  context.window.desktopAPI.mutateDatabase = async mutation => {
    report.mutations.push({ action: mutation.action, fields: Object.keys(mutation.payload), baseRevision: mutation.meta.baseRevision });
    return action(mutation.action, wire.transform(mutation.payload, { currencyCode: freshPageRow.currencyCode, input: true }));
  };
  vm.createContext(context);
  for (const name of ['mutateDesktopGoodsSave','toggleGoodsStatus']) {
    const fn = source.match(new RegExp('(?:async )?function ' + name + '\\([^]*?\\n\\}'));
    assert(fn, name); vm.runInContext(fn[0], context);
  }
  await context.toggleGoodsStatus(freshPageRow);
  const after = read();
  report.before = { cached, freshPageRow, stockHistoryCount: stockHistoryBefore };
  report.after = { row: after, stockHistoryCount: fixture.readTable('stock_history').length };
  assert.equal(after.stock, 75, 'Changing availability must not overwrite a newer stock receipt with the hot-cache value');
  for (const key of ['originalPrice','price','warn','customerCommissionRate','promoted','currencyCode','categoryId','name','size','color']) {
    assert.equal(after[key], freshPageRow[key], 'Availability changes must preserve authoritative ' + key);
  }
  assert.equal(after.status, '禁用'); assert.equal(report.after.stockHistoryCount, stockHistoryBefore);
  assert.equal(report.mutations[0].action, 'desktop-goods-save', 'Keep the existing permission and mutation contract');
  assert.deepEqual(report.mutations[0].fields.filter(key => !['id','status','moduleId','actor'].includes(key)), [], 'Only the intended availability field crosses the mutation boundary');
  await context.toggleGoodsStatus(after);
  const enabled = read(); assert.equal(enabled.status, '启用'); assert.equal(enabled.promoted, 1); assert.equal(enabled.stock, 75);
  const config = JSON.parse(fixture.readTable('system_config').find(row => row.code === 'currency_code').payload_json);
  await assert.rejects(action('desktop-system-record-save', { ...config, entity: 'configs', value: 'NGN' }), { code: 'BUSINESS_CURRENCY_LOCKED' });
  require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(fixture.file, 'NGN');
  const listed = await store.queryDatabaseList({ module: 'goodsMaintain', filters: { categoryId: category.id }, page: 1, pageSize: 30 });
  const dollarRow = listed.rows.find(row => row.id === created.id); assert.equal(dollarRow.currencyCode, 'USD');
  Object.assign(context, { Node: Element, document: { createElement: tag => new Element(tag) },
    ensureGoodsMaintainSelection: () => category.id, isHistoricalInvalidGoodsSize: () => false,
    goodsFullDisplayName: row => row.name, percentRateText: rate => String(rate * 100) + '%',
    text: value => String(value ?? ''), displayLabelText: value => value, goodsStatusLabel: row => row.status === '禁用' ? '下架' : '在售',
    currencyMoney: value => '₦ ' + Number(value) / 100,
    currencyMoneyFor: (value, code) => (code === 'USD' ? '$ ' : '₦ ') + Number(value) / 100,
    documentCurrencyCode: row => row.currencyCode || 'NGN' });
  for (const name of ['goodsStatusBadge','promotedBadge','goodsMaintainButton','renderGoodsMaintainProductRow']) {
    vm.runInContext(source.match(new RegExp('(?:async )?function ' + name + '\\([^]*?\\n\\}'))[0], context);
  }
  const rendered = context.renderGoodsMaintainProductRow({ id: 'goodsMaintain' }, dollarRow, 1, false, false);
  report.currencyDisplay = { company: 'NGN', goods: dollarRow.currencyCode, priceCell: rendered.children[6].textContent };
  assert.equal(report.currencyDisplay.priceCell, '$ 200.25', 'The maintenance row must retain the saved goods currency after the company currency changes');
  await context.toggleGoodsStatus(dollarRow);
  assert.equal(read().price, 20025, 'A status-only save cannot requantize historical USD cents in the new NGN company currency');
  assert.equal(read().currencyCode, 'USD');
  report.passed = true; console.log('RENDERER_GOODS_STATUS_PASS');
})().catch(error => { report.passed = false; report.error = error.stack; console.error(error.stack); process.exitCode = 1; })
  .finally(() => { if (fixture) { fs.writeFileSync(path.join(fixture.root, 'goods-status-report.json'), JSON.stringify(report, null, 2)); console.log('Evidence: ' + fixture.root); } });
