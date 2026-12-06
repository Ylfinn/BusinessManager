const assert = require("assert/strict");
const fs = require("fs");
const Module = require("module");
const path = require("path");
const { spawnSync } = require("child_process");
const initSqlJs = require("../vendor/sqljs/node_modules/sql.js");
const { uniqueTestDir, removeDir } = require("./test-paths");

const restartMode = process.argv[2] === "--restart-check";
const ambiguousMode = process.argv[2] === "--ambiguous-check";
const missingReturnEvidence = process.argv.includes('--missing-return-evidence');
const testUserData = restartMode || (ambiguousMode && process.argv[3])
  ? path.resolve(process.argv[3])
  : uniqueTestDir(ambiguousMode
    ? "test-customer-commission-ambiguous-migration"
    : "test-customer-commission-migration");
process.env.BUSINESS_MANAGER_USER_DATA = testUserData;
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "1";
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = "1";

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") return { app: { getPath: () => testUserData } };
  return originalLoad.call(this, request, parent, isMain);
};

function scalar(db, sql, params = {}) {
  const result = db.exec(sql, params);
  return result[0]?.values?.[0]?.[0];
}

function rows(db, sql, params = {}) {
  const result = db.exec(sql, params);
  if (!result.length) return [];
  const columns = result[0].columns;
  return result[0].values.map((values) => Object.fromEntries(columns.map((column, index) => [column, values[index]])));
}

function legacyPayableSchema(db) {
  db.run("PRAGMA foreign_keys = OFF");
  db.run("DROP TABLE customer_commission_payable_item");
  db.run("DROP TABLE customer_commission_payable");
  db.run(`CREATE TABLE customer_commission_payable (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    payable_no TEXT NOT NULL UNIQUE,
    period_id INTEGER NOT NULL,
    period TEXT NOT NULL,
    customer_id INTEGER NOT NULL,
    customer_name_snapshot TEXT NOT NULL,
    currency_code TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('draft', 'reviewed', 'paid', 'credited', 'void')),
    base_amount INTEGER NOT NULL DEFAULT 0,
    gross_earned INTEGER NOT NULL DEFAULT 0,
    instant_deduction INTEGER NOT NULL DEFAULT 0,
    wallet_credited INTEGER NOT NULL DEFAULT 0,
    offline_paid INTEGER NOT NULL DEFAULT 0,
    recovery_amount INTEGER NOT NULL DEFAULT 0,
    adjustment_amount INTEGER NOT NULL DEFAULT 0,
    net_payable INTEGER NOT NULL DEFAULT 0,
    settlement_type TEXT,
    reviewed_at TEXT,
    reviewed_by TEXT,
    settled_at TEXT,
    settled_by TEXT,
    settlement_reason TEXT,
    revision INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    UNIQUE (period_id, customer_id),
    FOREIGN KEY (period_id) REFERENCES customer_commission_period(id) ON DELETE RESTRICT
  )`);
  db.run(`CREATE TABLE customer_commission_payable_item (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    payable_id INTEGER NOT NULL,
    ledger_id INTEGER NOT NULL,
    line_index INTEGER NOT NULL,
    amount INTEGER NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    UNIQUE (payable_id, ledger_id),
    FOREIGN KEY (payable_id) REFERENCES customer_commission_payable(id) ON DELETE CASCADE,
    FOREIGN KEY (ledger_id) REFERENCES customer_commission_ledger(id) ON DELETE RESTRICT
  )`);
  db.run("PRAGMA foreign_keys = ON");
}

