'use strict';
const { goodsSizeSortValue, isHistoricalInvalidGoodsSize } = require('../shared/goods-size');

function registerGoodsSizeSql(db, engine = 'native') {
  const scalar = engine === 'sqljs'
    ? (name, callback) => db.create_function(name, callback)
    : (name, callback) => db.function(name, { deterministic: true }, callback);
  scalar('goods_size_sort_value', goodsSizeSortValue);
  scalar('goods_size_is_historical_invalid', value => isHistoricalInvalidGoodsSize(value) ? 1 : 0);
}

module.exports = { registerGoodsSizeSql };
