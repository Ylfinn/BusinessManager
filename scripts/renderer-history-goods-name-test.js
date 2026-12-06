'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
const GOODS_NAME = require('../src/shared/goods-name');
const state = { data: { goodsCategories: [{ id: 1, name: '旧分类', parentId: 0 }, { id: 2, name: '新分类', parentId: 0 }], goods: [] } };
const context = { state, GOODS_NAME, text: value => String(value ?? ''), formatDateTime: value => value,
  categoryGoodsName: id => GOODS_NAME.categoryGoodsName(state.data, id) };
vm.createContext(context);
for (const name of ['goodsFullDisplayName', 'historyGoodsDisplayName', 'historyGoodsNameDisplay', 'historyGoodsById', 'historyRows']) {
  const match = source.match(new RegExp('function ' + name + '\\([^]*?\\n\\}')); assert(match, name); vm.runInContext(match[0], context);
}

const history = { id: 1, goodsId: 101, goodsName: '旧分类 Natural Wave', categoryId: 1, categoryName: '旧分类', color: 'NATURE', size: '10', changedAt: '2026-09-30 12:00:00' };
assert.equal(context.historyGoodsNameDisplay(history.goodsName, history), '旧分类 Natural Wave', 'Cold history uses its persisted name');
state.data.goods.push({ id: 101, name: 'Silky', categoryId: 2, color: 'NATURE', size: '10' });
assert.equal(context.historyGoodsNameDisplay(history.goodsName, history), '旧分类 Natural Wave', 'Warming a renamed current catalog row must not rewrite history display');
assert.equal(context.historyRows([history])[0].goodsName, '旧分类 Natural Wave', 'History adapters preserve the same snapshot as table cell formatting');
assert.equal(history.goodsName, '旧分类 Natural Wave', 'Formatting cannot mutate the persisted snapshot object');
const moved = { ...history, goodsName: 'Silky', categoryName: '旧分类' };
assert.equal(context.historyGoodsNameDisplay(moved.goodsName, moved), '旧分类 Silky', 'An old category snapshot remains authoritative when the product base name is unchanged');
assert.equal(context.historyGoodsNameDisplay('', { goodsId: 101 }), '新分类 Silky', 'A row without any historical name can fall back to the current catalog');
state.data.goods = [];
state.data.goodsCategories[0].name = '分类后来改名';
assert.equal(context.historyGoodsNameDisplay(history.goodsName, history), '旧分类 Natural Wave', 'Category rename and goods eviction cannot alter a full historical name');
assert.equal(context.historyGoodsNameDisplay('Natural Wave', { goodsId: 999, categoryName: '旧分类' }), '旧分类 Natural Wave', 'Legacy bare names use the stored category through the shared naming helper');
const older = { ...history, id: 2, changedAt: '2026-08-31 12:00:00' };
assert.deepEqual(Array.from(context.historyRows([older, history]), row => row.id), [1, 2], 'History stays time-sorted');
console.log('RENDERER_HISTORY_GOODS_NAME_PASS (cold/warm cache, product/category rename, missing catalog, old base name, time order)');