async function createV13Fixture(SQL, sqlitePath) {
  const db = new SQL.Database();
  db.run(fs.readFileSync(path.join(__dirname, "..", "database", "schema.sql"), "utf8"));
  legacyPayableSchema(db);
  db.run("DELETE FROM schema_migrations");
  db.run("INSERT INTO schema_migrations (version) VALUES (13)");
  db.run(`INSERT INTO app_meta (key, value) VALUES
    ('relational_authoritative', '1'),
    ('settings_json', '{"currencyCode":"NGN","currencySymbol":"₦"}')`);
  db.run(`INSERT INTO app_state (key, value, updated_at)
    VALUES ('state', '{"settings":{"currencyCode":"NGN","currencySymbol":"₦"}}', datetime('now'))`);
  db.run(`INSERT INTO system_config (id, code, name, value, type, is_system, payload_json) VALUES
    (1, 'currency_code', '币种代码', 'NGN', 'text', 1, '{}'),
    (2, 'currency_symbol', '币种符号', '₦', 'text', 1, '{}')`);
  db.run(`INSERT INTO sales_representative
    (id, name, name_key, phone, commission_rate, mobile_enabled, payload_json)
    VALUES (1, '迁移销售', '迁移销售', '08000000001', 0, 1, '{}')`);
  db.run(`INSERT INTO customer
    (id, name, name_key, phone, address, sales_rep, sales_rep_key,
      return_balance, commission_balance, mobile_enabled, payload_json)
    VALUES
      (1, '历史客户', '历史客户', '08000000011', 'Lagos', '迁移销售', '迁移销售',
        0, 12000, 1, '{"commissionRecoveryBalance":3000}'),
      (2, 'V13客户', 'V13客户', '08000000012', 'Abuja', '迁移销售', '迁移销售',
        0, 7000, 1, '{}')`);
  db.run(`INSERT INTO goods_category
    (id, parent_id, name, code, priority, hide, discount, stock_warn, payload_json)
    VALUES (1, NULL, '迁移分类', 'MIG', 0, 0, 1, 0, '{}')`);
  db.run(`INSERT INTO goods
    (id, category_id, name, size, color, price, discount, stock, warn,
      promoted, promoted_priority, customer_commission_rate, status, sort_order, payload_json)
    VALUES (1, 1, '迁移商品', '10', '黑色', 100000, 1, 10, 0,
      0, 0, 0.05, '在售', 0, '{}')`);
  const orderPayload = {
    id: 1,
    orderNo: "LEGACY-ORDER-001",
    date: "2026-06-10 09:00:00",
    customer: "历史客户",
    customerId: 1,
    salesRep: "迁移销售",
    quantity: 1,
    orderAmount: 100000,
    payableAmount: 100000,
    paidAmount: 100000,
    arrearsAmount: 0,
    status: "已结清",
    collectionProcessed: true,
    items: [{
      lineId: "LEGACY-LINE-001",
      goodsId: 1,
      itemName: "迁移分类-迁移商品",
      unitPrice: 100000,
      quantity: 1,
      amount: 100000,
      customerCommissionRate: 0.05
    }],
    paymentRecords: [{
      time: "2026-06-10 10:00:00",
      amount: 100000,
      cashAmount: 99000,
      commissionDeduction: 1000,
      customerCommissionRate: 0.05,
      recordedAction: true,
      allocations: [{
        orderLineId: "LEGACY-LINE-001",
        goodsId: 1,
        itemName: "迁移分类-迁移商品",
        paymentAmount: 100000,
        commissionBase: 100000,
        customerCommissionRate: 0.05,
        commissionAmount: 5000
      }]
    }]
  };
  db.run(`INSERT INTO sales_order (
      id, order_no, order_date, accounting_date, financial_effective,
      customer, customer_id, sales_rep, quantity, order_amount, payable_amount,
      paid_amount, arrears_amount, status, collection_processed, source,
      customer_key, sales_rep_key, created_at, updated_at, payload_json
    ) VALUES (1, 'LEGACY-ORDER-001', '2026-06-10 09:00:00', '2026-06-10 10:00:00', 1,
      '历史客户', 1, '迁移销售', 1, 100000, 100000, 100000, 0, '已结清', 1,
      '历史导入', '历史客户', '迁移销售', '2026-06-10 09:00:00', '2026-06-10 10:00:00', $payload)`, {
    $payload: JSON.stringify(orderPayload)
  });
  db.run(`INSERT INTO sales_order_item (
      id, order_id, order_no, line_index, line_id, order_date, accounting_date,
      financial_effective, customer, customer_id, customer_key, sales_rep,
      sales_rep_key, status, goods_id, item_name, size, color, unit_price,
      quantity, amount, customer_commission_rate, payload_json
    ) VALUES (1, 1, 'LEGACY-ORDER-001', 1, 'LEGACY-LINE-001',
      '2026-06-10 09:00:00', '2026-06-10 10:00:00', 1, '历史客户', 1,
      '历史客户', '迁移销售', '迁移销售', '已结清', 1, '迁移分类-迁移商品',
      '10', '黑色', 100000, 1, 100000, 0.05, '{}')`);
  db.run(`INSERT INTO order_payment (
      id, order_id, order_no, customer, customer_id, customer_key, sales_rep,
      sales_rep_key, pay_time, amount, cash_amount, return_deduction,
      commission_deduction, remaining, customer_commission_rate,
      sales_commission_rate, method, source, recorded_action, payload_json
    ) VALUES (1, 1, 'LEGACY-ORDER-001', '历史客户', 1, '历史客户', '迁移销售',
      '迁移销售', '2026-06-10 10:00:00', 100000, 99000, 0, 1000, 0,
      0.05, 0, '现金', '历史收款', 1, '{}')`);
  db.run(`INSERT INTO order_payment_item_allocation (
      id, payment_id, order_id, order_no, order_line_id, goods_id, item_name,
      payment_amount, commission_base, customer_commission_rate,
      commission_amount, payload_json
    ) VALUES (1, 1, 1, 'LEGACY-ORDER-001', 'LEGACY-LINE-001', 1,
      '迁移分类-迁移商品', 100000, 100000, 0.05, 5000, '{}')`);
  const returnPayload = {
    id: 1,
    returnNo: "LEGACY-RETURN-001",
    date: "2026-06-20 11:00:00",
    sourceOrderNo: "LEGACY-ORDER-001",
    customer: "历史客户",
    customerId: 1,
    salesRep: "迁移销售",
    quantity: 1,
    deductionAmount: 20000,
    customerCommissionRate: 0.05,
    items: [{
      sourceOrderLineId: "LEGACY-LINE-001",
      goodsId: 1,
      itemName: "迁移分类-迁移商品",
      unitPrice: 20000,
      quantity: 1,
      amount: 20000,
      customerCommissionRate: 0.05
    }]
  };
  if (!missingReturnEvidence) {
    returnPayload.commissionReversal = 1000;
    returnPayload.items[0].commissionReversal = 1000;
    returnPayload.items[0].originalCommissionEarned = 1000;
  }
  db.run(`INSERT INTO return_order (
      id, return_no, return_date, source_order_no, customer, customer_id,
      customer_key, sales_rep, sales_rep_key, quantity, deduction_amount,
      customer_commission_rate, sales_commission_rate, created_at, updated_at,
      payload_json
    ) VALUES (1, 'LEGACY-RETURN-001', '2026-06-20 11:00:00',
      'LEGACY-ORDER-001', '历史客户', 1, '历史客户', '迁移销售', '迁移销售',
      1, 20000, 0.05, 0, '2026-06-20 11:00:00', '2026-06-20 11:00:00', $payload)`, {
    $payload: JSON.stringify(returnPayload)
  });
  db.run(`INSERT INTO return_order_item (
      id, return_id, return_no, line_index, source_order_line_id, goods_id,
      item_name, size, color, unit_price, quantity, amount,
      customer_commission_rate, payload_json
    ) VALUES (1, 1, 'LEGACY-RETURN-001', 1, 'LEGACY-LINE-001', 1,
      '迁移分类-迁移商品', '10', '黑色', 20000, 1, 20000, 0.05, '{}')`);
  db.run(`INSERT INTO customer_commission_settlement
    (id, customer_id, customer_name, period, settled_at, amount, payload_json)
    VALUES
      (1, 1, '历史客户', '2026-06', '2026-07-02 12:00:00', 2000,
        '{"targetType":"offline","grossAmount":2000}'),
      (2, 1, '历史客户', '2026-06', '2026-07-03 12:00:00', 500,
        '{"targetType":"account","grossAmount":500}')`);

  const existingSnapshot = JSON.stringify({
    id: 900,
    type: "product_rate",
    basis: "actual_payment",
    tierAlgorithm: "volume",
    fulfillmentType: "monthly",
    currencyCode: "NGN",
    moneyStep: 100,
    businessTimeZone: "Africa/Lagos"
  });
  db.run(`INSERT INTO commission_rule
    (id, code, name, description, is_system, created_by, created_at, updated_at, payload_json)
    VALUES (900, 'v13-existing-rule', 'V13已有规则', '', 0, 'v13',
      '2026-05-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z', '{}')`);
  db.run(`INSERT INTO commission_rule_version (
      id, rule_id, version_no, status, rule_type, basis_type, tier_algorithm,
      fulfillment_type, deduction_rate_scale, currency_code, money_step,
      business_time_zone, customer_visible, progress_visible, effective_from,
      activated_at, activated_by, change_reason, snapshot_json, created_by,
      created_at, updated_at, payload_json
    ) VALUES (900, 900, 1, 'active', 'product_rate', 'actual_payment', 'volume',
      'monthly', 0, 'NGN', 100, 'Africa/Lagos', 1, 0,
      '2026-05-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z', 'v13',
      'V13已有业务', $snapshot, 'v13', '2026-05-01T00:00:00.000Z',
      '2026-05-01T00:00:00.000Z', $snapshot)`, { $snapshot: existingSnapshot });
  db.run(`INSERT INTO customer_commission_period
    (id, period, business_time_zone, status, generated_at, generated_by, revision, payload_json)
    VALUES (900, '2026-05', 'Africa/Lagos', 'generated',
      '2026-06-01T00:00:00.000Z', 'v13', 1, '{}')`);
  db.run(`INSERT INTO customer_commission_ledger (
      id, event_key, customer_id, customer_name_snapshot, period, event_type,
      occurred_at, rule_version_id, currency_code, base_amount, earned_amount,
      deferred_amount, balance_delta, status, source_type, source_id,
      adjustment_reason, actor, created_at, payload_json
    ) VALUES (900, 'v13-existing-event', 2, 'V13客户', '2026-05',
      'earned', '2026-05-20T10:00:00.000Z', 900, 'NGN', 20000, 1000,
      1000, 7000, 'posted', 'v13', '900', 'V13已有数据', 'v13',
      '2026-05-20T10:00:00.000Z', '{}')`);
  db.run(`INSERT INTO customer_commission_account
    (customer_id, currency_code, available_balance, recovery_balance,
      created_at, updated_at, payload_json)
    VALUES (2, 'NGN', 7000, 0, '2026-05-20T10:00:00.000Z',
      '2026-05-20T10:00:00.000Z', '{}')`);
  db.run(`INSERT INTO customer_commission_payable (
      id, payable_no, period_id, period, customer_id, customer_name_snapshot,
      currency_code, status, base_amount, gross_earned, net_payable,
      revision, created_at, updated_at, payload_json
    ) VALUES (900, 'V13-PAY-900', 900, '2026-05', 2, 'V13客户', 'NGN',
      'draft', 20000, 1000, 1000, 0, '2026-06-01T00:00:00.000Z',
      '2026-06-01T00:00:00.000Z', '{}')`);
  db.run(`INSERT INTO customer_commission_payable_item
    (id, payable_id, ledger_id, line_index, amount, payload_json)
    VALUES (900, 900, 900, 1, 1000, '{}')`);

  fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
  fs.writeFileSync(sqlitePath, Buffer.from(db.export()));
  db.close();
}

