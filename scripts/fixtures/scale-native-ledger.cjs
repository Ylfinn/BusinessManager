'use strict';

// Fixture construction only. The application never imports this module.
// Business templates are produced through the real V2 writer, with explicitly
// prepared historical currency contexts for the former switch policy. Only bounded
// batches of those templates are expanded with native SQLite afterwards.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const repository = path.resolve(__dirname, '../..');
const { canonicalGoodsDisplayName } = require('../../src/shared/goods-name');

const TABLES = Object.freeze([
  'sales_order', 'sales_order_item', 'order_payment', 'order_payment_item_allocation',
  'order_payment_tender', 'customer_commission_ledger', 'order_pricing_operation',
  'order_pricing_history', 'stock_history', 'audit_log'
]);
const SOURCE_FILES = Object.freeze([
  'src/main.js', 'src/preload.js', 'src/store.js', 'src/renderer/app.js',
  'src/store/desktop-store.js', 'src/store/worker-pool.js', 'src/store/worker-runtime.js',
  'src/store/money-projection.js', 'src/store/money-projection-support.js',
  'src/store/money-reporting.js', 'src/store/customer-commission.js',
  'src/shared/customer-commission.js', 'src/shared/commission-allocation.js',
  'src/shared/commission-return.js', 'src/shared/order-pricing.js',
  'src/store/order-pricing.js', 'src/store/new-money-ledger.js', 'database/schema.sql',
  'src/store/order-summary-access.js',
  'src/store/normalized-query-access.js',
  'src/store/ai-query-access.js', 'src/store/ai-queries.js',
  'scripts/fixtures/scale-native-ledger.cjs'
]);
const json = value => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item);
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const sourceHashes = () => Object.fromEntries(SOURCE_FILES.map(file => [file, sha256(path.join(repository, file))]));
const quote = value => '"' + String(value).replaceAll('"', '""') + '"';
const isoDay = value => new Date(value).toISOString().slice(0, 10);
const dayOffset = (day, offset) => isoDay(Date.parse(day + 'T12:00:00Z') + offset * 86400000);
const major = minor => {
  const value = BigInt(minor);
  return (value / 100n).toString() + '.' + (value % 100n).toString().padStart(2, '0');
};
function writeJson(file, value) {
  const temporary = file + '.writing';
  fs.writeFileSync(temporary, JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item, 2) + '\n');
  fs.renameSync(temporary, file);
}
function open(file, readOnly = false) {
  const db = new DatabaseSync(file, { readOnly });
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  return db;
}
function newPool(dataRoot) {
  return require('../../src/store/worker-pool').createStoreWorkerPool({
    adapterModule: path.join(repository, 'src/store/worker-adapter.js'),
    environment: { dataRoot, appPath: repository, isPackaged: false, version: 'scale-fixture-author',
      dataContract: require('../../src/shared/update-data-contract').contractForMode('v2') },
    // These are preparation/maintenance deadlines, not UI acceptance limits.
    requestTimeoutMs: 60000, startupTimeoutMs: 30 * 60 * 1000
  });
}
function calls(pool) {
  const context = { context: { system: true }, actorKey: 'system:scale-fixture', expectedRevision: null };
  const actor = { actor: 'scale-admin', actorUsername: 'scale-admin', actorId: 1 };
  const call = (method, args = [], options = {}) => pool.call(method, args, { ...context, ...options });
  const action = (name, payload = {}) => call('mutateActionInDatabase', [name, { ...payload, ...actor }]);
  const commission = (name, payload = {}) => call('mutateCustomerCommissionInDatabase', [name, { ...payload, ...actor }]);
  return { actor, call, action, commission };
}

