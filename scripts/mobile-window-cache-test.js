'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../src/mobile/mobile.js'), 'utf8');
const names = ['mobileCacheBytes','companyGoodsCache','mobileWindowPage','updateMobilePageWindow','rememberCatalogGoods','goodsById'];
const functions = names.map(name => {
  const match = source.match(new RegExp('  function ' + name + '\\([^]*?\\n  \\}'));
  assert(match, name); return match[0];
});
let identity = 'company-A:user-1';
const state = { cart: [{ goodsId: 1, quantity: 3, snapshot: { name: 'Pinned cart item', price: 100, stock: 100, active: true } }], catalog: { goods: [], goodsMeta: [] } };
const context = { state, sessionEpoch: 1, catalogRequestVersion: 0, companyGoodsCaches: new Map(), mobilePageWindows: new Map(),
  MOBILE_WINDOW_PAGES: 5, MOBILE_WINDOW_BYTES: 8 * 1024 ** 2, MOBILE_GOODS_CACHE_ROWS: 512, MOBILE_GOODS_CACHE_BYTES: 4 * 1024 ** 2,
  sessionKey: () => identity, localLabel: value => value, cartLine: id => state.cart.find(row => Number(row.goodsId) === Number(id)) };
vm.createContext(context); vm.runInContext(functions.join('\n'), context);
const observed = new Set();
for (let page = 1; page <= 8; page++) {
  const rows = Array.from({ length: 30 }, (_, index) => ({ id: (page - 1) * 30 + index + 1 }));
  const window = context.updateMobilePageWindow('orders', rows, { page, pageSize: 30, total: 240, pageCount: 8 }, { append: page > 1 }, 'same-filter');
  const pageIds = window.rows.filter(row => row.id > (page - 1) * 30 && row.id <= page * 30).map(row => row.id);
  assert.deepEqual(Array.from(pageIds), rows.map(row => row.id), 'Every requested historical row must actually reach the returned window');
  window.rows.forEach(row => observed.add(row.id));
  assert(window.rows.length <= 150); assert.equal(window.total, 240); assert.equal(window.last, page);
}
assert.equal(context.mobilePageWindows.get('orders').first, 4);
assert.equal(context.mobileWindowPage('orders', { previous: true }), 3);
for (let page = 3; page >= 1; page--) {
  const window = context.updateMobilePageWindow('orders', Array.from({ length: 30 }, (_, index) => ({ id: (page - 1) * 30 + index + 1 })),
    { page, pageSize: 30, total: 240, pageCount: 8 }, { previous: true }, 'same-filter');
  assert.equal(window.first, page); assert(window.rows.length <= 150);
  const pageIds = window.rows.filter(row => row.id > (page - 1) * 30 && row.id <= page * 30).map(row => row.id);
  assert.deepEqual(Array.from(pageIds), Array.from({ length: 30 }, (_, index) => (page - 1) * 30 + index + 1));
}
assert.equal(observed.size, 240, 'Every historical row remains reachable while window memory stays bounded');
assert.equal(context.mobilePageWindows.get('orders').last, 5);
const changed = context.updateMobilePageWindow('orders', [{ id: 901 }], { page: 1, pageSize: 30, total: 1, pageCount: 1 }, { append: true }, 'different-filter');
assert.deepEqual(Array.from(changed.rows, row => row.id), [901]);
for (let page = 1; page <= 4; page++) {
  const rows = [{ id: page, body: 'x'.repeat(2 * 1024 ** 2) }];
  context.updateMobilePageWindow('large', rows, { page, pageSize: 1, total: 4, pageCount: 4 }, { append: page > 1 }, 'large');
  assert(context.mobilePageWindows.get('large').bytes <= context.MOBILE_WINDOW_BYTES);
}
for (let id = 1; id <= 700; id++) context.rememberCatalogGoods([{ id, name: 'Goods ' + id, price: id, stock: 100 }]);
let cache = context.companyGoodsCache();
assert(cache.size <= 512 && cache.has(1), 'Cart metadata remains available while old unpinned goods are evicted');
assert.equal(context.goodsById(1).stock, 100);
for (let id = 701; id <= 740; id++) context.rememberCatalogGoods([{ id, name: 'Goods ' + id, detail: 'x'.repeat(100000), price: id, stock: 100 }]);
cache = context.companyGoodsCache();
assert([...cache.values()].reduce((sum, entry) => sum + entry.bytes, 0) <= 4 * 1024 ** 2);
assert.equal(state.cart[0].quantity, 3);
identity = 'company-B:user-2'; context.sessionEpoch++;
assert.equal(context.companyGoodsCache().size, 0); assert.equal(context.companyGoodsCaches.size, 1);
state.catalog = { goods: [], goodsMeta: [] }; // resetIdentityState also resets the displayed catalog.
assert.equal(context.goodsById(1).name, 'Pinned cart item', 'A cache miss retains the independent draft snapshot');
console.log('MOBILE_WINDOW_CACHE_TEST_PASS (all history reachable, forward/backward bounded windows, filter reset, byte/count LRU, pinned draft metadata, identity cache isolation)');
