'use strict';
const assert = require('node:assert/strict');
function normalizedGoodsForOracle(fixture, row) {
  assert(row, 'The normalized goods record must exist');
  const snapshot = JSON.parse(row.payload_json);
  const currencyCode = row.money_currency_code || snapshot.currencyCode;
  const price = fixture.readTable('goods_currency_price').find(value => Number(value.goods_id) === Number(row.id) && value.currency_code === currencyCode);
  assert(price, 'The normalized currency price must exist for goods ' + row.id);
  assert.equal(row.price, price.price, 'The goods price and its relational currency projection must agree');
  return { ...snapshot, id: row.id, categoryId: row.category_id, name: row.name, size: row.size, color: row.color,
    price: row.price, originalPrice: price.original_price, discount: Number(price.discount), stock: row.stock, warn: row.warn, currencyCode };
}
module.exports = { normalizedGoodsForOracle };