// Create compatibility input for the former operating-currency-switch policy.
// This is an explicit fixture edit with all workers closed, never an app action.
function setHistoricalFixtureCurrency(file, currency) {
  const resolved = fs.realpathSync(file), temporary = fs.realpathSync(require('node:os').tmpdir());
  const relative = path.relative(temporary, resolved), workspaceRelative = path.relative(path.join(repository, 'dist'), resolved);
  const inTemporaryFixture = !path.isAbsolute(relative) && !relative.startsWith('..') && /^business-manager-[^\\/]+[\\/]/.test(relative);
  const inScaleFixture = !path.isAbsolute(workspaceRelative) && !workspaceRelative.startsWith('..') && /^scale-[^\\/]+[\\/]/.test(workspaceRelative);
  const inReportFixture = /^validation[\\/]scale-200k-20261015[\\/]reviews[\\/]today-report-v2-[a-z0-9]+[\\/]data[\\/]business-manager\.sqlite$/.test(workspaceRelative);
  assert(inTemporaryFixture || inScaleFixture || inReportFixture, 'Historical currency preparation is restricted to isolated fixtures');
  const Native = require('../../src/store/maintenance-sqlite').MaintenanceSqlite;
  const native = new Native(resolved); native.pragma('foreign_keys=ON');
  const db = { run(sql, params = {}) { return native.prepare(sql).run(params); }, exec(sql, params = {}) {
    const values = native.prepare(sql).all(params); if (!values.length) return [];
    const columns = Object.keys(values[0]); return [{ columns, values: values.map(row => columns.map(column => row[column])) }]; } };
  const rows = (_db, sql, params = {}) => native.prepare(sql).all(params);
  const scalar = (_db, sql, params = {}, fallback = null) => Object.values(rows(_db, sql, params)[0] || {})[0] ?? fallback;
  try {
    const format = Number(scalar(db, "SELECT value FROM app_meta WHERE key='amount_format_version'", {}, '1'));
    const unitV2 = inTemporaryFixture && /^business-manager-money-v2-runtime-[^\\/]+[\\/]/.test(relative)
      && process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES === '1' && process.env.BUSINESS_MANAGER_V2_RUNTIME_TEST === '1';
    if (format === 2 && !unitV2) assertNativeContract(native);
    else {
      assert(inTemporaryFixture && process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES === '1', 'Unsealed compatibility input must belong to an explicit unit fixture');
      assert(format === 1 || (unitV2 && Number(scalar(db, 'SELECT MAX(version) FROM schema_migrations')) === 19));
      assert.deepEqual(native.prepare('PRAGMA foreign_key_check').all(), []);
    }
    native.exec('BEGIN IMMEDIATE');
    const commission = require('../../src/store/customer-commission');
    const returnAccounts = require('../../src/store/return-accounts').createReturnAccountService(rows, scalar,
      connection => require('../../src/shared/money').currencyDescriptor(scalar(connection, "SELECT value FROM system_config WHERE code='currency_code'", {}, 'NGN')).code);
    const previousCurrency = require('../../src/shared/money').currencyDescriptor(scalar(db, "SELECT value FROM system_config WHERE code='currency_code'", {}, 'NGN')).code;
    // Establish old compatibility ownership before changing the fixture header.
    for (const customer of rows(db, 'SELECT id FROM customer')) {
      returnAccounts.initialize(db, customer.id);
      commission.ensureCustomerCommissionAccount(db, customer.id, previousCurrency);
    }
    const descriptor = require('../../src/shared/money').currencyDescriptor(currency);
    for (const [code, value] of [['currency_code', descriptor.code], ['currency_symbol', descriptor.symbol]]) {
      const previous = native.prepare('SELECT id,payload_json FROM system_config WHERE code=?').get(code); assert(previous);
      const payload = { ...JSON.parse(previous.payload_json), value };
      native.prepare('UPDATE system_config SET value=?,payload_json=? WHERE id=?').run(value, JSON.stringify(payload), previous.id);
    }
    returnAccounts.syncCompanyBalances(db);
    for (const customer of rows(db, 'SELECT id FROM customer')) {
      const account = commission.ensureCustomerCommissionAccount(db, customer.id, descriptor.code);
      commission.setCustomerCommissionAccount(db, customer.id, descriptor.code, { availableBalance: account.availableBalance, recoveryBalance: account.recoveryBalance });
    }
    if (format === 2) {
      require('../../src/store/currency-profiles').selectCurrencyProfiles(db, rows, descriptor.code);
      commission.syncCommissionCurrencySetup(db);
    }
    native.exec('COMMIT');
    require('../../src/shared/money').setActiveCurrency(descriptor);
  } catch (error) { try { native.exec('ROLLBACK'); } catch {} throw error; }
  finally { native.close(); }
}
function assertNativeContract(db) {
  const metadata = Object.fromEntries(db.prepare("SELECT key,value FROM app_meta WHERE key IN ('amount_format_version','relational_schema_version','ledger_generation')").all().map(row => [row.key, row.value]));
  assert.equal(Number(metadata.amount_format_version), 2);
  // The sealed V2 migration view is authoritative; relational_schema_version
  // remains the compatibility marker for the retired pre-V2 table layout.
  assert.equal(Number(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version), 19);
  assert(metadata.ledger_generation);
  assert.equal(db.prepare('SELECT stage FROM money_migration_control').get().stage, 'active');
  assert.equal(db.prepare("SELECT type FROM sqlite_master WHERE name='schema_migrations'").get().type, 'view');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  return metadata;
}

