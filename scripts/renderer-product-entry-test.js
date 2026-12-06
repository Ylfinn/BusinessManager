'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const assert = require('node:assert/strict');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(child.status ?? 1);
}
const sourceInfo = require('./fixtures/renderer-review-source.cjs')();
const createRuntime = require('./fixtures/renderer-review-runtime.cjs');
const money = require('../src/shared/money');
const report = { sourcePath: sourceInfo.sourcePath, sourceSha256: sourceInfo.sourceSha256, checks: [],
  limitations: ['Actual renderer handlers and money-api encoding with an isolated store; no authenticated IPC or GUI layout assertions.'] };
let fixture, sequence = 0;

async function check(name, run) {
  try { report.checks.push({ name, passed: true, evidence: await run() }); }
  catch (error) { report.checks.push({ name, passed: false, error: { code: error.code, message: error.message, stack: error.stack } }); }
}

(async () => {
  fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', native, completeOnboarding: true });
  const store = fixture.store;
  report.engine = store.databaseEngineStatus();
  assert.equal(report.engine.active, native ? 'native' : 'sqljs');
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  const revision = () => Number(fixture.readTable('dashboard_revision')[0].revision);
  const goodsOracle = row => require('./fixtures/normalized-goods-oracle.cjs').normalizedGoodsForOracle(fixture, row);
  const rowById = (table, id) => {
    const row = fixture.readTable(table).find(row => Number(row.id) === Number(id));
    if (table === 'goods') return goodsOracle(row);
    return { ...JSON.parse(row.payload_json), commissionRate: row.commission_rate };
  };
  const configureCurrency = async currency => {
    const record = JSON.parse(fixture.readTable('system_config').find(row => row.code === 'currency_code').payload_json);
    await action('desktop-system-record-save', { ...record, entity: 'configs', value: currency });
  };
  const category = async label => action('desktop-goods-category-save', { name: label + ' ' + (++sequence), parentId: 0 });
  const newGoods = async (currency, label, options = {}) => {
    await configureCurrency(currency);
    const group = await category(label);
    const saved = await action('desktop-goods-save', { categoryId: group.id, name: label + ' item', size: '8', color: 'NATURE',
      originalPrice: currency === 'XOF' ? '1234' : '12.34', stock: 50, warn: 5, customerCommissionRate: 0, ...options });
    return { group, row: rowById('goods', saved.id) };
  };
  async function runtime(currency, group, goods = [], salesReps = []) {
    const context = createRuntime(sourceInfo, { currency, data: { goods, salesReps, goodsCategories: [group], __revision: revision(),
      settings: { amountFormatVersion: 2, ledgerGeneration: 'product-entry-fixture' } } });
    Object.assign(context, {
      normalizeGoodsSize: value => String(value || '-'), isValidGoodsSize: value => value === '-' || /^\d+$/.test(String(value)),
      isHistoricalInvalidGoodsSize: () => false, leafCategoryOptions: () => [{ value: group.id, label: group.name }],
      categoryHasChildren: () => false, categoryGoodsName: () => group.name, categoryPath: () => group.name, goodsMaintainPath: () => group.name,
      goodsColorOptions: () => ['NATURE'], sizeOptions: () => ['8'], goodsFullDisplayName: row => row.name || group.name,
      shouldCheckGoodsSkuDuplicate: () => false, goodsIdentityChangeBlockReason: () => '', goodsIdentityChangeBlockReasonWithDatabase: async () => '',
      findDuplicateGoodsSku: () => null, goodsSkuKey: row => [row.categoryId, row.size, row.color].join('|'),
      goodsSkuLabel: row => row.name, goodsSkuDuplicateMessage: () => 'Unexpected duplicate',
      uniqueValues: values => [...new Set(values)], currentModule: () => ({ id: 'goodsManage' }),
      makeColorSelect: () => { const node = context.document.createElement('select'); node.value = 'NATURE'; return node; },
      makeSizeSelect: () => { const node = context.document.createElement('select'); node.value = '8'; return node; },
      makePercentInput: (value, className, role) => { const node = context.document.createElement('input'); node.value = String(value); node.className = className; node.dataset.role = role; return node; },
      applyMobileCredentialFields: async () => true, onboardingSandboxRejectDisallowedWrite() {},
      entitySchemas: { salesReps: { title: '销售代表' }, goods: { title: '商品' } },
      schemaFields: entity => entity === 'salesReps' ? [
        { key: 'name', label: '姓名', type: 'text' }, { key: 'phone', label: '电话', type: 'text' },
        { key: 'commissionRate', label: '提成', type: 'number' }, { key: 'baseSalary', label: '底薪', type: 'number' }
      ] : [],
      duplicateUniqueField: () => '', isSystemConfig: () => false,
      nativeMutations: [], committedMutations: [],
      applyDatabaseMutationResult: () => { context.state.data.__revision = revision(); }
    });
    context.window.nativeDesktopAPI = {
      bootstrapDatabase: async () => ({ settings: context.state.data.settings, configs: [{ code: 'currency_code', value: context.companyCurrency }] }),
      queryDatabaseList: async options => require('../src/shared/money-wire').envelope(await store.queryDatabaseList(options), context.companyCurrency),
      mutateDatabase: async mutation => {
        assert.equal(Number(mutation.meta.baseRevision), revision(), 'Renderer request must carry the actual current revision');
        context.nativeMutations.push(JSON.parse(JSON.stringify(mutation)));
        const result = await action(mutation.action, mutation.payload);
        context.committedMutations.push(mutation.action);
        return { result };
      }
    };
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/renderer/money-api.js'), 'utf8'), context);
    await context.window.desktopAPI.bootstrapDatabase();
    return context;
  }

  for (const [currency, display] of [['USD', '100'], ['USD', '12.34'], ['NGN', '100'], ['NGN', '10000'], ['XOF', '1234']]) {
    await check('CSV product price ' + currency + ' ' + display, async () => {
      await configureCurrency(currency);
      const group = await category('CSV ' + currency), context = await runtime(currency, group);
      context.loadFunctions('splitDelimitedLine', 'normalizeGoodsImportHeader', 'normalizeGoodsImportText', 'goodsImportCategoryLabels',
        'findGoodsImportCategories', 'goodsImportNumber', 'goodsImportBoolean', 'goodsImportStatus', 'parseGoodsImportRows', 'importGoodsRows', 'mutateDesktopGoodsImport');
      await context.importGoodsRows('category,name,size,color,price,stock,warn,discount,customerCommissionRate\n'
        + [group.id, 'CSV price item', '8', 'NATURE', display, '0', '0', '1', '0'].join(','));
      assert.equal(context.nativeMutations.length, 1, 'Valid CSV input must reach its single transaction');
      assert.equal(context.committedMutations.length, 1, JSON.stringify(context.notices));
      const row = fixture.readTable('goods').filter(row => row.category_id === group.id).map(goodsOracle)[0];
      assert(row, 'Imported product must exist');
      const expected = money.decimalToMinor(display, currency);
      assert.equal(row.originalPrice, expected, 'Stored price must equal the CSV display amount');
      assert.equal(row.currencyCode, currency);
      return { display, expected, actual: row.originalPrice, currency };
    });
  }

  for (const [currency, display] of [['USD', '100'], ['USD', '12.34'], ['NGN', '10000'], ['XOF', '1234']]) {
    await check('Bulk add product price ' + currency + ' ' + display, async () => {
      await configureCurrency(currency);
      const group = await category('Bulk add ' + currency), context = await runtime(currency, group);
      context.loadFunctions('openBatchAddGoodsDialog', 'mutateDesktopGoodsBatchAdd');
      context.openBatchAddGoodsDialog();
      context.dom.modalBody.querySelector("input[data-key='categoryId']").value = String(group.id);
      context.dom.modalBody.querySelector("input[data-role='price']").value = display;
      await context.state.modal.onSave();
      assert.equal(context.nativeMutations.length, 1);
      assert.equal(context.committedMutations.length, 1, JSON.stringify(context.notices));
      const row = fixture.readTable('goods').filter(row => row.category_id === group.id).map(goodsOracle)[0];
      assert(row); const expected = money.decimalToMinor(display, currency);
      assert.equal(row.originalPrice, expected, 'Stored price must equal the entered bulk-add amount');
      assert.equal(row.currencyCode, currency);
      return { display, expected, actual: row.originalPrice, currency };
    });
  }

  await check('Goods edit keeps USD cents under XOF company currency', async () => {
    const { group, row } = await newGoods('USD', 'Retain USD');
    await configureCurrency('XOF');
    const context = await runtime('XOF', group, [row]);
    context.loadFunctions('openGoodsEditor', 'mutateDesktopGoodsSave');
    context.openGoodsEditor({ id: 'goodsManage' }, row);
    context.dom.modalBody.querySelector('[data-key=warn]').value = '6';
    await context.state.modal.onSave(context.modalValue());
    const saved = rowById('goods', row.id);
    assert.equal(context.nativeMutations.length, 1);
    assert.equal(context.committedMutations.length, 1, JSON.stringify(context.notices));
    assert.equal(saved.originalPrice, 1234); assert.equal(saved.currencyCode, 'USD');
    assert.equal(saved.warn, 6);
    return { expected: 1234, actual: saved.originalPrice, currency: saved.currencyCode };
  });
  await check('Goods explicit currency change reaches the store', async () => {
    const { group, row } = await newGoods('USD', 'Switch to XOF');
    await configureCurrency('XOF');
    const context = await runtime('XOF', group, [row]);
    context.loadFunctions('openGoodsEditor', 'mutateDesktopGoodsSave');
    context.openGoodsEditor({ id: 'goodsManage' }, row);
    const toggle = context.dom.modalBody.querySelector('[data-key=confirmCurrencyConfiguration]');
    toggle.checked = true; toggle.onchange();
    context.dom.modalBody.querySelector('[data-key=price]').value = '2500';
    await context.state.modal.onSave(context.modalValue());
    assert.equal(context.committedMutations.length, 1, JSON.stringify(context.notices));
    const saved = rowById('goods', row.id);
    assert.equal(saved.currencyCode, 'XOF'); assert.equal(saved.originalPrice, 2500);
    return { actual: saved.originalPrice, currency: saved.currencyCode };
  });
  await check('Goods edit preserves a receipt after a later lightweight bootstrap', async () => {
    const { group, row } = await newGoods('USD', 'Stock preservation');
    const context = await runtime('USD', group, [row]);
    context.loadFunctions('openGoodsEditor', 'mutateDesktopGoodsSave', 'mergeBootstrapData');
    context.openGoodsEditor({ id: 'goodsManage' }, row);
    await action('desktop-inventory-save', { isRestock: true, asDraft: false, owner: 'admin', items: [{ goodsId: row.id, quantity: 25 }] });
    const stockHistoryCount = fixture.readTable('stock_history').length;
    // scheduleBootstrapReconciliation can finish while a modal is open. It
    // updates metadata/revision without replacing the non-bootstrap goods cache.
    context.boundRuntimeCache = () => {};
    context.mergeBootstrapData({ settings: context.state.data.settings, __revision: revision() }, { normalize: false });
    context.dom.modalBody.querySelector('[data-key=price]').value = '20.25';
    await context.state.modal.onSave(context.modalValue());
    assert.equal(context.committedMutations.length, 1, JSON.stringify(context.notices));
    const saved = rowById('goods', row.id);
    assert.equal(saved.stock, 75, 'Editing a price cannot discard the separately committed stock receipt');
    assert.equal(saved.originalPrice, 2025);
    assert.equal(fixture.readTable('stock_history').length, stockHistoryCount);
    return { stock: saved.stock, price: saved.originalPrice, currentRevisionGuardExercised: true };
  });

  for (const change of [false, true]) {
    await check('Salary currency ' + (change ? 'explicit change' : 'preservation') + ' under XOF company', async () => {
      await configureCurrency('USD');
      const group = await category('Salary context'), saved = await action('desktop-sales-rep-save', { name: 'Salary review ' + (++sequence), baseSalary: '123.45', commissionRate: 0 });
      const row = rowById('sales_representative', saved.id);
      await configureCurrency('XOF');
      const context = await runtime('XOF', group, [], [row]);
      context.loadFunctions('openEditor', 'mutateDesktopSalesRepSave');
      await context.openEditor({ id: 'salesRepManage', entity: 'salesReps' }, row);
      context.dom.modalBody.querySelector('[data-key=phone]').value = 'Reviewed phone';
      if (change) {
        const toggle = context.dom.modalBody.querySelector('[data-key=confirmCurrencyConfiguration]'); toggle.checked = true; toggle.onchange();
        context.dom.modalBody.querySelector('[data-key=baseSalary]').value = '2500';
      }
      await context.state.modal.onSave(context.modalValue());
      const after = rowById('sales_representative', row.id);
      assert.equal(context.nativeMutations.length, 1);
      assert.equal(context.committedMutations.length, 1, JSON.stringify(context.notices));
      assert.equal(after.currencyCode, change ? 'XOF' : 'USD');
      assert.equal(after.baseSalary, change ? 2500 : 12345);
      assert.equal(after.phone, 'Reviewed phone');
      return { baseSalary: after.baseSalary, currency: after.currencyCode };
    });
  }
  report.passed = report.checks.every(row => row.passed);
  console.log(JSON.stringify({ evidence: fixture.root, checks: report.checks.map(({ name, passed }) => ({ name, passed })) }, null, 2));
  assert(report.passed, 'Renderer product-entry regression failed');
  console.log('RENDERER_PRODUCT_ENTRY_PASS');
})().catch(error => { report.error = error.stack; console.error(error.stack); process.exitCode = 1; })
  .finally(() => { if (fixture) fs.writeFileSync(path.join(fixture.root, 'product-entry-report.json'), JSON.stringify(report, null, 2) + '\n'); });