async function inspectDatabase(SQL, sqlitePath) {
  const db = new SQL.Database(fs.readFileSync(sqlitePath));
  const payableIndexes = rows(db, "PRAGMA index_list(customer_commission_payable)")
    .filter((row) => Number(row.unique) === 1)
    .map((row) => rows(db, `PRAGMA index_info(${row.name})`).map((column) => column.name).join("|"));
  const inspection = {
    schemaVersion: Number(scalar(db, "SELECT MAX(version) FROM schema_migrations") || 0),
    payableIndexes,
    ruleMigration: String(scalar(db, "SELECT value FROM app_meta WHERE key = 'migration_customer_commission_rules_v1'") || ""),
    pendingMigration: String(scalar(db, "SELECT value FROM app_meta WHERE key = 'migration_customer_commission_rules_pending_v1'") || ""),
    accountMigration: String(scalar(db, "SELECT value FROM app_meta WHERE key = 'migration_customer_commission_accounts_v14'") || ""),
    v14AccountReconciliationCount: Number(scalar(db, `SELECT COUNT(*) FROM customer_commission_ledger
      WHERE event_type = 'account_migration_reconciliation'
        AND event_key LIKE 'customer-commission:migration:v14:account:%'`) || 0),
    pendingReturnCount: Number(scalar(db, `SELECT COUNT(*) FROM return_order
      WHERE instr(payload_json, '\"commissionMigrationCustomerPending\":true') > 0`) || 0),
    pendingCustomerIdInPayload: Number(scalar(db, `SELECT COUNT(*) FROM return_order
      WHERE instr(payload_json, '\"commissionMigrationCustomerPending\":true') > 0
        AND (instr(payload_json, '\"customerId\":') > 0 OR instr(payload_json, '\"commissionCustomerId\":') > 0)`) || 0),
    legacyRuleCount: Number(scalar(db, "SELECT COUNT(*) FROM commission_rule WHERE code = 'legacy-product-rate-monthly'") || 0),
    ledgerCount: Number(scalar(db, "SELECT COUNT(*) FROM customer_commission_ledger") || 0),
    payableCount: Number(scalar(db, "SELECT COUNT(*) FROM customer_commission_payable") || 0),
    payableItemCount: Number(scalar(db, "SELECT COUNT(*) FROM customer_commission_payable_item") || 0),
    existingLedgerCount: Number(scalar(db, "SELECT COUNT(*) FROM customer_commission_ledger WHERE event_key = 'v13-existing-event'") || 0),
    existingPayableCount: Number(scalar(db, "SELECT COUNT(*) FROM customer_commission_payable WHERE id = 900 AND payable_no = 'V13-PAY-900'") || 0),
    existingPayableItemCount: Number(scalar(db, "SELECT COUNT(*) FROM customer_commission_payable_item WHERE id = 900 AND payable_id = 900 AND ledger_id = 900") || 0),
    legacyPayment: rows(db, `SELECT customer_id AS customerId, base_amount AS baseAmount,
      earned_amount AS earnedAmount, deduction_amount AS deductionAmount,
      deferred_amount AS deferredAmount FROM customer_commission_ledger
      WHERE event_key = 'legacy-payment:1' LIMIT 1`)[0] || null,
    legacySettlementCount: Number(scalar(db, "SELECT COUNT(*) FROM customer_commission_ledger WHERE event_key LIKE 'legacy-settlement:%'") || 0),
    legacySettlementPayableCount: Number(scalar(db, "SELECT COUNT(*) FROM customer_commission_payable WHERE payable_no = 'LEGACY-202606-1'") || 0),
    legacySettlementPayableItemCount: Number(scalar(db, `SELECT COUNT(*)
      FROM customer_commission_payable_item i
      JOIN customer_commission_payable p ON p.id = i.payable_id
      WHERE p.payable_no = 'LEGACY-202606-1'`) || 0),
    legacyReturn: rows(db, `SELECT customer_id AS customerId, period,
      base_amount AS baseAmount, earned_amount AS earnedAmount,
      deferred_amount AS deferredAmount FROM customer_commission_ledger
      WHERE event_key = 'legacy-return:1' LIMIT 1`)[0] || null,
    orderSnapshot: rows(db, `SELECT commission_rule_version_id AS versionId,
      commission_currency_code AS currencyCode, commission_basis_type AS basisType,
      commission_rule_type AS ruleType FROM sales_order WHERE id = 1`)[0] || null,
    paymentSnapshot: rows(db, `SELECT commission_rule_version_id AS versionId,
      commission_event_key AS eventKey, commission_period AS period,
      commission_earned AS earnedAmount, commission_deferred AS deferredAmount
      FROM order_payment WHERE id = 1`)[0] || null,
    accounts: rows(db, `SELECT customer_id AS customerId, currency_code AS currencyCode,
      available_balance AS availableBalance, recovery_balance AS recoveryBalance
      FROM customer_commission_account ORDER BY customer_id, currency_code`),
    ledgerCustomers: rows(db, "SELECT DISTINCT customer_id AS customerId FROM customer_commission_ledger ORDER BY customer_id").map((row) => Number(row.customerId)),
    duplicateEventKeys: Number(scalar(db, `SELECT COUNT(*) FROM (
      SELECT event_key FROM customer_commission_ledger GROUP BY event_key HAVING COUNT(*) > 1
    )`) || 0),
    accountLedgerMismatchCount: Number(scalar(db, `SELECT COUNT(*) FROM customer_commission_account a
      WHERE a.available_balance <> COALESCE((SELECT SUM(l.balance_delta) FROM customer_commission_ledger l
        WHERE l.customer_id = a.customer_id AND l.currency_code = a.currency_code
          AND l.status IN ('posted', 'settled')), 0)
        OR a.recovery_balance <> COALESCE((SELECT SUM(l.recovery_delta) FROM customer_commission_ledger l
          WHERE l.customer_id = a.customer_id AND l.currency_code = a.currency_code
            AND l.status IN ('posted', 'settled')), 0)`) || 0)
  };
  db.close();
  return inspection;
}