async function createTemplates(dataRoot, options, progress) {
  let pool = newPool(dataRoot);
  const actor = calls(pool).actor;
  const call = (...args) => calls(pool).call(...args), action = (...args) => calls(pool).action(...args), commission = (...args) => calls(pool).commission(...args);
  const historicalCurrency = async (config, currency) => {
    try { await action('desktop-system-record-save', { ...config, entity: 'configs', value: currency }); }
    catch (error) {
      if (error.code !== 'BUSINESS_CURRENCY_LOCKED') throw error;
      await pool.close();
      setHistoricalFixtureCurrency(path.join(dataRoot, 'business-manager.sqlite'), currency);
      pool = newPool(dataRoot); await pool.start();
    }
  };
  const customers = [], representatives = [], catalog = {}, templates = [];
  try {
    await pool.start();
    const runtime = await call('queryRuntimeState');
    assert.equal(runtime.__runtimeOnly, true);
    assert.equal(runtime.settings.amountFormatVersion, 2);
    assert.equal(runtime.__counts.orders, 0);
    const password = require('../../src/shared/mobile-order').hashPassword;
    const user = { ...runtime.users[0], username: 'scale-admin', password: password('ScaleFixture123!'), mustChangePassword: false };
    await call('setupInitialAdminSecurityInDatabase', [{ user,
      settings: { ...runtime.settings, initialAdminSetupRequired: false },
      securityQuestion: 'Isolated scale fixture?', securityAnswerHash: password('fixture-only'),
      recoveryCodeHash: password('fixture-only-recovery'),
      audit: { actor: 'scale-admin', action: 'initial-admin-setup', entityType: 'users', entityId: user.id, summary: 'Isolated scale fixture' } }]);
    await action('desktop-onboarding-start', { mode: 'new' });
    const company = runtime.configs.find(row => row.code === 'company_name');
    await action('desktop-system-record-save', { ...company, entity: 'configs', value: '规模验收隔离账套' });
    await action('desktop-onboarding-progress', { stepId: 'company', status: 'completed' });
    await action('desktop-onboarding-complete', { teachingSkipped: true });
    for (let index = 0; index < options.representatives; index++) {
      const result = await action('desktop-sales-rep-save', { name: 'Scale Rep ' + String(index).padStart(3, '0'), baseSalary: '0', commissionRate: 0.03 });
      representatives.push(result.row);
    }
    for (let index = 0; index < options.customers; index++) {
      const result = await action('desktop-customer-save', { name: 'Scale Customer ' + String(index).padStart(5, '0'),
        salesRep: representatives[index % representatives.length].name, returnBalance: '0', commissionBalance: '0' });
      customers.push(result.row);
    }
    const currencyConfig = runtime.configs.find(row => row.code === 'currency_code');
    for (const currency of ['NGN', 'USD']) {
      await historicalCurrency(currencyConfig, currency);
      const draft = await commission('desktop-commission-preset-apply', { mode: 'product_monthly' });
      await commission('desktop-commission-setup-confirm', { versionId: draft.versionId, confirmed: true, effectiveFrom: options.startDate });
      catalog[currency] = [];
      let category;
      for (let index = 0; index < options.goodsPerCurrency; index++) {
        const position = index % 5;
        if (position === 0) category = await action('desktop-goods-category-save', { name: 'Scale Catalog ' + currency + ' ' + String(index / 5).padStart(3, '0') });
        const result = await action('desktop-goods-save', { categoryId: category.id,
          name: '商品 ' + currency + ' ' + String(index).padStart(5, '0'), sku: 'SCALE-' + currency + '-' + String(index).padStart(5, '0'),
          size: String(8 + position * 2), color: ['NATURE', '1B', '27', '30', '613'][position],
          originalPrice: currency === 'NGN' ? String(10000 * (position + 1)) : String(10 * (position + 1)),
          stock: options.initialStock, warn: 50, customerCommissionRate: 0.05 });
        catalog[currency].push({ ...result.row, categoryName: category.row.name });
      }
    }
    for (const itemCount of [2, 5]) for (const mode of ['unpaid', 'zero', 'partial', 'paid']) for (const currency of ['NGN', 'USD']) {
      await historicalCurrency(currencyConfig, currency);
      const input = { customer: customers[0].name, items: catalog[currency].slice(0, itemCount).map((goods, index) => ({ goodsId: goods.id, quantity: 2 + index % 2 })), ...actor };
      const discounted = itemCount === 5;
      if (discounted) {
        input.pricing = { order: { kind: 'amount', value: currency === 'NGN' ? '1000' : '1.00' } };
        const preview = (await call('queryDatabaseDetail', [{ module: 'orderPricingPreview', ...input }])).row;
        Object.assign(input, { reason: 'Scale template discount', operationId: 'scale-template-' + itemCount + '-' + currency + '-' + mode,
          previewFingerprint: preview.previewFingerprint, expectedDatabaseRevision: preview.databaseRevision });
      }
      const order = (await call('mutateDesktopOrderCreateInDatabase', [input])).order;
      const step = currency === 'NGN' ? 10000n : 1n;
      const quarter = BigInt(order.payableAmount) / 4n / step * step;
      const payments = mode === 'unpaid' ? [] : mode === 'zero' ? [0n] : mode === 'partial' ? [quarter, quarter]
        : [quarter, quarter, BigInt(order.payableAmount) - quarter * 2n];
      for (const amount of payments) await call('mutateOrderPaymentInDatabase', [{ orderNo: order.orderNo, cashAmount: major(amount), collection: true, ...actor }]);
      templates.push({ id: order.id, orderNo: order.orderNo, currency, mode, itemCount, discounted });
      progress({ phase: 'real-business-templates', completed: templates.length, total: 17 });
    }
    await historicalCurrency(currencyConfig, 'NGN');
    const longOrder = (await call('mutateDesktopOrderCreateInDatabase', [{ customer: customers[0].name,
      items: catalog.NGN.slice(0, 5).map(goods => ({ goodsId: goods.id, quantity: 200 })), ...actor }])).order;
    for (let index = 0; index < options.longPayments; index++) {
      await call('mutateOrderPaymentInDatabase', [{ orderNo: longOrder.orderNo, cashAmount: '100', collection: true, ...actor }]);
      if ((index + 1) % 32 === 0) progress({ phase: 'real-long-payment-template', completed: index + 1, total: options.longPayments });
    }
    templates.push({ id: longOrder.id, orderNo: longOrder.orderNo, currency: 'NGN', mode: 'long-history', itemCount: 5 });
    return { customers, representatives, catalog, templates, credentials: { username: 'scale-admin', password: 'ScaleFixture123!' },
      longOrderNo: longOrder.orderNo, longOrderId: longOrder.id, currencyConfig };
  } finally { await pool.close(); }
}

