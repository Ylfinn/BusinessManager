'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(child.status ?? 1);
}
const wire = require('../src/shared/money-wire');
const sourceFiles = ['src/store/money-runtime.js', 'src/shared/mobile-order.js', 'src/renderer/app.js', 'scripts/money-goods-import-currency-regression-test.js'];
const hashes = () => Object.fromEntries(sourceFiles.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', file))).digest('hex')]));
const report = { native, sourceHashes: hashes(), checks: [] };
let fixture, sequence = 0;
async function check(name, run) {
  try { report.checks.push({ name, passed: true, evidence: await run() }); }
  catch (error) { report.checks.push({ name, passed: false, error: { code: error.code, message: error.message, stack: error.stack } }); }
}
(async () => {
  await check('Legacy import still uses normalized SKU and major-unit prices', () => {
    const data = { configs: [{ code: 'currency_code', value: 'NGN' }], goodsCategories: [{ id: 1, name: 'Legacy import' }],
      goods: [{ id: 1, categoryId: 1, name: 'Legacy', size: '8', color: 'NATURE', originalPrice: 1000, price: 1000, discount: 1, stock: 50 }] };
    const result = require('../src/shared/mobile-order').applyDesktopGoodsImportMutation(data, { records: [{ id: 999, categoryId: 1, name: 'Legacy', size: '08', color: ' nature ', originalPrice: 1000, stock: 60 }] });
    assert.equal(result.updated, 1); assert.equal(result.added, 0); assert.equal(data.goods[0].id, 1);
    assert.equal(data.goods[0].originalPrice, 1000); assert.equal(data.goods[0].stock, 60); assert.notEqual(data.goods[0].amountFormatVersion, 2);
    return { id: 1, originalPrice: 1000, stock: 60 };
  });
  fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', native });
  const store = fixture.store; report.engine = store.databaseEngineStatus(); assert.equal(report.engine.active, native ? 'native' : 'sqljs');
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  let company = 'USD';
  const configure = async currency => {
    const config = JSON.parse(fixture.readTable('system_config').find(row => row.code === 'currency_code').payload_json);
    try { await action('desktop-system-record-save', { ...config, entity: 'configs', value: currency }); }
    catch (error) {
      if (error.code !== 'BUSINESS_CURRENCY_LOCKED') throw error;
      require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(fixture.file, currency);
    }
    company = currency;
  };
  const read = id => require('./fixtures/normalized-goods-oracle.cjs').normalizedGoodsForOracle(fixture, fixture.readTable('goods').find(row => Number(row.id) === Number(id)));
  const category = async () => (await action('desktop-goods-category-save', { name: 'Import currency ' + (++sequence) })).id;
  const create = async (currency, options = {}) => {
    await configure(currency);
    const categoryId = options.categoryId || await category(), originalPrice = currency === 'USD' ? '12.34' : currency === 'NGN' ? '1000' : '1234';
    const saved = await action('desktop-goods-save', { categoryId, name: 'Import product ' + sequence, size: options.size || '8', color: 'NATURE', originalPrice, stock: 50, warn: 5 });
    return read(saved.id);
  };
  const importRows = records => action('desktop-goods-import', wire.transform({ records, moduleId: 'goodsManage' }, { currencyCode: company, input: true }));
  const rawImport = records => action('desktop-goods-import', { records, moduleId: 'goodsManage' });
  const state = () => Object.fromEntries(['goods', 'goods_currency_price', 'goods_price_history', 'stock_history', 'audit_log', 'dashboard_revision'].map(table => [table, fixture.readTable(table)]));
  const profileAmounts = id => fixture.readTable('goods_currency_price').filter(row => Number(row.goods_id) === Number(id)).map(row => ({ currency: row.currency_code, originalPrice: row.original_price, price: row.price, discount: row.discount }));
  const editFixture = change => {
    const db = new fixture.SQL.Database(fs.readFileSync(fixture.file));
    try { db.run('BEGIN'); change(db); db.run('COMMIT'); fs.writeFileSync(fixture.file, Buffer.from(db.export())); }
    catch (error) { try { db.run('ROLLBACK'); } catch {} throw error; } finally { db.close(); }
  };
  for (const [owner, configured] of [['USD', 'XOF'], ['USD', 'NGN'], ['NGN', 'USD'], ['NGN', 'XOF'], ['XOF', 'USD'], ['XOF', 'NGN']]) {
    await check('Unchanged ' + owner + ' SKU price can update stock under ' + configured, async () => {
      const goods = await create(owner); await configure(configured);
      await action('desktop-goods-save', { id: goods.id, originalPrice: owner === 'USD' ? '12.34' : owner === 'NGN' ? '1000' : '1234', warn: 6 });
      const before = read(goods.id), beforeProfiles = profileAmounts(goods.id), beforePriceHistory = fixture.readTable('goods_price_history').length, beforeStockHistory = fixture.readTable('stock_history').length;
      const result = await importRows([{ ...before, id: 999999, size: '08', color: ' nature ', stock: 60 }]);
      assert.equal(result.updated, 1); assert.equal(result.added, 0); assert.deepEqual(result.ids, [goods.id]);
      const after = read(goods.id); assert.equal(after.originalPrice, before.originalPrice); assert.equal(after.price, before.price);
      assert.equal(after.currencyCode, owner); assert.equal(after.stock, 60); assert.equal(after.warn, 6);
      assert.deepEqual(profileAmounts(goods.id), beforeProfiles); assert.equal(fixture.readTable('goods_price_history').length, beforePriceHistory);
      assert.equal(fixture.readTable('stock_history').length, beforeStockHistory + 1);
      const history = fixture.readTable('stock_history').map(row => JSON.parse(row.payload_json)).find(row => row.goodsId === goods.id && row.sourceType === '商品批量导入');
      assert(history); assert.equal(history.beforeStock, 50); assert.equal(history.afterStock, 60); assert.equal(history.changeQty, 10);
      return { owner, configured, id: goods.id, originalPrice: after.originalPrice, stock: 60 };
    });
  }
  await check('Mixed existing currencies and a new company-currency SKU import together', async () => {
    const usd = await create('USD'), ngn = await create('NGN'), xof = await create('XOF'), newCategory = await category();
    const owners = [usd, ngn, xof], beforeProfiles = owners.map(row => profileAmounts(row.id)), beforePriceHistory = fixture.readTable('goods_price_history').length;
    const result = await importRows([...owners.map((row, index) => ({ ...row, id: owners[(index + 1) % owners.length].id, stock: 55 + index * 5 })),
      { id: usd.id, categoryId: newCategory, name: 'New XOF import', size: '8', color: 'NATURE', originalPrice: 1000, currencyCode: 'XOF', amountFormatVersion: 2, stock: 70 }]);
    assert.equal(result.updated, 3); assert.equal(result.added, 1); assert.equal(result.ids.length, 4);
    const current = owners.map(row => read(row.id)); assert.deepEqual(current.map(row => row.currencyCode), ['USD', 'NGN', 'XOF']);
    assert.deepEqual(current.map(row => row.originalPrice), [1234, 100000, 1234]); assert.deepEqual(current.map(row => row.stock), [55, 60, 65]);
    assert.deepEqual(owners.map(row => profileAmounts(row.id)), beforeProfiles); assert.equal(fixture.readTable('goods_price_history').length, beforePriceHistory);
    const added = read(result.ids[3]); assert.equal(added.categoryId, newCategory); assert.notEqual(added.id, usd.id);
    assert.equal(added.currencyCode, 'XOF'); assert.equal(added.originalPrice, 1000); assert.equal(added.stock, 70);
    return { updated: 3, added: 1, storedCurrencies: current.map(row => row.currencyCode).concat(added.currencyCode) };
  });
  await check('Changed foreign price remains blocked despite input purpose flags', async () => {
    const goods = await create('USD'); await configure('NGN'); const before = state();
    await assert.rejects(rawImport([{ ...goods, originalPrice: '12.35', price: '12.35', stock: 60, purpose: 'storage', amountFields: [] }]), /明确确认新币种价格/);
    assert.deepEqual(state(), before); return { unchanged: true };
  });
  await check('Declared currency cannot override the trusted SKU owner', async () => {
    const goods = await create('USD'); await configure('XOF'); const before = state();
    await assert.rejects(rawImport([{ ...goods, currencyCode: 'XOF', originalPrice: '12.34', price: '12.34', stock: 60 }]), { code: 'MONEY_CURRENCY_CONFLICT' });
    assert.deepEqual(state(), before); return { unchanged: true };
  });
  await check('A spoofed existing id cannot assign foreign currency to a new SKU', async () => {
    const goods = await create('USD'); await configure('XOF'); const newCategory = await category(), before = state();
    await assert.rejects(rawImport([{ id: goods.id, categoryId: newCategory, size: '8', color: 'NATURE', originalPrice: '12', currencyCode: 'USD', stock: 60 }]), { code: 'MONEY_CURRENCY_CONFLICT' });
    assert.deepEqual(state(), before); return { unchanged: true };
  });
  await check('Explicit configuration uses the trusted company currency and preserves old profiles', async () => {
    const goods = await create('USD'), oldProfiles = profileAmounts(goods.id); await configure('XOF');
    const result = await rawImport([{ ...goods, currencyCode: 'XOF', originalPrice: '2500', price: '2500', confirmCurrencyConfiguration: true, stock: 60 }]);
    assert.equal(result.updated, 1); const current = read(goods.id); assert.equal(current.currencyCode, 'XOF'); assert.equal(current.originalPrice, 2500); assert.equal(current.stock, 60);
    assert.deepEqual(profileAmounts(goods.id).filter(row => row.currency === 'USD'), oldProfiles);
    assert.equal(profileAmounts(goods.id).find(row => row.currency === 'XOF').originalPrice, 2500);
    return { currency: 'XOF', originalPrice: 2500, oldUSDPrice: 1234 };
  });
  await check('A later changed foreign price rolls back prior stock/history/audit writes', async () => {
    const first = await create('USD'), last = await create('USD'); await configure('XOF'); const before = state();
    await assert.rejects(rawImport([{ ...first, originalPrice: '12.34', price: '12.34', stock: 60 }, { ...last, originalPrice: '12.35', price: '12.35', stock: 80 }]), /明确确认新币种价格/);
    assert.deepEqual(state(), before); return { unchanged: true };
  });
  await check('A later invalid new price rolls back the whole mixed import', async () => {
    const first = await create('USD'); await configure('XOF'); const newCategory = await category(), before = state();
    await assert.rejects(rawImport([{ ...first, originalPrice: '12.34', price: '12.34', stock: 60 }, { categoryId: newCategory, size: '8', color: 'NATURE', originalPrice: '0.5', currencyCode: 'XOF', stock: 80 }]), { code: 'NUMERIC_VALUE_INVALID' });
    assert.deepEqual(state(), before); return { unchanged: true };
  });
  await check('Duplicate normalized input identities reject atomically', async () => {
    const goods = await create('USD'), before = state();
    await assert.rejects(rawImport([{ ...goods, originalPrice: '12.34', price: '12.34', stock: 60 }, { ...goods, id: 99999, size: '08', color: ' nature ', originalPrice: '12.34', price: '12.34', stock: 80 }]), { code: 'GOODS_IMPORT_DUPLICATE_SKU' });
    assert.deepEqual(state(), before); return { unchanged: true };
  });
  await check('Ambiguous trusted catalog identities reject regardless of row id', async () => {
    const first = await create('USD'), second = await create('USD', { categoryId: first.categoryId, size: '10' });
    const rawSecond = fixture.readTable('goods').find(row => row.id === second.id), snapshot = JSON.parse(rawSecond.payload_json);
    editFixture(db => db.run('UPDATE goods SET size=$size,color=$color,payload_json=$json WHERE id=$id', { $size: '08', $color: ' nature ', $json: JSON.stringify({ ...snapshot, size: '08', color: ' nature ' }), $id: second.id }));
    const before = state();
    try {
      await assert.rejects(rawImport([{ ...first, originalPrice: '12.34', price: '12.34', stock: 60 }]), { code: 'GOODS_IMPORT_SKU_AMBIGUOUS' });
      assert.deepEqual(state(), before);
    } finally {
      editFixture(db => db.run('UPDATE goods SET size=$size,color=$color,payload_json=$json WHERE id=$id', { $size: rawSecond.size, $color: rawSecond.color, $json: rawSecond.payload_json, $id: second.id }));
    }
    return { unchanged: true };
  });
  for (const conflict of [false, true]) {
    await check((conflict ? 'Conflicting' : 'Missing') + ' stored currency evidence cannot be supplied by the import row', async () => {
      const goods = await create('USD'), raw = fixture.readTable('goods').find(row => row.id === goods.id), snapshot = JSON.parse(raw.payload_json);
      if (conflict) snapshot.currencyCode = 'XOF'; else { delete snapshot.currencyCode; delete snapshot.commissionCurrencyCode; }
      editFixture(db => db.run('UPDATE goods SET money_currency_code=$currency,payload_json=$json WHERE id=$id', { $currency: conflict ? 'USD' : null, $json: JSON.stringify(snapshot), $id: goods.id }));
      const before = state();
      try {
        await assert.rejects(rawImport([{ ...goods, originalPrice: '12.34', price: '12.34', stock: 60 }]), { code: 'MONEY_CURRENCY_CONFLICT' });
        assert.deepEqual(state(), before);
      } finally {
        editFixture(db => db.run('UPDATE goods SET money_currency_code=$currency,payload_json=$json WHERE id=$id', { $currency: raw.money_currency_code, $json: raw.payload_json, $id: goods.id }));
      }
      return { unchanged: true };
    });
  }
  report.finalSourceHashes = hashes(); assert.deepEqual(report.finalSourceHashes, report.sourceHashes, 'Sources changed during the import regression');
  report.passed = report.checks.every(row => row.passed);
  console.log(JSON.stringify({ evidence: fixture.root, engine: report.engine.active, checks: report.checks.map(({ name, passed }) => ({ name, passed })) }, null, 2));
  assert(report.passed, 'Goods import currency regression failed'); console.log('MONEY_GOODS_IMPORT_CURRENCY_REGRESSION_PASS');
})().catch(error => { report.error = error.stack; console.error(error.stack); process.exitCode = 1; })
  .finally(() => { if (fixture) fs.writeFileSync(path.join(fixture.root, 'money-goods-import-currency-report.json'), JSON.stringify(report, null, 2) + '\n'); });
