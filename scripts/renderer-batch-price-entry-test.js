'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), crypto = require('node:crypto'), Module = require('node:module');
const assert = require('node:assert/strict');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(child.status ?? 1);
}
const backendIndex = process.argv.indexOf('--backend-candidate'), backendHashes = {};
if (backendIndex >= 0) {
  const directory = path.resolve(process.argv[backendIndex + 1]);
  for (const relative of ['src/store/money-runtime.js', 'src/shared/mobile-order.js']) {
    const filename = path.join(__dirname, '..', relative), bytes = fs.readFileSync(path.join(directory, path.basename(relative)));
    const replacement = new Module(filename, module); replacement.filename = filename; replacement.paths = Module._nodeModulePaths(path.dirname(filename));
    replacement._compile(bytes.toString('utf8'), filename); require.cache[filename] = replacement;
    backendHashes[relative] = crypto.createHash('sha256').update(bytes).digest('hex');
  }
}
const source = require('./fixtures/renderer-review-source.cjs')(), runtime = require('./fixtures/renderer-review-runtime.cjs');
const report = { sourcePath: source.sourcePath, sourceSha256: source.sourceSha256, native, backendHashes, checks: [] };
let fixture, sequence = 0;
async function check(name, run) {
  try { report.checks.push({ name, passed: true, evidence: await run() }); }
  catch (error) { report.checks.push({ name, passed: false, error: { code: error.code, message: error.message, stack: error.stack } }); }
}
(async () => {
  fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', native });
  const store = fixture.store; report.engine = store.databaseEngineStatus();
  assert.equal(report.engine.active, native ? 'native' : 'sqljs');
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  const revision = () => Number(fixture.readTable('dashboard_revision')[0].revision);
  const configure = async currency => {
    const config = JSON.parse(fixture.readTable('system_config').find(row => row.code === 'currency_code').payload_json);
    await action('desktop-system-record-save', { ...config, entity: 'configs', value: currency });
  };
  const read = id => require('./fixtures/normalized-goods-oracle.cjs').normalizedGoodsForOracle(fixture, fixture.readTable('goods').find(row => row.id === id));
  const create = async currency => {
    await configure(currency);
    const group = await action('desktop-goods-category-save', { name: 'Batch UI ' + (++sequence) });
    const saved = await action('desktop-goods-save', { categoryId: group.id, name: 'Batch product', size: '8', color: 'NATURE',
      originalPrice: currency === 'USD' ? '10.00' : '1000', stock: 5 });
    return { group, row: read(saved.id) };
  };
  async function contextFor(company, group, targets) {
    const context = runtime(source, { currency: company, data: { goods: targets, __revision: revision() } });
    Object.assign(context, { runtimeDataCount: () => targets.length, currentModule: () => ({ id: 'goodsMaintain' }),
      goodsMaintainBatchTargets: () => targets, onboardingSandboxRejectDisallowedWrite() {},
      CURRENCY_SYMBOL_PRESETS: ['USD', 'NGN', 'XOF'].map(value => ({ value, label: value })),
      attempts: [], committed: [], applyDatabaseMutationResult: () => { context.state.data.__revision = revision(); } });
    context.state.goodsMaintainSelectedIds = new Set(targets.map(row => row.id));
    context.window.nativeDesktopAPI = {
      bootstrapDatabase: async () => ({ settings: { amountFormatVersion: 2, ledgerGeneration: 'batch-ui' }, configs: [{ code: 'currency_code', value: company }] }),
      mutateDatabase: async mutation => {
        assert.equal(Number(mutation.meta.baseRevision), revision());
        context.attempts.push(JSON.parse(JSON.stringify(mutation)));
        const result = await action(mutation.action, mutation.payload); context.committed.push(mutation.action); return { result };
      }
    };
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/renderer/money-api.js'), 'utf8'), context);
    await context.window.desktopAPI.bootstrapDatabase();
    for (const name of ['PRICE_BATCH_MODE_MULTIPLIER', 'PRICE_BATCH_MODE_AMOUNT', 'PRICE_BATCH_AMOUNT_MIN']) {
      vm.runInContext(source.source.match(new RegExp('^const ' + name + '.*$', 'm'))[0], context);
    }
    context.loadFunctions('batchGoodsPriceMode', 'batchGoodsDialogFields', 'batchGoodsDialogDefaults', 'setupBatchGoodsPriceModeControl',
      'batchGoodsAdjustment', 'batchGoodsMutationAdjustment', 'batchGoodsAdjustmentDescription', 'appendBatchGoodsTargetSummary',
      'openBatchGoodsDialog', 'mutateDesktopGoodsBatchUpdate');
    context.openBatchGoodsDialog('price', '批量设置价格');
    return context;
  }
  function enter(context, value, currency, multiplier = false) {
    const mode = context.dom.modalBody.querySelector('[data-key=priceMode]');
    mode.value = multiplier ? '按倍率调整' : '按金额增减'; mode.dispatchEvent({ type: 'change', target: mode });
    const control = context.dom.modalBody.querySelector('[data-key=currencyCode]');
    if (!multiplier) { assert(control, 'A fixed price adjustment must let the user select its currency'); control.value = currency; control.dispatchEvent({ type: 'change', target: control }); }
    const input = context.dom.modalBody.querySelector('[data-key=value]'); input.value = value;
    return { input, currencyField: context.dom.modalBody.querySelector('[data-field-key=currencyCode]') };
  }
  for (const [currency, value, expected] of [['USD', '100.00', 11000], ['USD', '0.50', 1050], ['NGN', '1000', 200000], ['XOF', '1000', 2000]]) {
    await check('Fixed ' + currency + ' ' + value, async () => {
      const { group, row } = await create(currency), context = await contextFor(currency, group, [row]);
      const controls = enter(context, value, currency);
      assert.equal(controls.currencyField.hidden, false);
      assert.equal(Number(controls.input.step), currency === 'USD' ? 0.01 : currency === 'NGN' ? 100 : 1);
      await context.state.modal.onSave(context.modalValue());
      assert.equal(context.committed.length, 1, context.notices.join('; '));
      const payload = context.attempts[0].payload;
      assert.equal(typeof payload.adjustment.value, 'string'); assert.equal(payload.currencyCode, currency);
      assert.equal(read(row.id).originalPrice, expected); assert.equal(read(row.id).currencyCode, currency); assert.equal(read(row.id).stock, 5);
      return { expected, actual: read(row.id).originalPrice, currency, adjustment: payload.adjustment };
    });
  }
  await check('Old USD price can be adjusted explicitly under XOF company', async () => {
    const { group, row } = await create('USD'); await configure('XOF');
    const context = await contextFor('XOF', group, [row]); enter(context, '0.50', 'USD');
    await context.state.modal.onSave(context.modalValue());
    assert.equal(context.committed.length, 1, context.notices.join('; ')); assert.equal(read(row.id).originalPrice, 1050); assert.equal(read(row.id).currencyCode, 'USD');
    return { amount: read(row.id).originalPrice, currency: 'USD' };
  });
  await check('Multiplier stays dimensionless and currency control is hidden', async () => {
    const { group, row } = await create('USD'); await configure('XOF');
    const context = await contextFor('XOF', group, [row]), controls = enter(context, '1.075', '', true);
    assert.equal(controls.currencyField.hidden, true);
    await context.state.modal.onSave(context.modalValue());
    assert.equal(context.committed.length, 1, context.notices.join('; ')); assert.equal(typeof context.attempts[0].payload.adjustment.value, 'number');
    assert.equal(read(row.id).originalPrice, 1075); return { multiplier: 1.075, actual: read(row.id).originalPrice };
  });
  await check('Invalid precision leaves the batch editable without dispatch', async () => {
    const { group, row } = await create('NGN'), context = await contextFor('NGN', group, [row]); enter(context, '50', 'NGN');
    await context.state.modal.onSave(context.modalValue());
    assert.equal(context.attempts.length, 0); assert(context.state.modal); assert(context.notices.length); assert.equal(read(row.id).originalPrice, 100000);
    return { notices: context.notices, dispatches: 0 };
  });
  await check('Mixed fixed-currency rejection is shown and keeps the selection', async () => {
    const usd = await create('USD'), xof = await create('XOF');
    const context = await contextFor('XOF', usd.group, [usd.row, xof.row]); enter(context, '1.00', 'USD');
    const before = [read(usd.row.id), read(xof.row.id)], beforeRevision = revision();
    await context.state.modal.onSave(context.modalValue());
    assert.equal(context.attempts.length, 1); assert.equal(context.committed.length, 0); assert(context.notices.some(text => text.includes('币种')));
    assert(context.state.modal); assert.equal(context.state.goodsMaintainSelectedIds.size, 2);
    assert.deepEqual([read(usd.row.id), read(xof.row.id)], before); assert.equal(revision(), beforeRevision);
    return { notices: context.notices, selected: 2, committed: 0 };
  });
  report.passed = report.checks.every(row => row.passed);
  console.log(JSON.stringify({ evidence: fixture.root, checks: report.checks.map(({ name, passed }) => ({ name, passed })) }, null, 2));
  assert(report.passed, 'Renderer batch-price entry regression failed'); console.log('RENDERER_BATCH_PRICE_ENTRY_PASS');
})().catch(error => { report.error = error.stack; console.error(error.stack); process.exitCode = 1; })
  .finally(() => { if (fixture) fs.writeFileSync(path.join(fixture.root, 'batch-price-ui-report.json'), JSON.stringify(report, null, 2) + '\n'); });
