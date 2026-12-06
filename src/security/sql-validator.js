const ALLOWED_TABLE_NAMES = new Set([
  'sales_order', 'sales_order_item', 'order_payment', 'customer', 'sales_representative',
  'goods', 'goods_category', 'return_order', 'return_order_item', 'sample_record',
  'inventory_move', 'app_user', 'role', 'device', 'system_config', 'dictionary',
  'audit_log', 'financial_adjustment', 'goods_price_history', 'stock_history'
]);

const ALLOWED_COLUMN_NAMES = new Set([
  'id', 'order_no', 'customer', 'sales_rep', 'status', 'order_date', 'accounting_date',
  'name', 'phone', 'address', 'created_at', 'updated_at', 'deleted_at', 'order_amount',
  'paid_amount', 'arrears_amount', 'customer_key', 'sales_rep_key', 'quantity',
  'unit_price', 'amount', 'goods_id', 'item_name', 'size', 'color', 'price', 'stock',
  'category_id', 'return_no', 'return_date', 'source_order_no', 'deduction_amount'
]);

const ALLOWED_SORT_DIRECTIONS = new Set(['ASC', 'DESC', 'asc', 'desc']);

function validateTableName(tableName) {
  const normalized = String(tableName || '').trim().toLowerCase();
  if (!ALLOWED_TABLE_NAMES.has(normalized)) {
    const error = new Error('Invalid table name');
    error.code = 'INVALID_TABLE_NAME';
    error.status = 400;
    throw error;
  }
  return normalized;
}

function validateColumnName(columnName) {
  const normalized = String(columnName || '').trim().toLowerCase();
  if (!ALLOWED_COLUMN_NAMES.has(normalized)) {
    const error = new Error('Invalid column name');
    error.code = 'INVALID_COLUMN_NAME';
    error.status = 400;
    throw error;
  }
  return normalized;
}

function validateSortDirection(direction) {
  const normalized = String(direction || 'ASC').trim().toUpperCase();
  if (!ALLOWED_SORT_DIRECTIONS.has(normalized)) {
    const error = new Error('Invalid sort direction');
    error.code = 'INVALID_SORT_DIRECTION';
    error.status = 400;
    throw error;
  }
  return normalized;
}

function sanitizeSearchValue(value) {
  return String(value || '').trim().replace(/[%_\\]/g, '\\$&');
}

module.exports = {
  validateTableName,
  validateColumnName,
  validateSortDirection,
  sanitizeSearchValue,
  ALLOWED_TABLE_NAMES,
  ALLOWED_COLUMN_NAMES
};
