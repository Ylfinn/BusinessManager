'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(child.status ?? 1);
}
const source = require('./fixtures/renderer-review-source.cjs')();
const runtime = require('./fixtures/renderer-review-runtime.cjs'), wire = require('../src/shared/money-wire');
const size = require('../src/shared/goods-size');
const mainSource = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
const queryAliases = JSON.parse(mainSource.match(/^\s+goodsMaintain:\s*(\[[^\r\n]+\])/m)[1]);
const report = { sourcePath: source.sourcePath, sourceSha256: source.sourceSha256, native, checks: [],
  mainSha256: crypto.createHash('sha256').update(mainSource).digest('hex'),
  limitations: ['Actual renderer handlers, money API and small isolated SQL ledgers; permission alias fixture is not authenticated main-process IPC.',
    'Page-boundary and malformed-query cases control responses around the actual stored row; the eviction case uses a 256-row test cache budget and warms only real scoped query results after import starts. Production goods cache limits remain unchanged.'] };
let fixture, sequence = 0;
async function check(name, run) {
  try { report.checks.push({ name, passed: true, evidence: await run() }); }
  catch (error) { report.checks.push({ name, passed: false, error: { message: error.message, stack: error.stack } }); }
}
const flush = () => new Promise(resolve => setImmediate(resolve));
(async () => {
  fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', native, completeOnboarding: true });
  const store = fixture.store; report.engine = store.databaseEngineStatus(); assert.equal(report.engine.active, native ? 'native' : 'sqljs');
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  const revision = () => Number(fixture.readTable('dashboard_revision')[0].revision);
  const read = id => require('./fixtures/normalized-goods-oracle.cjs').normalizedGoodsForOracle(fixture, fixture.readTable('goods').find(row => Number(row.id) === Number(id)));
  const configure = async code => {
    const record = JSON.parse(fixture.readTable('system_config').find(row => row.code === 'currency_code').payload_json);
    await action('desktop-system-record-save', { ...record, entity: 'configs', value: code });
  };
  const category = async () => action('desktop-goods-category-save', { name: 'Thin import ' + (++sequence), parentId: 0 });
  const create = async code => {
    await configure(code); const group = await category();
    const saved = await action('desktop-goods-save', { categoryId: group.id, name: group.name, size: '8', color: 'NATURE',
      originalPrice: code === 'USD' ? '12.34' : code === 'NGN' ? '1000' : '1234', stock: 50, warn: 5, customerCommissionRate: 0 });
    return { group, row: read(saved.id) };
  };
  const csv = rows => 'category,name,size,color,price,stock,warn,discount,customerCommissionRate\n'
    + rows.map(row => [row.categoryId, row.name, row.size, row.color, row.currencyCode === 'USD' ? '12.34' : row.currencyCode === 'NGN' ? '1000' : '1234', row.stock ?? 60, '5', '1', '0'].join(',')).join('\n');
  async function contextFor(groups, hooks = {}) {
    const context = runtime(source, { currency: 'XOF', data: { goods: [], goodsCategories: groups, __revision: revision(),
      settings: { amountFormatVersion: 2, ledgerGeneration: 'thin-import-fixture' } } });
    Object.assign(context, { normalizeGoodsSize: size.normalizeGoodsSize, isValidGoodsSize: size.isValidGoodsSize,
      categoryHasChildren: () => false, categoryGoodsName: id => groups.find(row => Number(row.id) === Number(id))?.name || '',
      categoryPath: () => '', goodsMaintainPath: () => '', goodsColorOptions: () => ['NATURE'], uniqueValues: values => [...new Set(values)],
      requests: [], attempts: [], committed: [], permissions: ['goodsManage'],
      onboardingSandboxRejectDisallowedWrite() {},
      applyDatabaseMutationResult: () => { context.state.data.__revision = revision(); } });
    context.window.nativeDesktopAPI = {
      bootstrapDatabase: async () => ({ settings: context.state.data.settings, configs: [{ code: 'currency_code', value: 'XOF' }] }),
      logout: async () => ({}),
      queryDatabaseList: async options => {
        context.requests.push(JSON.parse(JSON.stringify(options)));
        assert.equal(options.module, 'goodsMaintain'); assert(Number(options.filters.categoryId) > 0);
        assert(options.filters.size && options.filters.color); assert(Number(options.pageSize) <= 20);
        assert.deepEqual(Object.keys(options.filters).sort(), ['categoryId', 'color', 'size']);
        if (!context.permissions.some(permission => queryAliases.includes(permission))) throw Object.assign(new Error('没有商品查询权限。'), { code: 'QUERY_PERMISSION_DENIED' });
        let result = await store.queryDatabaseList(options);
        if (hooks.query) result = await hooks.query(options, result, context);
        return wire.envelope(result, 'XOF');
      },
      mutateDatabase: async mutation => {
        context.attempts.push(JSON.parse(JSON.stringify(mutation)));
        assert.equal(Number(mutation.meta.baseRevision), revision());
        const result = await action(mutation.action, mutation.payload); context.committed.push(mutation.action); return { result };
      }
    };
    if (hooks.confirm) context.confirmRiskAction = message => { context.confirmations.push(message); return hooks.confirm(message, context); };
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/renderer/money-api.js'), 'utf8'), context);
    await context.window.desktopAPI.bootstrapDatabase();
    context.loadFunctions('splitDelimitedLine', 'normalizeGoodsImportHeader', 'normalizeGoodsImportText', 'goodsImportCategoryLabels',
      'findGoodsImportCategories', 'goodsImportNumber', 'goodsImportBoolean', 'goodsImportStatus', 'parseGoodsImportRows', 'importGoodsRows', 'mutateDesktopGoodsImport');
    return context;
  }
  await check('Cold USD SKU keeps cents and updates stock under XOF with goodsManage-only permission', async () => {
    const { group, row } = await create('USD'); await configure('XOF');
    const context = await contextFor([group]), prices = fixture.readTable('goods_price_history').length, stocks = fixture.readTable('stock_history').length;
    assert.equal(context.state.data.goods.length, 0);
    await context.importGoodsRows(csv([{ ...row, stock: 60 }]));
    assert(context.requests.length > 0, 'A thin import must resolve its SKU in SQL before interpreting price');
    assert.equal(context.committed.length, 1, context.notices.join('; ')); assert.equal(context.state.data.goods.length, 0);
    assert(context.confirmations[0].includes('新增：0') && context.confirmations[0].includes('更新：1'));
    assert.equal(read(row.id).originalPrice, 1234); assert.equal(read(row.id).currencyCode, 'USD'); assert.equal(read(row.id).stock, 60);
    assert.equal(fixture.readTable('goods_price_history').length, prices); assert.equal(fixture.readTable('stock_history').length, stocks + 1);
    return { cachedGoods: 0, queries: context.requests.length, price: 1234, stock: 60, permission: 'goodsManage' };
  });
  await check('Mixed cold existing owners and a genuinely new company-currency SKU', async () => {
    const owners = [await create('USD'), await create('NGN'), await create('XOF')], newGroup = await category(); await configure('XOF');
    const context = await contextFor([...owners.map(item => item.group), newGroup]);
    await context.importGoodsRows(csv([...owners.map(item => ({ ...item.row, stock: 61 })),
      { categoryId: newGroup.id, name: newGroup.name, size: '8', color: 'NATURE', currencyCode: 'XOF', stock: 62 }]));
    assert.equal(context.committed.length, 1, context.notices.join('; ')); assert.equal(context.state.data.goods.length, 0);
    const payload = context.attempts[0].payload; assert.deepEqual(payload.records.map(row => row.currencyCode), ['USD', 'NGN', 'XOF', 'XOF']);
    assert(context.confirmations[0].includes('新增：1') && context.confirmations[0].includes('更新：3'));
    assert.deepEqual(owners.map(item => read(item.row.id).originalPrice), [1234, 100000, 1234]);
    assert(owners.every(item => read(item.row.id).stock === 61)); return { currencies: payload.records.map(row => row.currencyCode), updated: 3, added: 1 };
  });
  await check('270 import owners survive bounded-cache eviction with a 256-row fixture budget', async () => {
    await configure('USD'); const groups = [];
    for (let index = 0; index < 6; index++) groups.push(await category());
    const records = Array.from({ length: 270 }, (_, index) => ({ categoryId: groups[Math.floor(index / 50)].id,
      name: 'Eviction ' + index, size: String((index % 50 + 1) * 2), color: 'NATURE', originalPrice: '12.34', stock: 50, warn: 5 }));
    const created = await action('desktop-goods-batch-add', { records }); await configure('XOF');
    let context;
    context = await contextFor(groups, { query: async (_options, result) => { context.mergeDialogGoodsRows(result.rows); return result; } });
    vm.runInContext('const RENDERER_RUNTIME_CACHE_LIMITS = Object.freeze({ goods: 256 });', context);
    vm.runInContext(source.source.match(/const RENDERER_RUNTIME_CACHE_BYTE_LIMITS = Object\.freeze\([^]*?\);/)[0], context);
    Object.assign(context, { compareGoodsOrder: (left, right) => left.id - right.id, goodsMaintainGoodsIndexCache: null, goodsMaintainCategorySelectionCache: null });
    context.loadFunctions('estimateRuntimeCacheBytes', 'boundRuntimeCache', 'mergeDialogGoodsRows');
    assert.equal(context.state.data.goods.length, 0);
    await context.importGoodsRows(csv(records.map(row => ({ ...row, currencyCode: 'USD', stock: 60 }))));
    assert.equal(context.committed.length, 1, context.notices.join('; ')); assert.equal(context.attempts[0].payload.records.length, 270);
    assert(context.state.data.goods.length <= 256);
    const groupIds = new Set(groups.map(row => row.id)), cachedIds = new Set(context.state.data.goods.map(row => row.id));
    const evicted = fixture.readTable('goods').find(row => groupIds.has(row.category_id) && !cachedIds.has(row.id));
    assert(evicted, 'An earlier import owner was actually evicted by the unchanged cache policy');
    assert(context.attempts[0].payload.records.every(row => row.currencyCode === 'USD' && row.originalPrice === '12.34'));
    assert.equal(read(evicted.id).stock, 60); assert.equal(read(evicted.id).originalPrice, 1234);
    return { records: 270, fixtureCacheLimit: 256, cachedGoods: context.state.data.goods.length, earlierOwnerEvicted: true, evictedId: evicted.id, createdCount: created.count };
  });
  const { group, row } = await create('USD'); await configure('XOF');
  await check('Exact normalized SKU can be found after a candidate-page boundary', async () => {
    const context = await contextFor([group], { query: async (options, result) => ({ ...result, page: options.page, total: 21, pageCount: 2, pageSize: 20,
      rows: options.page === 1 ? Array.from({ length: 20 }, (_, index) => ({ ...result.rows[0], id: 900000 + index, size: '18' })) : result.rows }) });
    await context.importGoodsRows(csv([{ ...row, stock: 63 }]));
    assert.equal(context.committed.length, 1, context.notices.join('; ')); assert.deepEqual(context.requests.map(request => request.page), [1, 2]);
    assert.equal(read(row.id).originalPrice, 1234); assert.equal(read(row.id).stock, 63); return { pages: [1, 2], currency: 'USD' };
  });
  for (const [name, query, message] of [
    ['Duplicate normalized SKU', async (_options, result) => ({ ...result, total: 2, rows: [result.rows[0], { ...result.rows[0], id: 999999, size: '08', color: ' nature ' }] }), '重复'],
    ['Missing stored currency', async (_options, result) => ({ ...result, rows: result.rows.map(row => { const copy = { ...row }; delete copy.currencyCode; delete copy.currency; return copy; }) }), '币种'],
    ['Incomplete nonempty lookup', async (_options, result) => ({ ...result, rows: [], total: 1, pageCount: 1 }), '查询']
  ]) await check(name + ' rejects without confirmation or dispatch', async () => {
    const context = await contextFor([group], { query }); const before = revision();
    await context.importGoodsRows(csv([row])); assert(context.requests.length > 0);
    assert.equal(context.attempts.length, 0); assert.equal(context.confirmations.length, 0); assert(context.notices.some(text => text.includes(message)), context.notices.join('; '));
    assert.equal(revision(), before); return { dispatches: 0 };
  });
  await check('Missing query permission cannot classify an existing SKU as new', async () => {
    const context = await contextFor([group]); context.permissions = [];
    await context.importGoodsRows(csv([row])); assert(context.requests.length > 0); assert.equal(context.attempts.length, 0);
    assert.equal(context.confirmations.length, 0); assert(context.notices.some(text => text.includes('权限'))); return { dispatches: 0 };
  });
  for (const kind of ['render refresh', 'role change', 'ledger change', 'protocol logout']) await check('Late lookup cancelled after ' + kind, async () => {
    let release;
    const context = await contextFor([group], { query: (_options, result) => new Promise(resolve => { release = () => resolve(result); }) });
    const pending = context.importGoodsRows(csv([row])); await flush(); assert(release, 'SQL lookup must start before price parsing');
    if (kind === 'render refresh') context.applicationRenderSequence++;
    if (kind === 'role change') context.state.currentUser.roleId = 999;
    if (kind === 'ledger change') context.state.data.settings.ledgerGeneration = 'another-ledger';
    if (kind === 'protocol logout') await context.window.desktopAPI.logout();
    release(); await pending; assert.equal(context.attempts.length, 0); assert.equal(context.confirmations.length, 0);
    assert.equal(context.state.data.goods.length, 0); return { dispatches: 0 };
  });
  await check('Confirmation completion cannot dispatch after refresh', async () => {
    let release;
    const context = await contextFor([group], { confirm: () => new Promise(resolve => { release = resolve; }) });
    const pending = context.importGoodsRows(csv([row])); await flush(); assert(release, 'Import confirmation must open after SQL resolution');
    context.applicationRenderSequence++; release(true); await pending; assert.equal(context.attempts.length, 0); return { dispatches: 0 };
  });
  await check('Invalid identity is rejected before any lookup', async () => {
    const context = await contextFor([group]); await context.importGoodsRows(csv([{ ...row, size: 'bad' }]));
    assert.equal(context.requests.length, 0); assert.equal(context.attempts.length, 0); assert(context.notices.length); return { dispatches: 0, queries: 0 };
  });
  report.passed = report.checks.every(row => row.passed);
  console.log(JSON.stringify({ evidence: fixture.root, checks: report.checks.map(({ name, passed }) => ({ name, passed })) }, null, 2));
  assert(report.passed, 'Thin renderer goods import regression failed'); console.log('RENDERER_GOODS_IMPORT_THIN_PASS');
})().catch(error => { report.error = error.stack; console.error(error.stack); process.exitCode = 1; })
  .finally(() => { if (fixture) fs.writeFileSync(path.join(fixture.root, 'renderer-goods-import-thin-report.json'), JSON.stringify(report, null, 2) + '\n'); });