function importedLegacyState(baseState) {
  const state = JSON.parse(JSON.stringify(baseState));
  state.salesReps = [{ id: 101, name: "导入销售", phone: "08000000101", commissionRate: 0, mobileEnabled: true }];
  state.customers = [{
    id: 101,
    name: "JSON历史客户",
    phone: "08000000111",
    address: "Port Harcourt",
    salesRep: "导入销售",
    returnBalance: 0,
    commissionBalance: 9000,
    commissionRecoveryBalance: 2000,
    mobileEnabled: true,
    commissionSettlements: [{
      period: "2026-07",
      settledAt: "2026-08-02 12:00:00",
      amount: 1000,
      targetType: "offline"
    }]
  }];
  state.goodsCategories = [{ id: 101, name: "导入分类", code: "JSON", priority: 0, hide: false, discount: 1 }];
  state.goods = [{
    id: 101,
    categoryId: 101,
    category: "导入分类",
    name: "导入商品",
    size: "12",
    color: "棕色",
    originalPrice: 100000,
    price: 100000,
    stock: 10,
    warn: 0,
    customerCommissionRate: 0.03,
    status: "在售",
    hide: false,
    priority: 0
  }];
  state.orders = [{
    id: 101,
    orderNo: "JSON-LEGACY-001",
    date: "2026-07-10 09:00:00",
    customer: "JSON历史客户",
    customerId: 101,
    salesRep: "导入销售",
    quantity: 1,
    orderAmount: 100000,
    payableAmount: 100000,
    paidAmount: 100000,
    arrearsAmount: 0,
    status: "已结清",
    collectionProcessed: true,
    collectionProcessedAt: "2026-07-10 10:00:00",
    items: [{
      lineId: "JSON-LINE-001",
      goodsId: 101,
      itemName: "导入分类-导入商品",
      size: "12",
      color: "棕色",
      unitPrice: 100000,
      quantity: 1,
      amount: 100000,
      customerCommissionRate: 0.03
    }],
    paymentRecords: [{
      customerId: 101,
      time: "2026-07-10 10:00:00",
      amount: 100000,
      cashAmount: 97000,
      returnDeduction: 0,
      commissionDeduction: 3000,
      customerCommissionRate: 0.03,
      source: "历史收款",
      method: "现金",
      recordedAction: true,
      remaining: 0,
      allocations: [{
        orderLineId: "JSON-LINE-001",
        goodsId: 101,
        itemName: "导入分类-导入商品",
        paymentAmount: 100000,
        commissionBase: 100000,
        customerCommissionRate: 0.03,
        commissionAmount: 3000
      }]
    }]
  }, {
    id: 102,
    orderNo: "JSON-LEGACY-PAID-AMOUNT-ONLY",
    date: "2026-07-11 09:00:00",
    customer: "JSON历史客户",
    customerId: 101,
    salesRep: "导入销售",
    quantity: 1,
    orderAmount: 100000,
    payableAmount: 80000,
    paidAmount: 80000,
    arrearsAmount: 0,
    status: "已结清",
    collectionProcessed: true,
    collectionProcessedAt: "2026-07-11 10:00:00",
    items: [{
      lineId: "JSON-LINE-PAID-AMOUNT-ONLY",
      goodsId: 101,
      itemName: "导入分类-导入商品",
      size: "12",
      color: "棕色",
      unitPrice: 100000,
      quantity: 1,
      amount: 100000,
      customerCommissionRate: 0.05
    }]
  }];
  state.returns = [];
  state.sampleRecords = [];
  state.inventoryMoves = [];
  state.goodsPriceHistory = [];
  state.stockHistory = [];
  state.auditLog = [];
  state.financialAdjustments = [];
  return state;
}

