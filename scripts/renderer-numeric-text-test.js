'use strict';
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const source = require('./fixtures/renderer-review-source.cjs')();
const runtime = require('./fixtures/renderer-review-runtime.cjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-numeric-text-'));
const report = { sourcePath: source.sourcePath, sourceSha256: source.sourceSha256, checks: [] };
async function check(name, run) {
  try { report.checks.push({ name, passed: true, evidence: await run() }); }
  catch (error) { report.checks.push({ name, passed: false, error: error.stack }); }
}
function fixture() {
  const context = runtime(source);
  context.loadFunctions('percentValueText', 'percentRateText', 'batchGoodsAdjustmentDescription', 'mobileActorRoleLabel',
    'mobileIslandDisplay', 'formatDatabaseDeleteBlockReason', 'deleteRowLabel', 'openStockDialog', 'submitInventoryDraft', 'openCategoryGoodsApplyDialog');
  Object.assign(context, { runtimeDataCount: () => 1, inventoryMoveEditItems: () => [], validateInventoryMoveStock: () => '',
    inventoryMoveIsDraft: () => true, inventoryMoveIsRestock: () => true,
    inventoryMoveDetailFromDatabase: async row => row, ensureDialogGoodsForItemsLoaded: async () => true,
    categoryDescendantIds: id => new Set([id]), categoryPath: () => 'Category',
    createInventoryEntryEditor: () => ({ node: context.document.createElement('div'), ready: async () => {},
      hasInvalidCategory: () => false, getItems: () => [{ goodsId: 1, itemName: 'Fixture goods', quantity: 1200 }] }) });
  context.confirmRiskAction = async message => { context.confirmations.push(message); return false; };
  return context;
}
(async () => {
  await check('inventory submission confirmation displays raw quantity', async () => {
    const context = fixture(); context.openStockDialog(1); await context.state.modal.onSave();
    const message = context.confirmations[0]; assert(message);
    assert.match(message, /总数量：1,?200(?:\n|$)/); return { message };
  });
  await check('inventory draft confirmation displays raw quantity', async () => {
    const context = fixture(); await context.submitInventoryDraft({ id: 1, orderNo: 'INV-TEST', quantity: 1200, items: [{ quantity: 1200 }] });
    const message = context.confirmations[0]; assert.match(message, /总数量：1,?200(?:\n|$)/); return { message };
  });
  await check('inventory notification quantities are not minor-unit money', () => {
    const context = fixture();
    for (const quantity of [1200, -1200, 1]) {
      const display = context.mobileIslandDisplay({ type: 'inventory-submitted', quantity, inventoryNo: 'INV-TEST' });
      const text = display.text.match(/商品 ([\d,.\-]+) 件/)[1];
      assert.equal(Number(text.replaceAll(',', '')), quantity); assert(display.html.includes(text));
    }
    return { quantities: [1200, -1200, 1] };
  });
  await check('stock warning displays the actual stock count', () => {
    const context = fixture(), display = context.mobileIslandDisplay({ type: 'stock-warning', stock: 1234, goodsName: 'Fixture goods' });
    assert.match(display.text, /剩余 1,?234$/); assert.match(display.html, /1,?234<\/strong>/); return { display };
  });
  await check('delete dependency warning preserves stock and required counts', () => {
    const context = fixture(), message = context.formatDatabaseDeleteBlockReason({ entity: 'returns' }, { returnNo: 'RT-TEST' }, {
      reason: 'Stock shortage', counts: { stockShortages: [{ goodsId: 1, name: 'Fixture goods', currentStock: 1234, required: 2000 }] }
    });
    assert.match(message, /当前库存 1,?234/); assert.match(message, /需要扣回 2,?000/); return { message };
  });
  await check('commission percentage confirmation does not scale through money', () => {
    const context = fixture();
    assert.equal(context.batchGoodsAdjustmentDescription('customerCommissionRate', { value: 0.05 }), '目标佣金比例：5%');
    assert.equal(context.batchGoodsAdjustmentDescription('customerCommissionRate', { value: 0 }), '目标佣金比例：0%');
    assert.equal(context.batchGoodsAdjustmentDescription('customerCommissionRate', { value: 0.000125 }), '目标佣金比例：0.0125%');
    return { percentages: ['5%', '0%', '0.0125%'] };
  });
  await check('category apply keeps explicit zero warning and discount', async () => {
    const context = fixture(); context.window.desktopAPI.mutateDatabase = () => {};
    context.confirmRiskAction = async () => true; let payload;
    context.currentModule = () => ({ id: 'goodsMaintain' }); context.mutateDesktopGoodsCategoryApply = async value => { payload = value; };
    context.openCategoryGoodsApplyDialog({ id: 1, name: 'Zero defaults', goodsCount: 5, stockWarn: 0, discount: 0 });
    assert.equal(context.state.modal.row.warn, 0); assert.equal(context.state.modal.row.discount, 0);
    await context.state.modal.onSave(context.modalValue());
    assert.equal(payload.applied.warn, 0); assert.equal(payload.applied.discount, 0);
    return { applied: payload.applied };
  });
  report.passed = report.checks.every(row => row.passed);
  fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ evidence: root, checks: report.checks.map(({ name, passed }) => ({ name, passed })) }, null, 2));
  assert(report.passed, 'Renderer numeric text regression failed');
  console.log('RENDERER_NUMERIC_TEXT_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
