'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), Module = require('node:module');
const source = fs.readFileSync(path.join(__dirname, 'smoke-test.js'), 'utf8');
const start = source.indexOf('  const transforms = targetSamples.map('), end = source.indexOf('  const fadedSamples =', start);
assert(start >= 0 && end > start);
const badTransform = transform => vm.runInNewContext(source.slice(start, end) + '\nhasVerticalOrScale;', { targetSamples: [{ transform }] });
for (const [transform, expected] of [['none', false], ['matrix(1, 0, 0, 1, 5, 0)', false], ['matrix(1, 0, 0, 1, 0, 12)', true],
  ['matrix(0.8, 0, 0, 0.8, 0, 0)', true], ['matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,4,0,0,1)', false],
  ['matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,12,0,1)', true]]) assert.equal(badTransform(transform), expected, 'The actual smoke assertion must parse computed CSS matrices');
const { normalizedGoodsForOracle } = require('./fixtures/normalized-goods-oracle.cjs');
const record = { id: 1, category_id: 2, name: 'Fixture goods', size: 'S', color: 'BLUE', money_currency_code: 'USD', price: 1234, stock: 75, warn: 5,
  payload_json: JSON.stringify({ id: 1, categoryId: 2, name: 'Fixture goods', originalPrice: 1234, price: 1234, stock: 75, warn: 5, currencyCode: 'USD' }) };
const fixture = { readTable: name => { assert.equal(name, 'goods_currency_price'); return [{ goods_id: 1, currency_code: 'USD', original_price: 1234, price: 1234, discount: '1' }]; } };
assert.equal(normalizedGoodsForOracle(fixture, record).stock, 75);
assert.throws(() => normalizedGoodsForOracle(fixture, { ...record, price: 777 }), /relational currency projection/);
assert.equal(normalizedGoodsForOracle(fixture, { ...record, stock: 0 }).stock, 0, 'A stale JSON stock cannot override normalized inventory');
const changedPrice = { readTable: () => [{ goods_id: 1, currency_code: 'USD', original_price: 5678, price: 1234, discount: '1' }] };
assert.equal(normalizedGoodsForOracle(changedPrice, record).originalPrice, 5678, 'Read original price from its authoritative currency table');
const mobileFile = path.join(__dirname, 'mobile-window-cache-test.js');
const mobile = fs.readFileSync(mobileFile, 'utf8');
const fault = mobile.replace('const observed = new Set();', `const actualWindow = context.updateMobilePageWindow;
context.updateMobilePageWindow = (...args) => { const window = actualWindow(...args); return { ...window, rows: window.rows.filter(row => (row.id - 1) % 30 === 0 || row.id % 30 === 0) }; };
const observed = new Set();`);
assert.notEqual(fault, mobile);
assert.throws(() => { const test = new Module(mobileFile, module); test.filename = mobileFile; test.paths = Module._nodeModulePaths(__dirname); test._compile(fault, mobileFile); }, /Every requested historical row/);
console.log('UI_VERIFICATION_ORACLES_PASS (computed transforms, relational price/stock authority, rejection of dropped historical window rows)');
