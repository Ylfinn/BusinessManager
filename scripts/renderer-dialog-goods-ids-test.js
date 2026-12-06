'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
const extract = name => {
  const match = source.match(new RegExp('(?:async )?function ' + name + '\\([^]*?\\n\\}'));
  assert(match, name); return match[0];
};
const requests = [];
const state = { currentUser: { id: 37, username: 'review-user', roleId: 47 }, fullDataLoaded: false,
  data: { goods: [{ id: 5, name: 'Already in bounded cache' }], settings: { ledgerGeneration: 'review-generation' }, __revision: 71 } };
const context = { state, window: { desktopAPI: { queryDatabaseList() {} } }, rendererDatabaseEpoch: 2,
  dialogGoodsIdsLoadPromises: new Map(), goodsMaintainGoodsIndexCache: null, goodsMaintainCategorySelectionCache: null,
  uniqueValues: values => [...new Set(values)], text: value => String(value ?? ''),
  compareGoodsOrder: (a, b) => a.id - b.id, boundRuntimeCache() {},
  queryAllDatabaseListRows(module, filters, options) { return new Promise((resolve, reject) => requests.push({ module, filters, options, resolve, reject })); } };
vm.createContext(context);
vm.runInContext(['rendererDatabaseContextKey', 'assertRendererDatabaseContext', 'mergeDialogGoodsRows', 'queryDialogGoods', 'ensureDialogGoodsForItemsLoaded'].map(extract).join('\n'), context);
const ids = rows => Array.from(rows, row => row.id).sort((a, b) => a - b);

(async () => {
  // Numeric user, role and revision values must stay entirely inside the cache
  // identity. A cold one-line document must request its one real goods ID.
  const first = context.ensureDialogGoodsForItemsLoaded([{ goodsId: 101 }, { goodsId: 5 }]);
  const duplicate = context.ensureDialogGoodsForItemsLoaded([{ goodsId: 101 }, { goodsId: 101 }]);
  assert.equal(requests.length, 1, 'Same identity and missing goods coalesce');
  assert.equal(requests[0].module, 'goodsMaintain');
  assert.equal(requests[0].filters.goodsIds, '101', 'Only requested goods IDs may cross the database filter boundary');
  assert.equal(requests[0].options.maxRows, 1);
  requests[0].resolve({ rows: [{ id: 101, name: 'First cold line' }] }); await Promise.all([first, duplicate]);
  assert.deepEqual(ids(state.data.goods), [5, 101]);

  const several = context.ensureDialogGoodsForItemsLoaded([{ goodsId: 303 }, { goodsId: 202 }, { goodsId: 303 }, { id: 404 }, { goodsId: 101 }]);
  assert.deepEqual(requests[1].filters.goodsIds.split(',').map(Number).sort((a, b) => a - b), [202, 303, 404]);
  assert.equal(requests[1].options.maxRows, 3);
  requests[1].resolve({ rows: [{ id: 202 }, { id: 303 }, { id: 404 }] }); await several;
  assert.deepEqual(ids(state.data.goods), [5, 101, 202, 303, 404]);
  await context.ensureDialogGoodsForItemsLoaded([{ goodsId: 404 }]); assert.equal(requests.length, 2, 'Warm existing goods need no query');

  const obsolete = context.ensureDialogGoodsForItemsLoaded([{ goodsId: 505 }]);
  const rejected = assert.rejects(obsolete, error => error.code === 'RENDERER_DATABASE_CONTEXT_CHANGED');
  context.rendererDatabaseEpoch++;
  context.dialogGoodsIdsLoadPromises = new Map();
  state.currentUser = { id: 38, username: 'fresh-user', roleId: 48 };
  const current = context.ensureDialogGoodsForItemsLoaded([{ goodsId: 505 }]);
  assert.equal(requests.length, 4, 'A new identity cannot reuse an old in-flight request');
  requests[2].resolve({ rows: [{ id: 505, name: 'Stale account row' }] }); await rejected;
  assert.equal(context.dialogGoodsIdsLoadPromises.size, 1, 'Old finally retains the new identity request');
  assert(!state.data.goods.some(row => row.id === 505));
  assert.equal(requests[3].filters.goodsIds, '505');
  requests[3].resolve({ rows: [{ id: 505, name: 'Fresh account row' }] }); await current;
  assert.equal(state.data.goods.find(row => row.id === 505).name, 'Fresh account row');
  assert.equal(context.dialogGoodsIdsLoadPromises.size, 0);
  console.log('RENDERER_DIALOG_GOODS_IDS_PASS (cold first ID, dedupe, multiple IDs, warm cache, account change, in-flight ownership)');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