async function runRestartCheck() {
  const SQL = await initSqlJs({ locateFile: (file) => require.resolve(`../vendor/sqljs/node_modules/sql.js/dist/${file}`) });
  const store = require("../src/store");
  await store.loadState();
  const inspection = await inspectDatabase(SQL, store.getSqliteStorePath());
  process.stdout.write(`RESTART_INSPECTION=${JSON.stringify(inspection)}\n`);
}

async function runAmbiguousCheck() {
  removeDir(testUserData);
  fs.mkdirSync(testUserData, { recursive: true });
  const SQL = await initSqlJs({ locateFile: (file) => require.resolve(`../vendor/sqljs/node_modules/sql.js/dist/${file}`) });
  const sqlitePath = path.join(testUserData, "business-manager.sqlite");
  await createV13Fixture(SQL, sqlitePath);

  // Reproduce the real upgrade failure: the legacy display name is shared by
  // several customers and the order, payment and return have no stable ID.
  const db = new SQL.Database(fs.readFileSync(sqlitePath));
  for (let id = 3; id <= 7; id += 1) {
    db.run(`INSERT INTO customer
      (id, name, name_key, phone, address, sales_rep, sales_rep_key,
       return_balance, commission_balance, mobile_enabled, payload_json)
      VALUES ($id, '历史客户', '历史客户', $phone, 'Lagos', '迁移销售', '迁移销售', 0, 0, 1, '{}')`, {
      $id: id, $phone: `080000000${id}`
    });
  }
  for (let id = 1; id <= 7; id += 1) {
    db.run("UPDATE customer SET payload_json = $payload WHERE id = $id", {
      $id: id,
      $payload: JSON.stringify({ id, name: "历史客户", salesRep: "迁移销售", phone: `080000000${id}` })
    });
  }
  db.run("UPDATE sales_order SET customer_id = NULL WHERE id = 1");
  db.run("UPDATE sales_order_item SET customer_id = NULL WHERE order_id = 1");
  db.run("UPDATE order_payment SET customer_id = NULL WHERE order_id = 1");
  db.run("UPDATE return_order SET customer_id = NULL, source_order_no = '' WHERE id = 1");
  db.run("UPDATE customer_commission_settlement SET customer_id = NULL WHERE id = 1");
  db.run("DELETE FROM customer_commission_settlement WHERE id = 2");
  fs.writeFileSync(sqlitePath, Buffer.from(db.export()));
  db.close();

  const store = require("../src/store");
  await store.loadState();
  const first = await inspectDatabase(SQL, sqlitePath);
  assert.equal(first.ruleMigration, "pending", "同名客户歧义只能进入待确认状态，不能阻断启动");
  assert.equal(first.accountMigration, "", "身份未确认前不得生成佣金账户迁移");
  assert.equal(first.v14AccountReconciliationCount, 0, "身份未确认前不得生成 v14 账户对账流水");
  assert.equal(first.legacyPayment, null, "歧义付款不得随机归属客户");
  assert.equal(first.legacyReturn, null, "歧义退货不得随机归属客户");
  assert.equal(first.pendingReturnCount, 1, "歧义退货必须进入历史身份确认工作台");
  assert.equal(first.pendingCustomerIdInPayload, 0, "待确认 payload 不得继续携带旧的客户 ID");
  const pendingRows = await store.queryDatabaseList({ module: "returnAssociations", page: 1, pageSize: 20, filters: {} });
  assert.deepEqual(new Set(pendingRows.rows.map((row) => row.commissionMigrationIssueType || "return")),
    new Set(["return", "payment", "settlement"]), "付款、退货和结算歧义必须进入同一个身份确认工作台");

  const paymentConfirmed = await store.mutateActionInDatabase("desktop-commission-migration-identity-confirm", {
    issueType: "payment",
    issueId: 1,
    customerId: 1,
    actor: "migration-test"
  });
  assert.equal(paymentConfirmed.migrationIdentityResolved, true);
  const partiallyResolved = await inspectDatabase(SQL, sqlitePath);
  assert.equal(partiallyResolved.ruleMigration, "pending", "仍有退货待确认时不得提前完成迁移");
  assert.equal(partiallyResolved.accountMigration, "", "仍有身份问题时不得提前生成佣金账户");
  assert.equal(partiallyResolved.legacyPayment?.customerId, 1);
  assert.equal(partiallyResolved.legacyReturn, null);
  assert.equal(partiallyResolved.pendingReturnCount, 1);

  const settlementConfirmed = await store.mutateActionInDatabase("desktop-commission-migration-identity-confirm", {
    issueType: "settlement",
    issueId: 1,
    customerId: 1,
    actor: "migration-test"
  });
  assert.equal(settlementConfirmed.migrationIdentityResolved, true);
  const settlementResolved = await inspectDatabase(SQL, sqlitePath);
  assert.equal(settlementResolved.ruleMigration, "pending", "仍有退货待确认时结算身份确认不能提前完成迁移");
  assert.equal(settlementResolved.accountMigration, "");
  assert.equal(settlementResolved.legacySettlementCount, 1);
  assert.equal(settlementResolved.legacySettlementPayableCount, 1);
  assert.equal(settlementResolved.pendingReturnCount, 1);

  const confirmed = await store.mutateActionInDatabase("desktop-return-association-confirm", {
    confirmations: [{ returnId: 1, returnNo: "LEGACY-RETURN-001", customerId: 1 }],
    actor: "migration-test"
  });
  assert.equal(confirmed.legacyCustomerIdentityResolved, true);
  const resolved = await inspectDatabase(SQL, sqlitePath);
  assert.equal(resolved.ruleMigration, "1", "确认客户后应完成佣金迁移");
  assert.equal(resolved.accountMigration, "1", "确认客户后才生成佣金账户迁移");
  assert.equal(resolved.legacyPayment?.customerId, 1);
  assert.equal(resolved.legacyReturn?.customerId, 1);
  assert.equal(resolved.pendingReturnCount, 0);
  assert.equal(resolved.accounts.length > 0, true, "确认客户后应创建按币种佣金账户");
  assert.equal(resolved.v14AccountReconciliationCount, 0,
    "旧余额已由 legacy-opening 对齐时不得重复生成 v14 对账流水");
  assert.equal(resolved.accountLedgerMismatchCount, 0, "佣金账户余额必须与完整账本一致");

  const restart = spawnSync(process.execPath, [__filename, "--restart-check", testUserData], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, BUSINESS_MANAGER_USER_DATA: testUserData, BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: "1" },
    encoding: "utf8",
    timeout: 120000
  });
  assert.equal(restart.status, 0, restart.stderr || restart.stdout);
  const restartLine = restart.stdout.split(/\r?\n/).find((line) => line.startsWith("RESTART_INSPECTION="));
  const repeated = JSON.parse(restartLine.slice("RESTART_INSPECTION=".length));
  assert.equal(repeated.ledgerCount, resolved.ledgerCount, "确认后的重启不得重复生成佣金事件");
  assert.equal(repeated.v14AccountReconciliationCount, resolved.v14AccountReconciliationCount);
  assert.equal(repeated.accountLedgerMismatchCount, 0);
  console.log("CUSTOMER_COMMISSION_AMBIGUOUS_MIGRATION_TEST_PASS");
}

