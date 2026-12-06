'use strict';
// These compatibility arrays are projections of authoritative payload rows.
// Keep export and import validation on the same inventory and persisted id order.
module.exports = Object.freeze([
  ['customers', 'customer'], ['salesReps', 'sales_representative'],
  ['goodsCategories', 'goods_category'], ['goods', 'goods'],
  ['orders', 'sales_order'], ['returns', 'return_order'],
  ['sampleRecords', 'sample_record'], ['inventoryMoves', 'inventory_move'],
  ['goodsPriceHistory', 'goods_price_history'], ['stockHistory', 'stock_history'],
  ['users', 'app_user'], ['roles', 'role'], ['devices', 'device'],
  ['configs', 'system_config'], ['dictionaries', 'dictionary'],
  ['auditLog', 'audit_log'], ['financialAdjustments', 'financial_adjustment']
].map(pair => Object.freeze(pair)));