function captureTemplates(db, metadata) {
  const ordinary = metadata.templates.filter(template => template.mode !== 'long-history');
  const ids = ordinary.map(template => template.id), numbers = ordinary.map(template => template.orderNo);
  const placeholders = ordinary.map(() => '?').join(',');
  const source = Object.fromEntries(TABLES.map(table => {
    const column = table === 'sales_order' ? 'id' : table === 'stock_history' ? 'source_no' : table === 'audit_log' ? 'entity_no' : 'order_id';
    const values = ['stock_history', 'audit_log'].includes(table) ? numbers : ids;
    return [table, db.prepare('SELECT * FROM ' + quote(table) + ' WHERE ' + quote(column) + ' IN (' + placeholders + ') ORDER BY rowid').all(...values)];
  }));
  const selected = ordinary.map(template => {
    const order = source.sales_order.find(row => row.id === template.id);
    return { ...template, order, rows: Object.fromEntries(TABLES.map(table => [table, source[table].filter(row =>
      table === 'sales_order' ? row.id === order.id : table === 'stock_history' ? row.source_no === order.order_no :
        table === 'audit_log' ? row.entity_no === order.order_no : row.order_id === order.id)])) };
  });
  return { source, selected };
}
function makeDateAllocator(options, templateCount, existingCount = templateCount, existingHotCount = 0) {
  const cloned = options.orders - existingCount;
  const hotCount = Math.min(Math.max(0, options.hotDayOrders - existingHotCount), cloned);
  const ordinary = cloned - hotCount;
  const hotDay = dayOffset(options.anchorDate, -1), lastOrdinary = dayOffset(hotDay, -1);
  const span = Math.max(1, Math.round((Date.parse(lastOrdinary + 'T12:00:00Z') - Date.parse(options.startDate + 'T12:00:00Z')) / 86400000));
  return { hotDay, hotCount, day(index) {
    const position = index - existingCount;
    return position >= ordinary ? hotDay : dayOffset(options.startDate, Math.floor(position * span / Math.max(1, ordinary)));
  } };
}
function expansionTransform(template, metadata, index, orderId, orderNo, date, ids) {
  const customer = index % 20 < 7 ? metadata.customers[0] : metadata.customers[1 + index % (metadata.customers.length - 1)];
  const catalog = metadata.catalog[template.currency], group = Math.floor(index / 16) % (catalog.length / 5);
  const goodsMap = new Map(catalog.slice(0, 5).map((goods, position) => [goods.id, catalog[group * 5 + position]]));
  const strings = new Map([[template.order.order_no, orderNo], [template.order.customer, customer.name],
    [template.order.customer_key, customer.name.toLowerCase()], [template.order.sales_rep, customer.salesRep], [template.order.sales_rep_key, customer.salesRep.toLowerCase()]]);
  strings.set(catalog[0].categoryName, catalog[group * 5].categoryName);
  for (const row of template.rows.sales_order_item) {
    strings.set(row.line_id, orderNo + ':' + row.line_index);
    strings.set(row.item_name, canonicalGoodsDisplayName(goodsMap.get(row.goods_id)));
  }
  const eventKey = value => value.includes(template.order.order_no) ? value.split(template.order.order_no).join(orderNo) : value + ':scale:' + orderId;
  for (const row of template.rows.customer_commission_ledger) if (row.event_key) strings.set(row.event_key, eventKey(row.event_key));
  for (const row of template.rows.order_payment) if (row.commission_event_key && !strings.has(row.commission_event_key)) strings.set(row.commission_event_key, eventKey(row.commission_event_key));
  for (const row of template.rows.order_pricing_operation) if (row.operation_id) strings.set(row.operation_id, 'scale-pricing-' + orderId + '-' + crypto.createHash('sha256').update(row.operation_id).digest('hex').slice(0, 12));
  const replacements = [...strings.entries()].filter(([from]) => typeof from === 'string' && from).sort((a, b) => b[0].length - a[0].length);
  const collectionTables = { items: 'sales_order_item', paymentRecords: 'order_payment', allocations: 'order_payment_item_allocation', paymentTenders: 'order_payment_tender' };
  const dateKeys = /^(date|time|orderDate|order_date|accountingDate|accounting_date|payTime|pay_time|createdAt|created_at|updatedAt|updated_at|changedAt|changed_at|occurredAt|occurred_at|customerCommissionRateLockedAt|salesCommissionRateLockedAt|customer_commission_rate_locked_at|sales_commission_rate_locked_at)$/;
  const monthKeys = /^(period|commissionPeriod|commission_period)$/;
  const text = (value, key) => {
    if (dateKeys.test(key) && /^\d{4}-\d{2}-\d{2}/.test(value)) return date + value.slice(10);
    if (monthKeys.test(key) && /^\d{4}-\d{2}$/.test(value)) return date.slice(0, 7);
    if (strings.has(value)) return strings.get(value);
    let result = value;
    for (const [from, to] of replacements) if (from === template.order.order_no || from.includes(':') || from.startsWith('scale-template-')) result = result.split(from).join(to);
    return result;
  };
  const transform = (value, table, root = false, key = '') => {
    if (Array.isArray(value)) return value.map(row => transform(row, table, true));
    if (!value || typeof value !== 'object') return typeof value === 'string' ? text(value, key) : value;
    const result = {};
    for (const [field, fieldValue] of Object.entries(value)) {
      if (field === 'id' && root && ids[table]?.has(fieldValue)) result[field] = ids[table].get(fieldValue);
      else if (['order_id', 'orderId'].includes(field) || field === 'parentId' && table === 'sales_order_item') result[field] = orderId;
      else if (['payment_id', 'paymentId'].includes(field)) result[field] = ids.order_payment.get(fieldValue) ?? fieldValue;
      else if (['customer_id', 'customerId', 'commissionCustomerId'].includes(field)) result[field] = customer.id;
      else if (['goods_id', 'goodsId'].includes(field)) result[field] = goodsMap.get(Number(fieldValue))?.id ?? fieldValue;
      else if (['categoryId', 'category_id'].includes(field) && Number(fieldValue) === catalog[0].categoryId) result[field] = catalog[group * 5].categoryId;
      else if (['entity_id', 'entityId'].includes(field) && table === 'audit_log') result[field] = orderId;
      else if (['ruleSnapshot', 'commissionRuleSnapshot', 'commission_rule_snapshot_json'].includes(field)) result[field] = fieldValue;
      else if (table === 'audit_log' && ['before', 'after'].includes(field)) result[field] = transform(fieldValue, 'sales_order', true, field);
      else if ((field.endsWith('_json') || table === 'audit_log' && ['beforeJson', 'afterJson'].includes(field)) && typeof fieldValue === 'string') {
        const orderSnapshot = table === 'order_pricing_history' && ['before_json', 'after_json'].includes(field)
          || table === 'audit_log' && ['beforeJson', 'afterJson'].includes(field);
        try { result[field] = json(transform(JSON.parse(fieldValue), orderSnapshot ? 'sales_order' : table, field === 'payload_json' || orderSnapshot)); }
        catch (error) { if (!(error instanceof SyntaxError)) throw error; result[field] = fieldValue; }
      } else result[field] = transform(fieldValue, collectionTables[field] || table, false, field);
    }
    return result;
  };
  return transform;
}
function expandTemplates(file, metadata, options, progress) {
  const db = open(file);
  try {
    assertNativeContract(db);
    const { source, selected } = captureTemplates(db, metadata);
    const integerIdTables = new Set(TABLES.filter(table => db.prepare('PRAGMA table_info(' + quote(table) + ')').all().some(column => column.name === 'id')));
    const nextIds = Object.fromEntries(TABLES.map(table => [table, integerIdTables.has(table) ? Number(db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM ' + quote(table)).get().id) : 0]));
    const inserts = Object.fromEntries(TABLES.filter(table => source[table].length).map(table => {
      const columns = Object.keys(source[table][0]);
      const statement = db.prepare('INSERT INTO ' + quote(table) + '(' + columns.map(quote).join(',') + ') VALUES(' + columns.map(() => '?').join(',') + ')');
      return [table, row => statement.run(...columns.map(column => row[column] ?? null))];
    }));
    const stock = new Map(db.prepare('SELECT id,stock FROM goods').all().map(row => [row.id, row.stock]));
    const counters = new Map(db.prepare("SELECT * FROM business_no_counter WHERE prefix='SO'").all().map(row => [row.business_date, { ...row }]));
    const counterTemplate = db.prepare("SELECT * FROM business_no_counter WHERE prefix='SO' LIMIT 1").get();
    assert(counterTemplate, 'Real template creation must reserve ordinary SO counters');
    const existingCount = Number(db.prepare('SELECT COUNT(*) AS count FROM sales_order').get().count);
    assert(existingCount >= metadata.templates.length && existingCount <= options.orders);
    // A previous preparatory batch may have been interrupted before the old
    // generator's final counter flush. Recover only upwards from actual SOs.
    for (const row of db.prepare(`SELECT substr(order_no,4,4)||'-'||substr(order_no,8,2)||'-'||substr(order_no,10,2) AS date,
      MAX(CAST(substr(order_no,13) AS INTEGER)) AS value FROM sales_order
      WHERE order_no GLOB 'SO-????????-?????' GROUP BY substr(order_no,4,8)`).all()) {
      const counter = counters.get(row.date) || { ...counterTemplate, business_date: row.date, max_no: 0 };
      counter.max_no = Math.max(Number(counter.max_no), Number(row.value));
      assert(counter.max_no <= 99999);
      counter.counter_key = 'SO:' + row.date; counters.set(row.date, counter);
    }
    const columns = Object.keys(counterTemplate);
    const counterUpsert = db.prepare('INSERT INTO business_no_counter(' + columns.map(quote).join(',') + ') VALUES(' + columns.map(() => '?').join(',') + ') ON CONFLICT(counter_key) DO UPDATE SET max_no=MAX(max_no,excluded.max_no),payload_json=excluded.payload_json,updated_at=excluded.updated_at');
    const persistCounters = dates => {
      for (const date of dates) {
        const counter = counters.get(date), payload = JSON.parse(counter.payload_json);
        Object.assign(payload, { key: counter.counter_key, value: counter.max_no }); counter.payload_json = json(payload);
        counterUpsert.run(...columns.map(column => counter[column] ?? null));
      }
    };
    db.exec('BEGIN IMMEDIATE');
    try { persistCounters(counters.keys()); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    const hotDay = dayOffset(options.anchorDate, -1);
    const existingHotCount = Number(db.prepare('SELECT COUNT(*) AS count FROM sales_order WHERE substr(order_date,1,10)=?').get(hotDay).count);
    const dates = makeDateAllocator(options, metadata.templates.length, existingCount, existingHotCount);
    const trace = [], batches = [];
    const started = performance.now();
    for (let batchStart = existingCount; batchStart < options.orders; batchStart += options.batchSize) {
      const batchEnd = Math.min(options.orders, batchStart + options.batchSize), batchStarted = performance.now();
      const changedDates = new Set();
      db.exec('BEGIN IMMEDIATE');
      try {
        for (let index = batchStart; index < batchEnd; index++) {
          const template = selected[(index - metadata.templates.length) % selected.length];
          const customer = index % 20 < 7 ? metadata.customers[0] : metadata.customers[1 + index % (metadata.customers.length - 1)];
          const date = dates.day(index), counter = counters.get(date) || { ...counterTemplate, business_date: date, max_no: 0 };
          counter.max_no++; assert(counter.max_no <= 99999, 'The existing daily number cap must never be exceeded');
          const orderNo = 'SO-' + date.replaceAll('-', '') + '-' + String(counter.max_no).padStart(5, '0');
          counter.counter_key = 'SO:' + date; counters.set(date, counter);
          changedDates.add(date);
          const orderId = ++nextIds.sales_order;
          const ids = { sales_order: new Map([[template.order.id, orderId]]) };
          for (const table of TABLES.slice(1)) ids[table] = new Map(integerIdTables.has(table) ? template.rows[table].map(row => [row.id, ++nextIds[table]]) : []);
          const transform = expansionTransform(template, metadata, index, orderId, orderNo, date, ids);
          for (const table of TABLES) for (const original of template.rows[table]) {
            const row = transform(original, table, true);
            if (table === 'sales_order' && row.client_order_id) row.client_order_id = 'scale-client-' + orderId;
            if (table === 'stock_history') {
              row.before_stock = stock.get(row.goods_id); row.after_stock = row.before_stock + row.change_qty;
              stock.set(row.goods_id, row.after_stock);
              const payload = JSON.parse(row.payload_json); Object.assign(payload, { beforeStock: row.before_stock, afterStock: row.after_stock }); row.payload_json = json(payload);
            }
            inserts[table](row);
          }
          if (trace.length < 32 || index === options.orders - 1 || index === options.orders - dates.hotCount) trace.push({ index, orderId, orderNo, date, customerId: customer.id, currency: template.currency, mode: template.mode });
        }
        for (const [id, quantity] of stock) db.prepare("UPDATE goods SET stock=?,payload_json=json_set(payload_json,'$.stock',?) WHERE id=?").run(quantity, quantity, id);
        persistCounters(changedDates);
        db.prepare("INSERT INTO app_meta(key,value) VALUES('scale_fixture_rows',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(batchEnd));
        db.exec('COMMIT');
      } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
      const durationMs = performance.now() - batchStarted;
      batches.push({ start: batchStart, end: batchEnd, durationMs });
      progress({ phase: 'native-batch-expansion', completed: batchEnd, total: options.orders, durationMs });
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      persistCounters(counters.keys());
      db.exec("UPDATE app_meta SET value='1' WHERE key='app_state_snapshot_dirty'; UPDATE dashboard_revision SET revision=revision+1 WHERE id=1; COMMIT;");
    } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
    assertNativeContract(db);
    return { durationMs: performance.now() - started, initialOrderCount: existingCount, batches, trace,
      hotDay: dates.hotDay, hotDayOrders: existingHotCount + dates.hotCount,
      rowCounts: Object.fromEntries(TABLES.map(table => [table, Number(db.prepare('SELECT COUNT(*) AS count FROM ' + quote(table)).get().count)])) };
  } finally { db.close(); }
}

async function rebuild(dataRoot, progress) {
  const pool = newPool(dataRoot);
  try {
    await pool.start();
    const { call } = calls(pool);
    const started = performance.now();
    progress({ phase: 'rebuild-derived-data', started: true });
    await call('rebuildDatabaseSummaries', [], { timeoutMs: 4 * 60 * 60 * 1000 });
    const runtime = await call('queryRuntimeState');
    assert.equal(runtime.__runtimeOnly, true); assert.equal(runtime.goods.length, 0); assert.equal(runtime.orders.length, 0);
    progress({ phase: 'rebuild-derived-data', completed: true, durationMs: performance.now() - started });
    return { durationMs: performance.now() - started, counts: runtime.__counts };
  } finally { await pool.close(); }
}

module.exports = { repository, TABLES, SOURCE_FILES, open, json, writeJson, sourceHashes, sha256, assertNativeContract,
  createTemplates, captureTemplates, expansionTransform, expandTemplates, rebuild, newPool, calls, setHistoricalFixtureCurrency, major, dayOffset };