async function run() {
  removeDir(testUserData);
  fs.mkdirSync(testUserData, { recursive: true });
  const SQL = await initSqlJs({ locateFile: (file) => require.resolve(`../vendor/sqljs/node_modules/sql.js/dist/${file}`) });
  let sqlitePath = path.join(testUserData, "business-manager.sqlite");
  await createV13Fixture(SQL, sqlitePath);

  const store = require("../src/store");
  const migratedState = await store.loadState();
  const first = await inspectDatabase(SQL, sqlitePath);
  assert.equal(first.schemaVersion, 17);
  if (missingReturnEvidence) {
    assert.equal(first.ruleMigration, 'pending');
    assert.equal(first.legacyReturn, null);
    assert.equal(first.legacyPayment.earnedAmount, 5000);
    const database = new SQL.Database(fs.readFileSync(sqlitePath));
    try {
      const saved = JSON.parse(scalar(database, 'SELECT payload_json FROM return_order WHERE id=1'));
      assert.equal(saved.commissionMigrationReviewRequired, true);
      assert.equal(saved.items[0].originalCommissionEarned, undefined);
      assert.equal(scalar(database, 'SELECT commission_reversal FROM return_order WHERE id=1'), 0);
    } finally { database.close(); }
    await store.loadState();
    assert.deepEqual(await inspectDatabase(SQL, sqlitePath), first);
    console.log('CUSTOMER_COMMISSION_MISSING_RETURN_EVIDENCE_PASS');
    return;
  }
  assert.ok(first.payableIndexes.includes("period_id|customer_id|currency_code"),
    "v13 应付单唯一键必须升级为周期、客户和币种");
  assert.equal(first.ruleMigration, "1");
  assert.equal(first.accountMigration, "1");
  assert.equal(first.legacyRuleCount, 1);
  assert.deepEqual(first.legacyPayment, {
    customerId: 1,
    baseAmount: 100000,
    earnedAmount: 5000,
    deductionAmount: 1000,
    deferredAmount: 5000
  });
  assert.equal(first.legacySettlementCount, 2, "同一客户同月的多次历史结算必须逐笔保留");
  assert.equal(first.legacySettlementPayableCount, 1, "同一客户同月的多次历史结算应汇总为一张历史应付单");
  assert.equal(first.legacySettlementPayableItemCount, 2, "历史应付组成必须逐笔保留每次结算事件");
  assert.deepEqual(first.legacyReturn, {
    customerId: 1,
    period: "2026-06",
    baseAmount: -20000,
    earnedAmount: -1000,
    deferredAmount: -1000
  });
  assert.equal(first.existingLedgerCount, 1, "v13 已有账本事件不得在迁移中丢失");
  assert.equal(first.existingPayableCount, 1, "v13 已有应付单主键和业务编号必须保留");
  assert.equal(first.existingPayableItemCount, 1, "v13 已有应付组成必须保留");
  assert.equal(first.duplicateEventKeys, 0);
  assert.ok(Number(first.orderSnapshot.versionId) > 0);
  assert.equal(first.orderSnapshot.currencyCode, "NGN");
  assert.equal(first.orderSnapshot.basisType, "actual_payment");
  assert.equal(first.orderSnapshot.ruleType, "product_rate");
  assert.equal(first.paymentSnapshot.eventKey, "legacy-payment:1");
  assert.equal(Number(first.paymentSnapshot.earnedAmount), 5000);
  assert.deepEqual(first.accounts, [
    { customerId: 1, currencyCode: "NGN", availableBalance: 12000, recoveryBalance: 3000 },
    { customerId: 2, currencyCode: "NGN", availableBalance: 7000, recoveryBalance: 0 }
  ]);
  const migrationBackups = fs.readdirSync(path.join(testUserData, "backups", "pre-migration"));
  assert.equal(migrationBackups.length, 1, "真实 v13 文件升级前必须自动生成可恢复备份");

  const restart = spawnSync(process.execPath, [__filename, "--restart-check", testUserData], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, BUSINESS_MANAGER_USER_DATA: testUserData, BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: "1" },
    encoding: "utf8",
    timeout: 120000
  });
  assert.equal(restart.status, 0, restart.stderr || restart.stdout);
  const restartLine = restart.stdout.split(/\r?\n/).find((line) => line.startsWith("RESTART_INSPECTION="));
  const repeated = JSON.parse(restartLine.slice("RESTART_INSPECTION=".length));
  assert.equal(repeated.ledgerCount, first.ledgerCount, "重复启动不得重复生成迁移账本事件");
  assert.equal(repeated.payableCount, first.payableCount, "重复启动不得重复生成历史应付单");
  assert.equal(repeated.duplicateEventKeys, 0);

  const imported = importedLegacyState(migratedState);
  await assert.rejects(()=>store.importStateAndAiSnapshot(imported),error=>error.code==="LEGACY_BACKUP_REQUIRES_ISOLATION");
  assert.equal((await inspectDatabase(SQL,sqlitePath)).ledgerCount,first.ledgerCount,"拒绝不完整旧备份时正式佣金账本保持原样。");
  const isolated=await store.createIsolatedLegacyRestore(imported);
  sqlitePath=isolated.databasePath;
  const importedFirst = await inspectDatabase(SQL, sqlitePath);
  assert.deepEqual(importedFirst.ledgerCustomers, [101],
    "导入旧 JSON 备份必须先清除当前佣金派生数据，不能与旧账本串账");
  assert.deepEqual(importedFirst.legacyPayment, null,
    "导入后不得残留被替换数据库的历史付款事件");
  const importedLedger = new SQL.Database(fs.readFileSync(sqlitePath));
  const importedPayment = rows(importedLedger, `SELECT base_amount AS baseAmount,
      earned_amount AS earnedAmount, deduction_amount AS deductionAmount,
      deferred_amount AS deferredAmount FROM customer_commission_ledger
    WHERE customer_id = 101 AND event_type = 'legacy_payment_earned'
    ORDER BY id LIMIT 1`)[0];
  const importedPaidAmountOnly = rows(importedLedger, `SELECT
      l.base_amount AS baseAmount, l.earned_amount AS earnedAmount,
      l.deferred_amount AS deferredAmount,
      COALESCE(SUM(a.commission_base), 0) AS allocationBase,
      COALESCE(SUM(a.commission_amount), 0) AS allocationCommission
    FROM customer_commission_ledger l
    JOIN order_payment p ON p.id = l.payment_id
    LEFT JOIN order_payment_item_allocation a ON a.payment_id = p.id
    WHERE p.order_no = 'JSON-LEGACY-PAID-AMOUNT-ONLY'
      AND l.event_type = 'legacy_payment_earned'
    GROUP BY l.id`)[0];
  const importedAccount = rows(importedLedger, `SELECT available_balance AS availableBalance,
      recovery_balance AS recoveryBalance FROM customer_commission_account
    WHERE customer_id = 101 AND currency_code = 'NGN'`)[0];
  const importedRuleCount = Number(scalar(importedLedger,
    "SELECT COUNT(*) FROM commission_rule WHERE code = 'legacy-product-rate-monthly'") || 0);
  const importedCustomerCount = Number(scalar(importedLedger,
    "SELECT COUNT(*) FROM customer WHERE id = 101") || 0);
  const oldCustomerCount = Number(scalar(importedLedger,
    "SELECT COUNT(*) FROM customer WHERE id IN (1, 2)") || 0);
  const importedCounts = {
    ledger: Number(scalar(importedLedger, "SELECT COUNT(*) FROM customer_commission_ledger") || 0),
    payables: Number(scalar(importedLedger, "SELECT COUNT(*) FROM customer_commission_payable") || 0),
    payableItems: Number(scalar(importedLedger, "SELECT COUNT(*) FROM customer_commission_payable_item") || 0)
  };
  importedLedger.close();
  assert.deepEqual(importedPayment, {
    baseAmount: 100000,
    earnedAmount: 3000,
    deductionAmount: 3000,
    deferredAmount: 3000
  });
  assert.deepEqual(importedPaidAmountOnly, {
    baseAmount: 80000,
    earnedAmount: 4000,
    deferredAmount: 4000,
    allocationBase: 80000,
    allocationCommission: 4000
  }, "只有累计已付金额的旧订单必须按订单行历史比例补齐付款分摊和佣金");
  assert.deepEqual(importedAccount, { availableBalance: 9000, recoveryBalance: 2000 });
  assert.equal(importedRuleCount, 1);
  assert.equal(importedCustomerCount, 1);
  assert.equal(oldCustomerCount, 0);

  sqlitePath=(await store.createIsolatedLegacyRestore(imported)).databasePath;
  const importedRepeatedDb = new SQL.Database(fs.readFileSync(sqlitePath));
  const repeatedCounts = {
    ledger: Number(scalar(importedRepeatedDb, "SELECT COUNT(*) FROM customer_commission_ledger") || 0),
    payables: Number(scalar(importedRepeatedDb, "SELECT COUNT(*) FROM customer_commission_payable") || 0),
    payableItems: Number(scalar(importedRepeatedDb, "SELECT COUNT(*) FROM customer_commission_payable_item") || 0)
  };
  const repeatedDuplicates = Number(scalar(importedRepeatedDb, `SELECT COUNT(*) FROM (
    SELECT event_key FROM customer_commission_ledger GROUP BY event_key HAVING COUNT(*) > 1
  )`) || 0);
  const repeatedPaidAmountOnly = rows(importedRepeatedDb, `SELECT
      l.base_amount AS baseAmount, l.earned_amount AS earnedAmount,
      l.deferred_amount AS deferredAmount,
      COALESCE(SUM(a.commission_base), 0) AS allocationBase,
      COALESCE(SUM(a.commission_amount), 0) AS allocationCommission
    FROM customer_commission_ledger l
    JOIN order_payment p ON p.id = l.payment_id
    LEFT JOIN order_payment_item_allocation a ON a.payment_id = p.id
    WHERE p.order_no = 'JSON-LEGACY-PAID-AMOUNT-ONLY'
      AND l.event_type = 'legacy_payment_earned'
    GROUP BY l.id`)[0];
  importedRepeatedDb.close();
  assert.deepEqual(repeatedCounts, importedCounts, "同一旧 JSON 备份重复导入必须得到完全一致的佣金数据");
  assert.deepEqual(repeatedPaidAmountOnly, importedPaidAmountOnly,
    "只有累计已付金额的旧订单重复导入后，佣金分摊必须保持幂等");
  assert.equal(repeatedDuplicates, 0);
  console.log("CUSTOMER_COMMISSION_MIGRATION_TEST_PASS");
}

if (restartMode) {
  runRestartCheck().catch((error) => {
    console.error(error.stack || error);
    if (error.detail) console.error(JSON.stringify(error.detail, null, 2));
    process.exitCode = 1;
  });
} else if (ambiguousMode) {
  runAmbiguousCheck().then(() => { if (process.env.KEEP_TEST_DATA !== "1") removeDir(testUserData); }).catch((error) => {
    console.error(error.stack || error);
    if (error.detail) console.error(JSON.stringify(error.detail, null, 2));
    process.exitCode = 1;
  });
} else {
  run().then(() => { if (process.env.KEEP_TEST_DATA !== "1") removeDir(testUserData); }).catch((error) => {
    console.error(error.stack || error);
    if (error.detail) console.error(JSON.stringify(error.detail, null, 2));
    process.exitCode = 1;
  });
}
