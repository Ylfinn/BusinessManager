'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(child.status ?? 1);
}
const { decodeMoneyActionPayload } = require('../src/store/money-runtime');
const actionName = 'desktop-goods-batch-update';
const report = { native, checks: [] };
let fixture, sequence = 0;
async function check(name, run) {
  try { report.checks.push({ name, passed: true, evidence: await run() }); }
  catch (error) { report.checks.push({ name, passed: false, error: { code: error.code, message: error.message, stack: error.stack } }); }
}
(async () => {
  await check('Only the owning batch action decodes the nested fixed amount once', () => {
    const context = { amountFormatVersion: 2, currencyCode: 'USD', purpose: 'business' };
    const raw = { field: 'price', adjustment: { priceMode: 'amount', value: '0.50' } };
    const decoded = decodeMoneyActionPayload(actionName, raw, context);
    assert.equal(decoded.adjustment.value, 50);
    assert.equal(decodeMoneyActionPayload(actionName, decoded, context), decoded);
    const unrelated = decodeMoneyActionPayload('desktop-goods-save', { adjustment: { field: 'price', priceMode: 'amount', value: '0.50', amountFields: ['value'] } }, context);
    assert.equal(unrelated.adjustment.value, '0.50');
    const scalar = decodeMoneyActionPayload(actionName, { field: 'price', adjustment: { priceMode: 'multiplier', value: 1.075, amountFields: ['value'], purpose: 'cash' } }, context);
    assert.equal(scalar.adjustment.value, 1.075);
    return { decodedMinor: 50, multiplier: 1.075 };
  });
  await check('Legacy NGN batch prices keep major-unit rounding and clamping', () => {
    const data = { configs: [{ code: 'currency_code', value: 'NGN' }], goodsCategories: [{ id: 1, name: 'Legacy' }],
      goods: [{ id: 1, categoryId: 1, name: 'Legacy', size: '8', color: 'NATURE', originalPrice: 1000, price: 1000, discount: 1, stock: 5 }] };
    const mutate = (adjustment, field = 'price') => require('../src/shared/mobile-order').applyDesktopGoodsBatchUpdateMutation(data, { goodsIds: [1], field, adjustment });
    mutate({ priceMode: 'amount', value: 100 }); assert.equal(data.goods[0].originalPrice, 1100);
    mutate({ priceMode: 'multiplier', value: 1.075 }); assert.equal(data.goods[0].originalPrice, 1200);
    mutate({ value: 0.333 }, 'discount'); assert.equal(data.goods[0].price, 400);
    mutate({ priceMode: 'amount', value: -10000 }); assert.equal(data.goods[0].originalPrice, 0);
    assert.equal(data.goods[0].stock, 5); assert.notEqual(data.goods[0].amountFormatVersion, 2);
    return { currency: 'NGN', clamped: 0, majorUnits: true };
  });
  fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', native });
  const store = fixture.store; report.engine = store.databaseEngineStatus();
  assert.equal(report.engine.active, native ? 'native' : 'sqljs');
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  const configure = async currency => {
    const config = JSON.parse(fixture.readTable('system_config').find(row => row.code === 'currency_code').payload_json);
    try { await action('desktop-system-record-save', { ...config, entity: 'configs', value: currency }); }
    catch (error) {
      if (error.code !== 'BUSINESS_CURRENCY_LOCKED') throw error;
      require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(fixture.file, currency);
    }
  };
  const read = id => require('./fixtures/normalized-goods-oracle.cjs').normalizedGoodsForOracle(fixture, fixture.readTable('goods').find(row => row.id === id));
  const create = async (currency, originalPrice = currency === 'USD' ? '10.00' : '1000') => {
    await configure(currency);
    const group = await action('desktop-goods-category-save', { name: 'Backend batch ' + (++sequence) });
    const saved = await action('desktop-goods-save', { categoryId: group.id, name: 'Batch product', size: '8', color: 'NATURE', originalPrice, stock: 5 });
    return read(saved.id);
  };
  const batch = (goodsIds, adjustment, currencyCode, field = 'price', extra = {}) => action(actionName, { goodsIds, field, adjustment, ...(currencyCode ? { currencyCode } : {}), ...extra });
  const state = () => Object.fromEntries(['goods', 'goods_currency_price', 'goods_price_history', 'stock_history', 'audit_log', 'dashboard_revision'].map(table => [table, fixture.readTable(table)]));
  for (const [currency, value, expected] of [['USD', '100.00', 11000], ['USD', '0.50', 1050], ['NGN', '1000', 200000], ['XOF', '1000', 2000]]) {
    await check('Fixed ' + currency + ' decimal wire amount', async () => {
      const goods = await create(currency);
      await batch([goods.id], { priceMode: 'amount', value }, currency);
      const current = read(goods.id);
      assert.equal(current.originalPrice, expected); assert.equal(current.currencyCode, currency); assert.equal(current.stock, 5);
      return { expected, actual: current.originalPrice, currency };
    });
  }
  await check('Explicit fixed USD edit keeps USD snapshots under an XOF company', async () => {
    const goods = await create('USD'); await configure('XOF');
    await batch([goods.id], { priceMode: 'amount', value: '0.50' }, 'USD');
    const current = read(goods.id); assert.equal(current.originalPrice, 1050); assert.equal(current.currencyCode, 'USD');
    const history = fixture.readTable('goods_price_history').map(row => JSON.parse(row.payload_json)).find(row => row.goodsId === goods.id && row.sourceNo === 'goods_batch');
    assert(history); assert.equal(history.currencyCode, 'USD'); assert.equal(history.amountFormatVersion, 2);
    assert.equal(history.beforeOriginalPrice, 1000); assert.equal(history.afterOriginalPrice, 1050); assert.notEqual(history.currencyProfileCreated, true);
    return history;
  });
  await check('Business precision cannot be relaxed by request flags', async () => {
    const goods = await create('NGN'), before = state();
    await assert.rejects(batch([goods.id], { priceMode: 'amount', value: '50', amountFields: [], purpose: 'cash' }, 'NGN', 'price', { purpose: 'cash', amountFields: [] }), /整数倍/);
    assert.deepEqual(state(), before);
    return { rejected: 'NGN 50', unchanged: true };
  });
  await check('Excess decimal precision and missing amounts reject without writes', async () => {
    const goods = await create('USD');
    for (const value of ['0.005', '', null]) {
      const before = state(); await assert.rejects(batch([goods.id], { priceMode: 'amount', value }, 'USD')); assert.deepEqual(state(), before);
    }
    const xof = await create('XOF'), before = state();
    await assert.rejects(batch([xof.id], { priceMode: 'amount', value: '0.5' }, 'XOF')); assert.deepEqual(state(), before);
    return { unchanged: true };
  });
  await check('Mixed fixed currencies reject atomically even with confirmation flags', async () => {
    const usd = await create('USD'), xof = await create('XOF'), before = state();
    await assert.rejects(batch([usd.id, xof.id], { priceMode: 'amount', value: '1.00' }, 'USD', 'price', { confirmCurrencyConfiguration: true }), { code: 'GOODS_BATCH_CURRENCY_MISMATCH', message: /币种/ });
    assert.deepEqual(state(), before);
    return { unchanged: true };
  });
  await check('Mixed multipliers and discounts use each SKU policy and exact rounding', async () => {
    const usd = await create('USD'), ngn = await create('NGN'), xof = await create('XOF'); await configure('USD');
    const goods = [usd, ngn, xof];
    await batch(goods.map(row => row.id), { priceMode: 'multiplier', value: 1.075 });
    const multiplied = goods.map(row => read(row.id));
    assert.deepEqual(multiplied.map(row => row.originalPrice), [1075, 110000, 1075]);
    assert.deepEqual(multiplied.map(row => row.currencyCode), ['USD', 'NGN', 'XOF']);
    await batch(goods.map(row => row.id), { value: 0.333 }, undefined, 'discount');
    const discounted = goods.map(row => read(row.id));
    assert.deepEqual(discounted.map(row => row.originalPrice), [1075, 110000, 1075]);
    assert.deepEqual(discounted.map(row => row.price), [358, 40000, 358]);
    assert.deepEqual(discounted.map(row => row.stock), [5, 5, 5]);
    const history = fixture.readTable('goods_price_history').map(row => JSON.parse(row.payload_json)).filter(row => goods.some(goods => goods.id === row.goodsId) && row.sourceNo === 'goods_batch');
    assert.equal(history.length, 6);
    for (const row of history) {
      const owner = goods.find(goods => goods.id === row.goodsId);
      assert.equal(row.currencyCode, owner.currencyCode); assert.equal(row.amountFormatVersion, 2); assert.notEqual(row.currencyProfileCreated, true);
    }
    return { multiplied: multiplied.map(row => row.originalPrice), discounted: discounted.map(row => row.price), historyRows: history.length };
  });
  await check('Negative price changes clamp to zero and zero remains valid', async () => {
    const goods = await create('USD');
    await batch([goods.id], { priceMode: 'amount', value: '-100.00' }, 'USD'); assert.equal(read(goods.id).originalPrice, 0);
    await batch([goods.id], { priceMode: 'amount', value: '0.00' }, 'USD'); assert.equal(read(goods.id).originalPrice, 0);
    const other = await create('USD'); await batch([other.id], { priceMode: 'multiplier', value: -1 }); assert.equal(read(other.id).originalPrice, 0);
    assert.equal(read(goods.id).stock, 5); assert.equal(read(other.id).stock, 5);
    return { clamped: 0, zeroAccepted: true };
  });
  await check('Later target overflow rolls back the whole price action', async () => {
    const first = await create('USD'), last = await create('USD', '90071992547409.91'), before = state();
    await assert.rejects(batch([first.id, last.id], { priceMode: 'amount', value: '0.01' }, 'USD'), { code: 'NUMERIC_VALUE_INVALID', message: /安全|范围/ });
    assert.deepEqual(state(), before);
    return { unchanged: true };
  });
  report.passed = report.checks.every(row => row.passed);
  console.log(JSON.stringify({ evidence: fixture.root, engine: report.engine.active, checks: report.checks.map(({ name, passed }) => ({ name, passed })) }, null, 2));
  assert(report.passed, 'Money batch backend regression failed'); console.log('MONEY_BATCH_BACKEND_REGRESSION_PASS');
})().catch(error => { report.error = error.stack; console.error(error.stack); process.exitCode = 1; })
  .finally(() => { if (fixture) fs.writeFileSync(path.join(fixture.root, 'money-batch-backend-report.json'), JSON.stringify(report, null, 2) + '\n'); });
