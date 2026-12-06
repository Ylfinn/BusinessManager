const resourceDiagnostics = {};
const fs = require("fs");
const path = require("path");
const { uniqueTestDir, removeDir, withTimeout, finalizeTestResources } = require("./test-paths");

function requireFromVendor(name) {
  try { return require(name); } catch (_error) { return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name)); }
}

function assert(condition, message, detail = null) {
  if (!condition) throw new Error(`${message}${detail ? `\n${JSON.stringify(detail, null, 2)}` : ""}`);
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const XLSX = require(path.join(process.cwd(), "vendor", "ai-runtime", "node_modules", "@e965", "xlsx"));
const cwd = process.cwd();
const userData = uniqueTestDir("test-user-data-finance-ledger");
const chromeData = uniqueTestDir("test-user-data-finance-ledger-chrome");
const outputDirectory = uniqueTestDir("test-output-finance-ledger");
const outputPath = path.join(outputDirectory, "finance-ledger.xlsx");
const limitOutputPath = path.join(outputDirectory, "finance-ledger-over-limit.xlsx");
const qaScreenshotArgument = process.argv.find((value) => value.startsWith("--qa-screenshot-dir="));
const qaScreenshotDirectoryValue = qaScreenshotArgument
  ? qaScreenshotArgument.slice("--qa-screenshot-dir=".length)
  : process.env.BUSINESS_MANAGER_QA_SCREENSHOT_DIR;
const qaScreenshotDirectory = qaScreenshotDirectoryValue ? path.resolve(qaScreenshotDirectoryValue) : "";
const sqlitePath = path.join(userData, "business-manager.sqlite");
const nativeSqliteModule = path.join(cwd, "vendor", "native-sqlite", "node_modules", "better-sqlite3");
removeDir(userData); removeDir(chromeData); removeDir(outputDirectory);
fs.mkdirSync(outputDirectory, { recursive: true });
if (qaScreenshotDirectory) fs.mkdirSync(qaScreenshotDirectory, { recursive: true });

async function login(page, username = "admin", password = "admin123") {
  await page.locator("#loginUsername").fill(username);
  await page.locator("#loginPassword").fill(password);
  await page.locator("#loginForm button[type='submit']").click();
  await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 10000 });
}

async function logout(page) {
  await page.evaluate(() => window.desktopAPI.logout());
  await page.reload();
  await page.locator("#loginOverlay").waitFor({ state: "visible", timeout: 10000 });
}

async function mutate(page, action, payload) {
  return page.evaluate(async ({ action, payload }) => {
    const state = await window.desktopAPI.getAppState();
    return window.desktopAPI.mutateDatabase({
      action,
      payload,
      meta: { baseRevision: Number(state.__revision || 0) }
    });
  }, { action, payload });
}

async function query(page, module, options = {}) {
  return page.evaluate(({ module, options }) => window.desktopAPI.queryDatabaseList({
    module,
    page: 1,
    pageSize: 500,
    ...options
  }), { module, options });
}

async function openModule(page, moduleId) {
  await page.evaluate(async (id) => { await setActive(id); }, moduleId);
  await page.locator("#tableBody").waitFor({ state: "visible" });
}

async function financeAccountRowCells(page, accountId) {
  const headers = await page.locator('#tableHead th').allTextContents();
  const cells = await page.locator(`#tableBody tr[data-record-id="${Number(accountId)}"] td`).allTextContents();
  return Object.fromEntries(headers.map((header, index) => [header.trim(), cells[index]?.trim()]));
}

async function setFinanceAccountFilter(page, index, value) {
  await page.evaluate(({ index, value }) => {
    const wrappers = [...document.querySelectorAll("#filters .filter-control")];
    const control = wrappers[index]?.querySelector(".smart-select");
    if (!control) throw new Error(`Finance account filter ${index} is missing.`);
    control.value = value;
    control.dispatchEvent(new Event("change", { bubbles: true }));
    const queryButton = document.querySelector("#filters button.primary");
    if (!queryButton) throw new Error("Finance account query button is missing.");
    queryButton.click();
  }, { index, value });
}

async function waitForResponsiveLayout(page) {
  await page.evaluate(async () => {
    document.body.classList.remove("responsive-sidebar-open");
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const animations = document.body.getAnimations?.({ subtree: true }) || [];
    await Promise.all(animations.filter((animation) => {
      const timing = animation.effect?.getComputedTiming?.() || {};
      return animation.playState === "running" && Number.isFinite(timing.endTime) && timing.endTime <= 10_000;
    }).map((animation) => animation.finished.catch(() => {})));
  });
}

async function rejected(page, action, payload) {
  try {
    await mutate(page, action, payload);
    return "";
  } catch (error) {
    return `${error?.code || ""} ${error?.message || error}`.trim();
  }
}

function accountEntry(row, actualBalance = row.systemBalance, reason = "") {
  return { accountId: Number(row.accountId), actualBalance: Number(actualBalance), reason };
}

async function seedPeriodExportHistory(app, accountId, count = 501) {
  return app.evaluate(async (_electron, options) => {
    const createRequire = process.getBuiltinModule("module").createRequire;
    const localRequire = createRequire(`${process.cwd()}/package.json`);
    const Database = localRequire(options.nativeSqliteModule);
    const { finalizeTestResources } = localRequire("./scripts/test-paths");
    const db = new Database(options.sqlitePath);
    let queryError, queryFailed = false;
    try {
      db.pragma("foreign_keys = ON");
      const account = db.prepare("SELECT * FROM finance_account WHERE id = ?").get(options.accountId);
      if (!account) throw new Error("Finance period stress account is missing.");
      const nextId = Number(db.prepare("SELECT COALESCE(MAX(id), 0) + 1 AS id FROM finance_period_close").get().id);
      const insertClose = db.prepare(`INSERT INTO finance_period_close (
        id, period_type, period_key, start_date, end_date, version, status,
        closed_at, closed_by_id, closed_by, reopened_at, reopened_by_id,
        reopened_by, reopen_reason, payload_json
      ) VALUES (?, 'month', '2023-01', '2023-01-01', '2023-01-31', ?, 'reopened',
        '2023-02-01T00:00:00.000Z', 1, 'stress', '2023-02-02T00:00:00.000Z', 1,
        'stress', 'export pagination test', '{}')`);
      const insertSnapshot = db.prepare(`INSERT INTO finance_period_account_snapshot (
        period_close_id, account_id, currency, account_name_snapshot, account_type_snapshot,
        bank_name_snapshot, account_last4_snapshot, opening_date_snapshot,
        carried_opening_balance, opening_adjustment, adjusted_opening_balance,
        income_amount, expense_amount, transfer_in_amount, transfer_out_amount,
        reconciliation_adjustment, reversal_adjustment, closing_balance, actual_balance,
        reconciliation_id, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1000, 0, 1000, ?, 0, 0, 0, 0, 0, ?, ?, NULL, '{}')`);
      const transaction = db.transaction(() => {
        for (let version = 1; version <= options.count; version += 1) {
          const periodId = nextId + version - 1;
          insertClose.run(periodId, version);
          insertSnapshot.run(periodId, account.id, account.currency, account.name, account.account_type,
            account.bank_name || "", account.account_last4 || "", account.opening_date,
            version * 100, 1000 + (version * 100), 1000 + (version * 100));
        }
      });
      transaction();
      return options.count;
    } catch (error) {
      queryError = error; queryFailed = true; throw error;
    } finally {
      await finalizeTestResources({ error: queryError, failed: queryFailed, transportErrorDetails: queryFailed, close: [() => db.close()] });
    }
  }, { sqlitePath, nativeSqliteModule, accountId, count });
}

async function seedFinanceExportLimit(app, accountId, count = 100001) {
  return app.evaluate(async (_electron, options) => {
    const createRequire = process.getBuiltinModule("module").createRequire;
    const localRequire = createRequire(`${process.cwd()}/package.json`);
    const Database = localRequire(options.nativeSqliteModule);
    const { finalizeTestResources } = localRequire("./scripts/test-paths");
    const db = new Database(options.sqlitePath);
    let queryError, queryFailed = false;
    try {
      let account = db.prepare("SELECT * FROM finance_account WHERE id = ?").get(options.accountId);
      if (!account) {
        db.prepare(`INSERT INTO finance_account (
          id, name, account_type, bank_name, account_number, account_last4,
          currency, opening_date, opening_balance, status, created_at,
          updated_at, archived_at, payload_json
        ) VALUES (?, 'Export limit cash', 'cash', '', '', '', 'NGN', '2025-01-01',
          0, 'active', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z', NULL, '{}')`).run(options.accountId);
        account = db.prepare("SELECT * FROM finance_account WHERE id = ?").get(options.accountId);
      }
      const nextId = Number(db.prepare("SELECT COALESCE(MAX(id), 0) + 1 AS id FROM finance_transaction").get().id);
      db.prepare(`WITH RECURSIVE sequence(value) AS (
        SELECT 1 UNION ALL SELECT value + 1 FROM sequence WHERE value < @count
      ) INSERT INTO finance_transaction (
        id, transaction_no, transaction_type, account_id, currency, amount,
        occurred_at, occurred_date, occurred_at_original, date_source, entered_at,
        actor_id, actor, category_id, counterparty, purpose, note, source_type,
        source_id, reversal_of_id, transfer_group, exchange_rate,
        account_name_snapshot, account_type_snapshot, bank_name_snapshot,
        account_last4_snapshot, category_name_snapshot, category_direction_snapshot,
        status, payload_json
      ) SELECT @nextId + value - 1, 'STRESS-' || (@nextId + value - 1), 'income', @accountId,
        @currency, 1, '2025-01-01 00:00:00', '2025-01-01', '2025-01-01', 'validated',
        '2025-01-01T00:00:00.000Z', 1, 'stress', NULL, '', '', 'export limit test',
        'manual', NULL, NULL, NULL, NULL, @accountName, @accountType, @bankName,
        @accountLast4, '', 'income', 'posted', '{}'
      FROM sequence`).run({
        count: options.count,
        nextId,
        accountId: account.id,
        currency: account.currency,
        accountName: account.name,
        accountType: account.account_type,
        bankName: account.bank_name || "",
        accountLast4: account.account_last4 || ""
      });
      return Number(db.prepare("SELECT COUNT(*) AS count FROM finance_transaction").get().count);
    } catch (error) {
      queryError = error; queryFailed = true; throw error;
    } finally {
      await finalizeTestResources({ error: queryError, failed: queryFailed, transportErrorDetails: queryFailed, close: [() => db.close()] });
    }
  }, { sqlitePath, nativeSqliteModule, accountId, count });
}

async function seedExistingNegativeFinanceAccount(app) {
  return app.evaluate(async (_electron, options) => {
    const createRequire = process.getBuiltinModule("module").createRequire;
    const localRequire = createRequire(`${process.cwd()}/package.json`);
    const Database = localRequire(options.nativeSqliteModule);
    const { finalizeTestResources } = localRequire("./scripts/test-paths");
    const db = new Database(options.sqlitePath);
    let queryError, queryFailed = false;
    try {
      db.pragma("foreign_keys = ON");
      const accountId = Number(db.prepare("SELECT COALESCE(MAX(id), 0) + 1 AS id FROM finance_account").get().id);
      const transactionId = Number(db.prepare("SELECT COALESCE(MAX(id), 0) + 1 AS id FROM finance_transaction").get().id);
      db.prepare(`INSERT INTO finance_account (
        id, name, account_type, bank_name, account_number, account_last4, currency,
        opening_date, opening_balance, status, created_at, updated_at, archived_at, payload_json
      ) VALUES (?, '历史负余额账户', 'bank', 'Legacy Bank', 'LEGACY-0001', '0001', 'NGN',
        '2024-11-01', 0, 'active', '2024-11-01T00:00:00.000Z', '2024-11-01T00:00:00.000Z', NULL, '{}')`).run(accountId);
      db.prepare(`INSERT INTO finance_transaction (
        id, transaction_no, transaction_type, account_id, currency, amount,
        occurred_at, occurred_date, occurred_at_original, date_source, entered_at,
        actor_id, actor, category_id, counterparty, purpose, note, source_type,
        source_id, reversal_of_id, transfer_group, exchange_rate,
        account_name_snapshot, account_type_snapshot, bank_name_snapshot,
        account_last4_snapshot, category_name_snapshot, category_direction_snapshot,
        status, payload_json
      ) VALUES (?, ?, 'expense', ?, 'NGN', 100,
        '2024-11-09T12:00:00.000Z', '2024-11-09', '2024-11-09', 'validated', '2024-11-09T12:00:00.000Z',
        1, 'legacy', 10010, '', '', '历史错误支出', 'manual',
        '', NULL, '', NULL, '历史负余额账户', 'bank', 'Legacy Bank', '0001',
        '办公费', 'expense', 'posted', '{}')`).run(transactionId, `LEGACY-NEG-${Date.now()}`, accountId);
      return { accountId, transactionId };
    } catch (error) {
      queryError = error; queryFailed = true; throw error;
    } finally {
      await finalizeTestResources({ error: queryError, failed: queryFailed, transportErrorDetails: queryFailed, close: [() => db.close()] });
    }
  }, { sqlitePath, nativeSqliteModule });
}

async function removeFinanceTestAccount(app, accountId) {
  return app.evaluate(async (_electron, options) => {
    const createRequire = process.getBuiltinModule("module").createRequire;
    const localRequire = createRequire(`${process.cwd()}/package.json`);
    const Database = localRequire(options.nativeSqliteModule);
    const { finalizeTestResources } = localRequire("./scripts/test-paths");
    const db = new Database(options.sqlitePath);
    let queryError, queryFailed = false;
    try {
      db.pragma("foreign_keys = ON");
      db.transaction(() => {
        db.prepare("DELETE FROM finance_reconciliation WHERE account_id = ?").run(options.accountId);
        db.prepare("DELETE FROM finance_transaction WHERE account_id = ?").run(options.accountId);
        db.prepare("DELETE FROM finance_account_scope WHERE account_id = ?").run(options.accountId);
        db.prepare("DELETE FROM finance_account WHERE id = ?").run(options.accountId);
      })();
    } catch (error) {
      queryError = error; queryFailed = true; throw error;
    } finally {
      await finalizeTestResources({ error: queryError, failed: queryFailed, transportErrorDetails: queryFailed, close: [() => db.close()] });
    }
  }, { sqlitePath, nativeSqliteModule, accountId });
}

async function inspectOrderPaymentTenders(app, orderNo) {
  return app.evaluate(async (_electron, options) => {
    const createRequire = process.getBuiltinModule("module").createRequire;
    const localRequire = createRequire(`${process.cwd()}/package.json`);
    const Database = localRequire(options.nativeSqliteModule);
    const { finalizeTestResources } = localRequire("./scripts/test-paths");
    const db = new Database(options.sqlitePath);
    let queryError, queryFailed = false;
    try {
      return db.prepare(`
        SELECT p.id AS payment_id, p.amount AS payment_amount, p.cash_amount,
          p.method AS payment_method, t.line_index, t.method, t.amount,
          t.finance_account_id, t.finance_account_type_snapshot,
          t.finance_transaction_id, ft.id AS linked_transaction_id,
          ft.source_type AS linked_transaction_source
        FROM order_payment p
        LEFT JOIN order_payment_tender t ON t.payment_id = p.id
        LEFT JOIN finance_transaction ft ON ft.id = t.finance_transaction_id
        WHERE p.order_no = ?
        ORDER BY t.line_index ASC
      `).all(options.orderNo);
    } catch (error) {
      queryError = error; queryFailed = true; throw error;
    } finally {
      await finalizeTestResources({ error: queryError, failed: queryFailed, transportErrorDetails: queryFailed, close: [() => db.close()] });
    }
  }, { sqlitePath, nativeSqliteModule, orderNo });
}

(async () => {
  let app;
  let mainProcess;
  let primaryError, primaryFailed = false;
  try {
    app = await electron.launch({
      executablePath: electronPath,
      args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${chromeData}`, cwd],
      cwd,
      env: { ...process.env, BUSINESS_MANAGER_USER_DATA: userData, BUSINESS_MANAGER_DISABLE_GPU: "1", BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1", BUSINESS_MANAGER_EXPORT_DIR: outputDirectory }
    });
  
    mainProcess = app.process();
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    await login(page);
    await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }); }, outputPath);

    const categories = (await query(page, "financeCategories")).rows || [];
    const systemCategories = categories.filter((row) => row.isSystem);
    const incomeCategory = categories.find((row) => row.name === "其他营业收入");
    const expenseCategory = categories.find((row) => row.name === "办公费");
    const expectedAddedExpenseCategories = ["低值易耗品", "通讯费", "餐费", "招待费", "公共关系费", "清关费", "生活购物费", "差旅费", "医药费", "交通费", "水电汽油费", "房租费"];
    assert(systemCategories.length === 31
      && systemCategories.some((row) => Number(row.id) === 10018 && row.name === "客户佣金")
      && expectedAddedExpenseCategories.every((name) => systemCategories.some((row) => row.name === name && row.direction === "expense")),
    "Finance ledger must expose all 31 fixed system categories, including the detailed expense set.", systemCategories);
    assert(systemCategories.some((row) => Number(row.id) === 10005 && row.name === "装卸运杂费")
      && systemCategories.some((row) => Number(row.id) === 10006 && row.name === "物业费")
      && systemCategories.some((row) => Number(row.id) === 10010 && row.name === "办公费")
      && systemCategories.some((row) => Number(row.id) === 10011 && row.name === "安装维修费"),
    "Broad system categories must retain their stable IDs while using the clarified names.", systemCategories);
    assert(incomeCategory && expenseCategory, "Required system finance categories are missing.", categories);

    await mutate(page, "desktop-finance-category-save", { id: incomeCategory.id, name: "其他营业收入（显示测试）", direction: "income" });
    let renamedSystemCategory = (await query(page, "financeCategories", { filters: { keyword: "显示测试" } })).rows[0];
    assert(renamedSystemCategory?.isSystem && renamedSystemCategory.defaultName === "其他营业收入",
      "System category display names must be editable without changing the stable category identity.", renamedSystemCategory);
    const systemDirectionError = await rejected(page, "desktop-finance-category-save", { id: incomeCategory.id, name: "其他营业收入（显示测试）", direction: "expense" });
    assert(/方向不能修改/.test(systemDirectionError), "System category directions must remain immutable.", systemDirectionError);
    await mutate(page, "desktop-finance-category-set-status", { categoryId: incomeCategory.id, enabled: false });
    renamedSystemCategory = (await query(page, "financeCategories", { filters: { keyword: "显示测试" } })).rows[0];
    const manualSystemCategories = await query(page, "financeCategories", { filters: { status: "active", manualOnly: true } });
    assert(renamedSystemCategory?.status === "disabled" && !manualSystemCategories.rows.some((row) => Number(row.id) === Number(incomeCategory.id)),
      "Disabling a system category must hide only its manual-entry availability.", { renamedSystemCategory, manualSystemCategories });
    const disabledManualUse = await rejected(page, "desktop-finance-transaction-post", {
      accountId: 0, currency: "NGN", amount: 100, transactionType: "income", categoryId: incomeCategory.id,
      occurredAt: "2024-11-01 09:00:00", note: "停用系统分类测试"
    });
    assert(/资金账户不存在|资金账户无效|无权访问/.test(disabledManualUse), "Account validation must still precede category use for invalid account payloads.", disabledManualUse);
    await mutate(page, "desktop-finance-category-set-status", { categoryId: incomeCategory.id, enabled: true });
    await mutate(page, "desktop-finance-category-save", { id: incomeCategory.id, name: "其他营业收入", direction: "income", restoreDefault: true });
    const restoredSystemCategory = (await query(page, "financeCategories", { filters: { keyword: "其他营业收入" } })).rows[0];
    const systemDeleteError = await rejected(page, "desktop-finance-category-remove", { categoryId: incomeCategory.id });
    assert(restoredSystemCategory?.name === "其他营业收入" && /系统资金分类不能删除/.test(systemDeleteError),
      "System categories must restore their default name and remain physically undeletable.", { restoredSystemCategory, systemDeleteError });

    const customCategoryResult = await mutate(page, "desktop-finance-category-save", { name: "测试收入类型", direction: "income" });
    const customCategoryId = customCategoryResult.result.category.id;
    const unusedCategoryResult = await mutate(page, "desktop-finance-category-save", { name: "未使用待删除类型", direction: "expense" });
    await mutate(page, "desktop-finance-category-remove", { categoryId: unusedCategoryResult.result.category.id });
    const removedCustomCategory = await query(page, "financeCategories", { filters: { keyword: "未使用待删除类型" } });
    assert(removedCustomCategory.total === 0, "An unused custom finance category must be physically removable.", removedCustomCategory);
    const cashResult = await mutate(page, "desktop-finance-account-save", {
      name: "月结现金", accountType: "cash", currency: "NGN", openingDate: "2024-11-01", openingBalance: 1000
    });
    const cashId = cashResult.result.account.id;
    await mutate(page, "desktop-finance-category-set-status", { categoryId: incomeCategory.id, enabled: false });
    const disabledSystemManualEntry = await rejected(page, "desktop-finance-transaction-post", {
      accountId: cashId, currency: "NGN", amount: 100, transactionType: "income", categoryId: incomeCategory.id,
      occurredAt: "2024-11-01 09:00:00", note: "停用系统分类测试"
    });
    assert(/已停用手工录入/.test(disabledSystemManualEntry), "A manually disabled system category must reject manual posting.", disabledSystemManualEntry);
    await mutate(page, "desktop-finance-category-set-status", { categoryId: incomeCategory.id, enabled: true });
    const zeroFlowCash = await query(page, "financeAccounts", { filters: { accountId: cashId } });
    assert(zeroFlowCash.rows.length === 1
      && Number(zeroFlowCash.rows[0].openingBalance) === 1000
      && Number(zeroFlowCash.rows[0].balance) === 1000
      && Number(zeroFlowCash.rows[0].transactionCount) === 0,
    "A cash account must be visible with its opening balance before it has any ledger rows.", zeroFlowCash);
    const incomeResult = await mutate(page, "desktop-finance-transaction-post", {
      accountId: cashId, currency: "NGN", amount: 600, transactionType: "income", categoryId: customCategoryId,
      occurredAt: "2024-11-03 09:15:00", note: "测试收入"
    });
    const incomeTransactionId = incomeResult.result.transaction.id;
    await mutate(page, "desktop-finance-transaction-post", {
      accountId: cashId, currency: "NGN", amount: 200, transactionType: "expense", categoryId: expenseCategory.id,
      occurredAt: "2024-11-04 10:30:00", note: "测试支出"
    });
    const timedLedger = await query(page, "financeLedger", { filters: { accountId: cashId } });
    const timedIncome = timedLedger.rows.find((row) => Number(row.id) === Number(incomeTransactionId));
    const timedExpense = timedLedger.rows.find((row) => row.note === "测试支出");
    assert(timedIncome?.occurredAt === "2024-11-03 09:15:00" && Number(timedIncome.balanceAfter) === 1600
      && timedExpense?.occurredAt === "2024-11-04 10:30:00" && Number(timedExpense.balanceAfter) === 1400,
    "Manual finance entries must retain the selected minute and expose the full-history balance after each row.", { timedIncome, timedExpense });
    const filteredExpenseLedger = await query(page, "financeLedger", { filters: { accountId: cashId, dateFrom: "2024-11-04", dateTo: "2024-11-04" } });
    assert(filteredExpenseLedger.rows.length === 1 && Number(filteredExpenseLedger.rows[0].balanceAfter) === 1400,
      "Ledger filters must not remove prior transactions from balance-after calculation.", filteredExpenseLedger);
    const usedCategoryRemoveError = await rejected(page, "desktop-finance-category-remove", { categoryId: customCategoryId });
    assert(/已有 1 条流水使用/.test(usedCategoryRemoveError), "A used custom category must not be physically deleted.", usedCategoryRemoveError);
    await mutate(page, "desktop-finance-category-set-status", { categoryId: customCategoryId, enabled: false });
    await mutate(page, "desktop-finance-category-set-status", { categoryId: customCategoryId, enabled: true });

    const historyAccountResult = await mutate(page, "desktop-finance-account-save", {
      name: "历史余额重算账户", accountType: "cash", currency: "NGN", openingDate: "2024-11-01", openingBalance: 100000
    });
    const historyAccountId = historyAccountResult.result.account.id;
    const historyIncome = await mutate(page, "desktop-finance-transaction-post", {
      accountId: historyAccountId, currency: "NGN", amount: 50000, transactionType: "income", categoryId: incomeCategory.id,
      occurredAt: "2024-11-06 09:15:00", note: "历史余额收入"
    });
    const historyExpense = await mutate(page, "desktop-finance-transaction-post", {
      accountId: historyAccountId, currency: "NGN", amount: 30000, transactionType: "expense", categoryId: expenseCategory.id,
      occurredAt: "2024-11-06 10:30:00", note: "历史余额支出"
    });
    let historyRows = (await query(page, "financeLedger", { filters: { accountId: historyAccountId } })).rows;
    assert(Number(historyRows.find((row) => Number(row.id) === Number(historyIncome.result.transaction.id))?.balanceAfter) === 150000
      && Number(historyRows.find((row) => Number(row.id) === Number(historyExpense.result.transaction.id))?.balanceAfter) === 120000,
    "Running balances must start at the opening balance and follow exact transaction order.", historyRows);
    await mutate(page, "desktop-finance-transaction-post", {
      accountId: historyAccountId, currency: "NGN", amount: 10000, transactionType: "income", categoryId: incomeCategory.id,
      occurredAt: "2024-11-05 08:00:00", note: "回填更早收入"
    });
    historyRows = (await query(page, "financeLedger", { filters: { accountId: historyAccountId } })).rows;
    assert(Number(historyRows.find((row) => Number(row.id) === Number(historyIncome.result.transaction.id))?.balanceAfter) === 160000
      && Number(historyRows.find((row) => Number(row.id) === Number(historyExpense.result.transaction.id))?.balanceAfter) === 130000,
    "Backdated entries must recompute every later balance without rewriting the immutable rows.", historyRows);
    const timedReconciliation = await mutate(page, "desktop-finance-reconcile", {
      accountId: historyAccountId,
      actualBalance: 150000,
      occurredAt: "2024-11-06 10:00:00",
      reason: "按十点整盘点"
    });
    assert(timedReconciliation.result.reconciliation.occurredAt === "2024-11-06 10:00:00"
      && Number(timedReconciliation.result.reconciliation.systemBalance) === 160000
      && Number(timedReconciliation.result.reconciliation.difference) === -10000
      && timedReconciliation.result.adjustment?.occurredAt === "2024-11-06 10:00:00",
    "Reconciliation must calculate and post at the selected minute instead of the end of the day.", timedReconciliation.result);
    await removeFinanceTestAccount(app, historyAccountId);

    await openModule(page, "financeLedger");
    const ledgerHeaders = await page.locator("#tableHead th").allTextContents();
    assert(JSON.stringify(ledgerHeaders) === JSON.stringify(["序号", "发生时间", "流水号", "账户", "类型", "金额", "交易后余额", "分类", "备注", "操作人", "操作"]),
      "The finance ledger UI must expose the approved column order.", ledgerHeaders);
    const visibleLedger = await page.locator('#tableBody tr[data-record-id]').evaluateAll(rows => rows.map(row => ({
      id: Number(row.dataset.recordId), cells: [...row.querySelectorAll('td')].map(cell => cell.textContent.trim())
    })));
    const ledgerRows = (await query(page, 'financeLedger')).rows;
    assert(visibleLedger.length > 0, 'The ledger currency check must inspect rendered transactions.');
    for (const displayed of visibleLedger) {
      const row = ledgerRows.find(item => Number(item.id) === displayed.id);
      assert(row && ['金额', '交易后余额'].every(label => displayed.cells[ledgerHeaders.indexOf(label)].startsWith(row.currency + ' ')),
        'Every ledger amount and running balance must retain its own account currency.', { displayed, row });
    }
    assert(await page.locator("#tableBody td.finance-flow-in").count() > 0 && await page.locator("#tableBody td.finance-flow-out").count() > 0,
      "Rendered incoming and outgoing amounts must use distinct semantic color classes.");
    await page.evaluate(() => openFinanceTransactionEditor("income"));
    await page.locator("#modalBackdrop").waitFor({ state: "visible" });
    const dateTimeControlState = await page.evaluate(() => ({
      controls: document.querySelectorAll("#modalBody .finance-datetime-control").length,
      smartParts: document.querySelectorAll("#modalBody .finance-datetime-control .smart-select").length,
      nativeTime: document.querySelectorAll("#modalBody input[type='time'], #modalBody input[type='datetime-local']").length,
      value: document.querySelector("#modalBody input[data-key='occurredAt']")?.value || ""
    }));
    assert(dateTimeControlState.controls === 1 && dateTimeControlState.smartParts === 2 && dateTimeControlState.nativeTime === 0
      && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:00$/.test(dateTimeControlState.value),
    "Manual finance dialogs must use the system date/hour/minute control without native time inputs.", dateTimeControlState);
    await page.evaluate(() => closeModal());

    const invalidCalendarDate = await rejected(page, "desktop-finance-transaction-post", {
      accountId: cashId, currency: "NGN", amount: 100, transactionType: "income", categoryId: incomeCategory.id,
      occurredAt: "2024-02-30", note: "非法日期"
    });
    const trailingDate = await rejected(page, "desktop-finance-transaction-post", {
      accountId: cashId, currency: "NGN", amount: 100, transactionType: "income", categoryId: incomeCategory.id,
      occurredAt: "2024-11-05 trailing", note: "尾随字符"
    });
    const beforeOpening = await rejected(page, "desktop-finance-transaction-post", {
      accountId: cashId, currency: "NGN", amount: 100, transactionType: "income", categoryId: incomeCategory.id,
      occurredAt: "2024-10-31", note: "早于期初"
    });
    const historicalNegative = await rejected(page, "desktop-finance-transaction-post", {
      accountId: cashId, currency: "NGN", amount: 1200, transactionType: "expense", categoryId: expenseCategory.id,
      occurredAt: "2024-11-02", note: "中途负余额"
    });
    assert(/日期无效|资金发生日期无效/.test(invalidCalendarDate), "Impossible calendar dates must be rejected.", invalidCalendarDate);
    assert(/日期无效|资金发生日期无效/.test(trailingDate), "Dates with trailing characters must be rejected.", trailingDate);
    assert(/不能早于账户期初日期/.test(beforeOpening), "Transactions before account opening must be rejected.", beforeOpening);
    assert(/FINANCE_INSUFFICIENT_BALANCE|可用余额不足|历史时点出现负余额/.test(historicalNegative), "A backdated cash entry must not create an intermediate negative balance.", historicalNegative);

    await mutate(page, "desktop-finance-account-save", {
      id: cashId, name: "月结现金已改名", accountType: "cash", currency: "NGN", openingDate: "2024-11-01", openingBalance: 1000
    });
    await mutate(page, "desktop-finance-category-save", { id: customCategoryId, name: "测试收入类型已改名", direction: "income" });
    const immutableLedgerRow = (await query(page, "financeLedger")).rows.find((row) => Number(row.id) === Number(incomeTransactionId));
    assert(immutableLedgerRow?.accountName === "月结现金" && immutableLedgerRow?.categoryName === "测试收入类型",
      "Historical ledger rows must retain account and category snapshots after master-data renames.", immutableLedgerRow);

    const bankResult = await mutate(page, "desktop-finance-account-save", {
      name: "月结银行", accountType: "bank", bankName: "Test Bank", accountNumber: "1234567890",
      currency: "NGN", openingDate: "2024-11-01", openingBalance: 100000
    });
    const bankId = bankResult.result.account.id;
    const cnyResult = await mutate(page, "desktop-finance-account-save", {
      name: "月结人民币", accountType: "bank", bankName: "CNY Bank", accountNumber: "9876543210",
      currency: "CNY", openingDate: "2024-11-01", openingBalance: 700
    });
    const cnyId = cnyResult.result.account.id;

    for (const viewport of [{ width: 1920, height: 1032 }, { width: 1280, height: 672 }, { width: 960, height: 492 }, { width: 683, height: 336 }]) {
      await page.setViewportSize(viewport);
      await waitForResponsiveLayout(page);
      for (const opener of [
        () => page.evaluate(() => openFinanceTransactionEditor("income")),
        () => page.evaluate(() => openFinanceTransferEditor()),
        () => page.evaluate(() => openFinanceReconcileEditor())
      ]) {
        await opener();
        await page.locator("#modalBackdrop").waitFor({ state: "visible" });
        const modalLayout = await page.evaluate(() => {
          const modal = document.querySelector("#modalBackdrop .modal");
          const footer = modal?.querySelector(".modal-foot");
          const dateTime = modal?.querySelector(".finance-datetime-control");
          const rect = modal?.getBoundingClientRect();
          const footerRect = footer?.getBoundingClientRect();
          return {
            viewport: [window.innerWidth, window.innerHeight],
            modal: rect ? [rect.left, rect.top, rect.right, rect.bottom] : null,
            footer: footerRect ? [footerRect.left, footerRect.top, footerRect.right, footerRect.bottom] : null,
            dateTime: Boolean(dateTime),
            nativeTime: modal?.querySelectorAll("input[type='time'], input[type='datetime-local']").length || 0,
            documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
          };
        });
        assert(modalLayout.modal && modalLayout.modal[0] >= -1 && modalLayout.modal[1] >= -1
          && modalLayout.modal[2] <= modalLayout.viewport[0] + 1 && modalLayout.modal[3] <= modalLayout.viewport[1] + 1
          && modalLayout.footer && modalLayout.footer[3] <= modalLayout.viewport[1] + 1
          && modalLayout.dateTime && modalLayout.nativeTime === 0 && modalLayout.documentOverflow <= 1,
        "Finance date-time dialogs must stay inside every supported viewport with an accessible footer.", { viewport, modalLayout });
        await page.evaluate(() => closeModal());
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await waitForResponsiveLayout(page);

    const accountPage = await query(page, "financeAccounts", { page: 1, pageSize: 1 });
    assert(accountPage.total === 3 && accountPage.rows.length === 1 && accountPage.pageCount === 3,
      "Finance accounts must honor SQLite list pagination.", accountPage);
    const cashAccounts = await query(page, "financeAccounts", { filters: { accountType: "cash" } });
    assert(cashAccounts.total === 1 && cashAccounts.rows.every((row) => row.accountType === "cash"),
      "Finance account type filters must return only cash accounts.", cashAccounts);
    const bankBeforeCollection = await query(page, "financeAccounts", { filters: { accountId: bankId } });
    let bankBefore = bankBeforeCollection.rows[0];
    assert(bankBefore
      && Number(bankBefore.openingBalance) === 100000
      && Number(bankBefore.balance) === 100000
      && Number(bankBefore.transactionCount) === 0,
    "A bank account must be visible before it receives any transactions.", bankBeforeCollection);
    await openModule(page, "financeAccounts");
    const zeroFlowBankCells = await financeAccountRowCells(page, bankId);
    assert(zeroFlowBankCells['账户名称'] === bankBefore.name
      && zeroFlowBankCells['期初余额']?.startsWith('NGN ')
      && zeroFlowBankCells['当前余额']?.startsWith('NGN ')
      && zeroFlowBankCells['期初余额'].replace(/[^\d-]/g, "") === "100000"
      && zeroFlowBankCells['当前余额'].replace(/[^\d-]/g, "") === "100000"
      && zeroFlowBankCells['流水数量'] === "0",
    "The rendered finance account table must show a zero-flow bank account with opening/current balances and transaction count.", zeroFlowBankCells);
    const invalidNgn150 = await rejected(page, "desktop-finance-transaction-post", {
      accountId: bankId, currency: "NGN", amount: 150, transactionType: "income", categoryId: incomeCategory.id,
      occurredAt: "2024-11-05", note: "奈拉步长拒绝测试"
    });
    assert(/100.*整数倍|整数倍.*100/.test(invalidNgn150),
      "NGN finance writes must reject an amount of 150.", invalidNgn150);
    await mutate(page, "desktop-finance-transaction-post", {
      accountId: cnyId, currency: "CNY", amount: 150, transactionType: "income", categoryId: incomeCategory.id,
      occurredAt: "2024-11-05", note: "人民币整数金额测试"
    });
    const cnyAfter150 = await query(page, "financeAccounts", { filters: { accountId: cnyId } });
    assert(Number(cnyAfter150.rows[0]?.balance) === 850 && Number(cnyAfter150.rows[0]?.transactionCount) === 1,
      "CNY finance accounts must preserve an integer transaction amount of 150.", cnyAfter150);

    const overExpense = await rejected(page, "desktop-finance-transaction-post", {
      accountId: bankId, currency: "NGN", amount: 100100, transactionType: "expense", categoryId: expenseCategory.id,
      occurredAt: "2024-11-06", note: "银行账户超额支出"
    });
    const overTransfer = await rejected(page, "desktop-finance-transfer-post", {
      fromAccountId: bankId, toAccountId: cashId, amount: 100100,
      occurredAt: "2024-11-06", note: "银行账户超额转账"
    });
    const transferPlusFee = await rejected(page, "desktop-finance-transfer-post", {
      fromAccountId: bankId, toAccountId: cashId, amount: 100000,
      feeAccountId: bankId, feeAmount: 100, occurredAt: "2024-11-06", note: "转账与手续费合并校验"
    });
    for (const error of [overExpense, overTransfer, transferPlusFee]) {
      assert(/FINANCE_INSUFFICIENT_BALANCE|可用余额不足/.test(error),
        "Bank expenses, transfers and transfer fees must never overdraw the account.", error);
    }
    const afterRejectedBank = (await query(page, "financeAccounts", { filters: { accountId: bankId } })).rows[0];
    const afterRejectedCash = (await query(page, "financeAccounts", { filters: { accountId: cashId } })).rows[0];
    assert(Number(afterRejectedBank.balance) === 100000 && Number(afterRejectedBank.transactionCount) === 0
      && Number(afterRejectedCash.balance) === 1400 && Number(afterRejectedCash.transactionCount) === 2,
    "Rejected overdrafts must not leave partial transfer, fee or ledger rows.", { afterRejectedBank, afterRejectedCash });

    const atomicRevisionBefore = Number((await page.evaluate(() => window.desktopAPI.getAppState())).__revision || 0);
    const atomicCrossCurrency = await rejected(page, "desktop-finance-transfer-post", {
      fromAccountId: cnyId, toAccountId: cashId, amount: 800, targetAmount: 80000, exchangeRate: 100,
      feeAccountId: cnyId, feeAmount: 100, occurredAt: "2024-11-06", note: "跨币种原子回滚"
    });
    const atomicRevisionAfter = Number((await page.evaluate(() => window.desktopAPI.getAppState())).__revision || 0);
    const cnyAfterRejectedTransfer = (await query(page, "financeAccounts", { filters: { accountId: cnyId } })).rows[0];
    const cashAfterRejectedTransfer = (await query(page, "financeAccounts", { filters: { accountId: cashId } })).rows[0];
    assert(/FINANCE_INSUFFICIENT_BALANCE|可用余额不足/.test(atomicCrossCurrency)
      && atomicRevisionAfter === atomicRevisionBefore
      && Number(cnyAfterRejectedTransfer.balance) === 850
      && Number(cashAfterRejectedTransfer.balance) === 1400,
    "A cross-currency transfer that fails on its fee must roll back both accounts and the revision.", {
      atomicCrossCurrency, atomicRevisionBefore, atomicRevisionAfter, cnyAfterRejectedTransfer, cashAfterRejectedTransfer
    });

    const exactTransfer = await mutate(page, "desktop-finance-transfer-post", {
      fromAccountId: bankId, toAccountId: cashId, amount: 100000,
      occurredAt: "2024-11-06", note: "恰好转出全部余额"
    });
    const exactZeroBalance = (await query(page, "financeAccounts", { filters: { accountId: bankId } })).rows[0];
    assert(Number(exactZeroBalance.balance) === 0, "An exact transfer down to zero must succeed.", exactZeroBalance);
    await mutate(page, "desktop-finance-transaction-reverse", {
      transactionId: exactTransfer.result.out.id, occurredAt: "2024-11-07", note: "恢复后续测试余额"
    });
    await mutate(page, "desktop-finance-transaction-post", {
      accountId: bankId, currency: "NGN", amount: 100, transactionType: "income", categoryId: incomeCategory.id,
      occurredAt: "2024-11-08", note: ""
    });
    await mutate(page, "desktop-finance-transaction-post", {
      accountId: bankId, currency: "NGN", amount: 100, transactionType: "expense", categoryId: expenseCategory.id,
      occurredAt: "2024-11-08", note: ""
    });
    bankBefore = (await query(page, "financeAccounts", { filters: { accountId: bankId } })).rows[0];
    assert(Number(bankBefore.balance) === 100000,
      "Manual income and expense entries may leave the merged purpose/note field empty.", bankBefore);

    const legacyNegative = await seedExistingNegativeFinanceAccount(app);
    const negativeAccount = await query(page, "financeAccounts", { filters: { accountId: legacyNegative.accountId } });
    assert(Number(negativeAccount.rows[0]?.balance) === -100 && Number(negativeAccount.summary?.negativeAccountCount) >= 1,
      "Existing negative balances must remain visible and must not be silently corrected.", negativeAccount);
    await openModule(page, "financeAccounts");
    const negativeRowState = await page.locator(`#tableBody tr[data-record-id="${legacyNegative.accountId}"]`).evaluate((row) => ({
      rowClass: row.className,
      balanceClass: row.querySelectorAll("td")[[...document.querySelectorAll('#tableHead th')].findIndex(cell => cell.textContent.trim() === '当前余额')]?.className || "",
      title: row.title
    }));
    assert(negativeRowState.rowClass.includes("finance-negative-account-row")
      && negativeRowState.balanceClass.includes("finance-negative-balance")
      && negativeRowState.title.includes("历史负余额"),
    "Existing negative accounts must be visibly marked in the account table.", negativeRowState);
    const blockedExistingNegative = await rejected(page, "desktop-finance-transaction-post", {
      accountId: legacyNegative.accountId, currency: "NGN", amount: 100, transactionType: "expense", categoryId: expenseCategory.id,
      occurredAt: "2024-11-10", note: "负余额账户继续支出"
    });
    assert(/FINANCE_INSUFFICIENT_BALANCE|可用余额不足/.test(blockedExistingNegative),
      "An existing negative account must reject every further negative transaction.", blockedExistingNegative);
    await mutate(page, "desktop-finance-transaction-post", {
      accountId: legacyNegative.accountId, currency: "NGN", amount: 200, transactionType: "income", categoryId: incomeCategory.id,
      occurredAt: "2024-11-08", note: "正向修复历史负余额"
    });
    await mutate(page, "desktop-finance-transaction-post", {
      accountId: legacyNegative.accountId, currency: "NGN", amount: 100, transactionType: "expense", categoryId: expenseCategory.id,
      occurredAt: "2024-11-10", note: "历史修复后恢复出账"
    });
    const repairedNegative = (await query(page, "financeAccounts", { filters: { accountId: legacyNegative.accountId } })).rows[0];
    assert(Number(repairedNegative.balance) === 0,
      "A positive backdated correction must restore outgoing operations after the complete history is nonnegative.", repairedNegative);
    await removeFinanceTestAccount(app, legacyNegative.accountId);

    await mutate(page, "desktop-finance-link-toggle", { enabled: 1, defaultCurrency: "NGN" });
    const collectionFixture = await page.evaluate(async () => {
      const [customers, catalog] = await Promise.all([
        desktopAPI.queryDatabaseList({ module: 'customerManage', page: 1, pageSize: 20 }),
        desktopAPI.queryDatabaseList({ module: 'goodsMaintain', page: 1, pageSize: 20 })
      ]);
      const customer = customers.rows.find((row) => row.name && row.salesRep);
      const goods = catalog.rows.find((row) => Number(row.stock || 0) > 0 && Number(row.price || 0) > 0 && Number(row.price) % 100 === 0);
      return customer && goods ? { customer: customer.name, salesRep: customer.salesRep, goodsId: goods.id } : null;
    });
    assert(collectionFixture, "Finance auto-link test requires one customer and one NGN-compatible in-stock product.");
    const linkedOrder = await mutate(page, "desktop-order-create", {
      customer: collectionFixture.customer,
      salesRep: collectionFixture.salesRep,
      items: [{ goodsId: collectionFixture.goodsId, quantity: 1 }],
      remark: "资金账户自动入账回归"
    });
    const linkedOrderNo = linkedOrder.result.orderNo;
    const linkedAmount = Number(linkedOrder.result.order?.payableAmount || 0);
    assert(linkedOrderNo && linkedAmount > 0 && linkedAmount % 100 === 0,
      "The linked collection fixture must produce a positive NGN-step amount.", linkedOrder.result);
    await mutate(page, "order-payment", {
      orderNo: linkedOrderNo,
      cashAmount: linkedAmount,
      method: "转账",
      financeAllocations: [{ accountId: bankId, amount: linkedAmount }]
    });
    const bankAfterCollection = await query(page, "financeAccounts", { filters: { accountId: bankId } });
    const bankAfter = bankAfterCollection.rows[0];
    assert(Number(bankAfter?.balance) === Number(bankBefore.balance) + linkedAmount
      && Number(bankAfter?.transactionCount) === Number(bankBefore.transactionCount) + 1,
    "Automatic order collection must immediately update the target bank balance and transaction count.", { bankBefore, bankAfter, linkedAmount });
    const linkedLedger = await query(page, "financeLedger", { filters: { accountId: bankId } });
    const linkedLedgerRow = linkedLedger.rows.find((row) => row.sourceType === "order_payment" && String(row.note || "").includes(linkedOrderNo));
    assert(Number(linkedLedgerRow?.accountId) === Number(bankId),
      "The linked ledger row must retain accountId for account-page navigation.", linkedLedgerRow);
    await openModule(page, "financeAccounts");
    const updatedBankCells = await financeAccountRowCells(page, bankId);
    assert(updatedBankCells['账户名称'] === bankAfter.name
      && updatedBankCells['当前余额']?.startsWith(bankAfter.currency + ' ')
      && updatedBankCells['当前余额'].replace(/[^\d-]/g, "") === String(Number(bankAfter.balance))
      && updatedBankCells['流水数量'] === String(Number(bankAfter.transactionCount)),
    "The rendered finance account table must refresh the linked bank balance and transaction count after order collection.", { updatedBankCells, bankAfter });

    const mixedOrder = await mutate(page, "desktop-order-create", {
      customer: collectionFixture.customer,
      salesRep: collectionFixture.salesRep,
      items: [{ goodsId: collectionFixture.goodsId, quantity: 1 }],
      remark: "mixed payment tender regression"
    });
    const mixedOrderNo = mixedOrder.result.orderNo;
    const mixedAmount = Number(mixedOrder.result.order?.payableAmount || 0);
    assert(mixedOrderNo && mixedAmount >= 200 && mixedAmount % 100 === 0,
      "The mixed payment fixture must produce at least two positive NGN-step tender amounts.", mixedOrder.result);
    const transferAmount = Math.floor((mixedAmount / 2) / 100) * 100;
    const cashAmount = mixedAmount - transferAmount;
    assert(transferAmount > 0 && cashAmount > 0,
      "The mixed payment fixture must split into two positive amounts.", { mixedAmount, transferAmount, cashAmount });
    const transferMethod = "\u8f6c\u8d26";
    const cashMethod = "\u73b0\u91d1";
    await mutate(page, "order-payment", {
      orderNo: mixedOrderNo,
      cashAmount: mixedAmount,
      method: `${transferMethod} / ${cashMethod}`,
      paymentTenders: [
        { lineIndex: 0, method: transferMethod, amount: transferAmount, currency: "NGN", financeAccountId: bankId },
        { lineIndex: 1, method: cashMethod, amount: cashAmount, currency: "NGN", financeAccountId: cashId }
      ]
    });
    const mixedTenderRows = await inspectOrderPaymentTenders(app, mixedOrderNo);
    assert(mixedTenderRows.length === 2
      && Number(mixedTenderRows[0].payment_amount) === mixedAmount
      && Number(mixedTenderRows[1].payment_id) === Number(mixedTenderRows[0].payment_id)
      && mixedTenderRows.map((row) => row.method).join(",") === `${transferMethod},${cashMethod}`
      && mixedTenderRows.reduce((sum, row) => sum + Number(row.amount || 0), 0) === mixedAmount
      && mixedTenderRows.every((row) => Number(row.finance_transaction_id) === Number(row.linked_transaction_id)
        && row.linked_transaction_source === "order_payment"),
    "A mixed payment must persist one order payment, two tender rows, and one linked finance transaction per tender.", mixedTenderRows);

    const bankBeforeRejected = (await query(page, "financeAccounts", { filters: { accountId: bankId } })).rows[0];
    const cashBeforeRejected = (await query(page, "financeAccounts", { filters: { accountId: cashId } })).rows[0];
    const invalidAccountOrder = await mutate(page, "desktop-order-create", {
      customer: collectionFixture.customer,
      salesRep: collectionFixture.salesRep,
      items: [{ goodsId: collectionFixture.goodsId, quantity: 1 }],
      remark: "invalid tender account regression"
    });
    const invalidAccountOrderNo = invalidAccountOrder.result.orderNo;
    const invalidAccountAmount = Number(invalidAccountOrder.result.order?.payableAmount || 0);
    const paymentUiState = await page.evaluate(async ({ order, amount, expectedAccountId }) => {
      const context = await financePaymentContext();
      openOrderCollectionDialog(order, { skipLiveLookup: true, financeContext: context });
      const section = document.querySelector("[data-role='collection-payment-tenders']");
      const accountControl = section?.querySelector(".payment-tender-account");
      accountControl.value = String(expectedAccountId);
      const tenders = section?.__paymentTenders?.values?.() || [];
      const result = {
        accountLabel: accountControl?.querySelector(".smart-select-label")?.textContent?.trim() || "",
        duplicatePayableRows: document.querySelectorAll(".collection-pay-card .collection-pay-row").length,
        confirmation: paymentConfirmMessage(order, {
          cashAmount: amount,
          returnDeduction: 0,
          commissionDeduction: 0,
          total: amount
        }, tenders, "订单收款")
      };
      return result;
    }, { order: invalidAccountOrder.result.order, amount: invalidAccountAmount, expectedAccountId: bankId });
    assert(paymentUiState.accountLabel === "月结银行 · Test Bank · ****7890"
      && paymentUiState.duplicatePayableRows === 0
      && paymentUiState.confirmation.includes("转账 · 月结银行 · Test Bank · ****7890 · NGN"),
    "Collection account selection and confirmation must show the account name, bank name, and masked account number without a duplicate payable row.", paymentUiState);
    if (qaScreenshotDirectory) {
      await page.screenshot({ path: path.join(qaScreenshotDirectory, "collection-payment-account-label.png"), fullPage: false });
      await page.evaluate(({ order, amount }) => {
        const section = document.querySelector("[data-role='collection-payment-tenders']");
        const tenders = section?.__paymentTenders?.values?.() || [];
        window.__financePaymentQaConfirm = confirmPaymentAction(order, {
          cashAmount: amount,
          returnDeduction: 0,
          commissionDeduction: 0,
          total: amount
        }, tenders, "订单收款");
      }, { order: invalidAccountOrder.result.order, amount: invalidAccountAmount });
      await page.locator("#appDialogBackdrop:not(.hidden)").waitFor({ state: "visible", timeout: 10000 });
      await page.screenshot({ path: path.join(qaScreenshotDirectory, "collection-payment-confirm-account-label.png"), fullPage: false });
      await page.locator("#appDialogCancel").click();
      await page.locator("#appDialogBackdrop").waitFor({ state: "hidden", timeout: 10000 });
    }
    await page.evaluate(() => closeModal());
    await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
    const invalidAccountError = await rejected(page, "order-payment", {
      orderNo: invalidAccountOrderNo,
      cashAmount: invalidAccountAmount,
      method: cashMethod,
      paymentTenders: [{ method: cashMethod, amount: invalidAccountAmount, currency: "NGN", financeAccountId: bankId }]
    });
    assert(/cash|现金|账户|account|类型|type/i.test(invalidAccountError),
      "A cash tender directed to a bank account must be rejected by the trusted backend.", invalidAccountError);
    const rejectedTenderRows = await inspectOrderPaymentTenders(app, invalidAccountOrderNo);
    const bankAfterRejected = (await query(page, "financeAccounts", { filters: { accountId: bankId } })).rows[0];
    const cashAfterRejected = (await query(page, "financeAccounts", { filters: { accountId: cashId } })).rows[0];
    assert(rejectedTenderRows.length === 0
      && Number(bankAfterRejected.balance) === Number(bankBeforeRejected.balance)
      && Number(bankAfterRejected.transactionCount) === Number(bankBeforeRejected.transactionCount)
      && Number(cashAfterRejected.balance) === Number(cashBeforeRejected.balance)
      && Number(cashAfterRejected.transactionCount) === Number(cashBeforeRejected.transactionCount),
    "A rejected tender account type must roll back payment rows and every finance balance.", { invalidAccountError, rejectedTenderRows, bankBeforeRejected, bankAfterRejected, cashBeforeRejected, cashAfterRejected });

    await setFinanceAccountFilter(page, 0, "cash");
    await page.waitForFunction((expectedId) => {
      const rows = [...document.querySelectorAll("#tableBody tr[data-record-id]")];
      return rows.length === 1 && Number(rows[0].dataset.recordId) === Number(expectedId);
    }, cashId);
    await page.locator("#filters button.ghost").click();
    await page.waitForFunction(() => document.querySelectorAll("#tableBody tr[data-record-id]").length === 3);
    await setFinanceAccountFilter(page, 1, "CNY");
    await page.waitForFunction((expectedId) => {
      const rows = [...document.querySelectorAll("#tableBody tr[data-record-id]")];
      return rows.length === 1 && Number(rows[0].dataset.recordId) === Number(expectedId);
    }, cnyId);
    await page.locator("#filters button.ghost").click();
    await page.waitForFunction(() => document.querySelectorAll("#tableBody tr[data-record-id]").length === 3);

    if (qaScreenshotDirectory) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await waitForResponsiveLayout(page);
      await page.screenshot({ path: path.join(qaScreenshotDirectory, "finance-accounts-desktop.png"), fullPage: false });
      await page.setViewportSize({ width: 720, height: 720 });
      await waitForResponsiveLayout(page);
      await page.screenshot({ path: path.join(qaScreenshotDirectory, "finance-accounts-compact.png"), fullPage: false });
      await page.setViewportSize({ width: 1440, height: 900 });
      await waitForResponsiveLayout(page);
    }

    await openModule(page, "financeLedger");
    const linkedLedgerUiRow = page.locator("#tableBody tr", { hasText: linkedOrderNo }).first();
    await linkedLedgerUiRow.waitFor({ state: "visible" });
    await linkedLedgerUiRow.locator(".finance-account-link").click();
    await page.waitForFunction((expectedId) => {
      const rows = [...document.querySelectorAll("#tableBody tr[data-record-id]")];
      return rows.length === 1 && Number(rows[0].dataset.recordId) === Number(expectedId);
    }, bankId);
    const linkedAccountCells = await financeAccountRowCells(page, bankId);
    assert(linkedAccountCells['账户名称'] === bankAfter.name,
      "Clicking a ledger account name must open the matching finance account view.", linkedAccountCells);
    await mutate(page, "desktop-finance-account-archive", { accountId: cashId });
    const lastLinkedArchiveError = await rejected(page, "desktop-finance-account-archive", { accountId: bankId });
    assert(/最后一个可用账户/.test(lastLinkedArchiveError), "The final active linked-currency account must not be archived.", lastLinkedArchiveError);
    await mutate(page, "desktop-finance-account-restore", { accountId: cashId });

    const suffix = Date.now();
    const restrictedRole = await mutate(page, "desktop-role-save", {
      name: `资金受限月结 ${suffix}`, code: `finance_period_limited_${suffix}`, scope: "全部",
      dataScopeSalesReps: [], dataScopeFinanceAccounts: [cashId], permissions: ["financeView", "financePeriodClose"]
    });
    await mutate(page, "desktop-user-save", {
      nickname: "资金受限月结员", username: `finance_limited_${suffix}`, password: "finance-test-123",
      roleId: restrictedRole.result.id, status: "启用"
    });
    await logout(page);
    await login(page, `finance_limited_${suffix}`, "finance-test-123");
    const restrictedPreview = await query(page, "financePeriodDetail", { periodType: "month", periodKey: "2024-11" });
    assert(restrictedPreview.rows.length === 1 && Number(restrictedPreview.rows[0].accountId) === Number(cashId),
      "Restricted period previews must return only authorized accounts.", restrictedPreview);
    const restrictedCloseError = await rejected(page, "desktop-finance-period-close-month", {
      periodKey: "2024-11", accounts: restrictedPreview.rows.map((row) => accountEntry(row))
    });
    assert(/完整资金账户范围|FINANCE_PERIOD_FORBIDDEN/.test(restrictedCloseError),
      "A role with only partial account scope must not close a period.", restrictedCloseError);
    await logout(page);
    await login(page);

    const novemberPreview = await query(page, "financePeriodDetail", { periodType: "month", periodKey: "2024-11" });
    assert(novemberPreview.canClose && novemberPreview.rows.length === 3, "November must be closable with all three accounts.", novemberPreview);
    const novemberCash = novemberPreview.rows.find((row) => Number(row.accountId) === Number(cashId));
    assert(novemberCash?.systemBalance === 1400, "November cash preview must use the historical month-end balance.", novemberCash);
    const novemberAccounts = novemberPreview.rows.map((row) => accountEntry(
      row,
      Number(row.accountId) === Number(cashId) ? Number(row.systemBalance) + 100 : Number(row.systemBalance),
      Number(row.accountId) === Number(cashId) ? "月末现金盘点多出 100" : ""
    ));
    const novemberClose = await mutate(page, "desktop-finance-period-close-month", { periodKey: "2024-11", accounts: novemberAccounts });
    assert(novemberClose.result.period.version === 1 && novemberClose.result.snapshots.length === 3, "First month close must create version 1 snapshots.", novemberClose.result);

    const lockedWrite = await rejected(page, "desktop-finance-transaction-post", {
      accountId: cashId, currency: "NGN", amount: 100, transactionType: "income", categoryId: incomeCategory.id,
      occurredAt: "2024-11-30", note: "锁账写入"
    });
    const lockedReconcile = await rejected(page, "desktop-finance-reconcile", {
      accountId: cashId, actualBalance: 1500, reconciliationDate: "2024-11-30", reason: "锁账对账"
    });
    const lockedReverse = await rejected(page, "desktop-finance-transaction-reverse", {
      transactionId: incomeTransactionId, occurredAt: "2024-11-30", note: "锁账冲销"
    });
    for (const error of [lockedWrite, lockedReconcile, lockedReverse]) {
      assert(/已经月结/.test(error), "Closed months must reject writes, reconciliations and reversals.", error);
    }

    const closedNovember = await query(page, "financePeriodDetail", { periodType: "month", periodKey: "2024-11" });
    const closedNovemberCash = closedNovember.rows.find((row) => Number(row.accountId) === Number(cashId));
    assert(closedNovember.period?.status === "closed" && closedNovemberCash?.closingBalance === 1500
      && closedNovemberCash?.reconciliationAdjustment === 100,
    "Closed-period detail must expose the reconciled immutable snapshot.", closedNovember);

    const openingAdjustment = await mutate(page, "desktop-finance-opening-adjustment-post", {
      periodKey: "2024-12", accountId: cashId, amount: 100, reason: "12 月期初现金补登"
    });
    await mutate(page, "desktop-finance-transaction-post", {
      accountId: cashId, currency: "NGN", amount: 100, transactionType: "expense", categoryId: expenseCategory.id,
      occurredAt: "2024-12-05", note: "12 月支出"
    });
    const decemberPreview = await query(page, "financePeriodDetail", { periodType: "month", periodKey: "2024-12" });
    const decemberCash = decemberPreview.rows.find((row) => Number(row.accountId) === Number(cashId));
    assert(decemberCash?.carriedOpeningBalance === 1500 && decemberCash?.openingAdjustment === 100
      && decemberCash?.adjustedOpeningBalance === 1600 && decemberCash?.systemBalance === 1500,
    "December preview must carry November closing balance and separately expose opening adjustments.", decemberCash);
    const decemberCloseV1 = await mutate(page, "desktop-finance-period-close-month", {
      periodKey: "2024-12", accounts: decemberPreview.rows.map((row) => accountEntry(row))
    });
    assert(decemberCloseV1.result.period.version === 1, "Initial December close must use version 1.", decemberCloseV1.result);

    const yearCloseV1 = await mutate(page, "desktop-finance-period-close-year", { periodKey: "2024" });
    const annualCashV1 = yearCloseV1.result.snapshots.find((row) => Number(row.accountId) === Number(cashId));
    assert(yearCloseV1.result.period.version === 1 && annualCashV1?.openingAdjustment === 100
      && annualCashV1?.incomeAmount === 600 && annualCashV1?.expenseAmount === 300
      && annualCashV1?.reconciliationAdjustment === 100 && annualCashV1?.closingBalance === 1500,
    "Annual close must aggregate latest monthly snapshots without cross-currency conversion.", yearCloseV1.result);

    const reopenMonthWhileYearClosed = await rejected(page, "desktop-finance-period-reopen-month", { periodKey: "2024-12", reason: "顺序测试" });
    assert(/先重新打开年度/.test(reopenMonthWhileYearClosed), "A month inside a closed year cannot be reopened first.", reopenMonthWhileYearClosed);
    await mutate(page, "desktop-finance-period-reopen-year", { periodKey: "2024", reason: "年度重开测试" });
    const reopenWrongMonth = await rejected(page, "desktop-finance-period-reopen-month", { periodKey: "2024-11", reason: "错误顺序" });
    assert(/最近账期 2024-12/.test(reopenWrongMonth), "Months must reopen in reverse chronological order.", reopenWrongMonth);
    await mutate(page, "desktop-finance-period-reopen-month", { periodKey: "2024-12", reason: "修正 12 月期初" });
    await mutate(page, "desktop-finance-transaction-reverse", {
      transactionId: openingAdjustment.result.transaction.id, occurredAt: "2024-12-02", note: "冲销错误期初调整"
    });
    const decemberReclosePreview = await query(page, "financePeriodDetail", { periodType: "month", periodKey: "2024-12" });
    const decemberRecloseCash = decemberReclosePreview.rows.find((row) => Number(row.accountId) === Number(cashId));
    assert(decemberRecloseCash?.openingAdjustment === 0 && decemberRecloseCash?.systemBalance === 1400,
      "Reopened month must include the opening-adjustment reversal without rewriting prior snapshots.", decemberRecloseCash);
    const decemberCloseV2 = await mutate(page, "desktop-finance-period-close-month", {
      periodKey: "2024-12", accounts: decemberReclosePreview.rows.map((row) => accountEntry(row))
    });
    assert(decemberCloseV2.result.period.version === 2, "Reclosing a reopened month must increment the version.", decemberCloseV2.result);
    const yearCloseV2 = await mutate(page, "desktop-finance-period-close-year", { periodKey: "2024" });
    const annualCashV2 = yearCloseV2.result.snapshots.find((row) => Number(row.accountId) === Number(cashId));
    assert(yearCloseV2.result.period.version === 2 && annualCashV2?.openingAdjustment === 0 && annualCashV2?.closingBalance === 1400,
      "Reclosed annual snapshots must use the latest active month versions.", yearCloseV2.result);

    const periodHistory = await query(page, "financePeriods", { periodType: "month", filters: { year: "2024" } });
    const decemberVersions = periodHistory.rows.filter((row) => row.periodKey === "2024-12");
    assert(periodHistory.pageSize === 500 && decemberVersions.length === 2
      && decemberVersions.some((row) => row.version === 1 && row.status === "reopened")
      && decemberVersions.some((row) => row.version === 2 && row.status === "closed"),
    "Period history must retain reopened versions and return the requested maximum page size.", periodHistory);
    const annualHistory = await query(page, "financeAnnualSummary", { filters: { year: "2024" } });
    assert(annualHistory.rows.length === 2 && annualHistory.rows[0].version === 2 && annualHistory.rows[0].status === "closed",
      "Annual summary must expose the latest active version before prior versions.", annualHistory);

    const seededPeriodVersions = await seedPeriodExportHistory(app, cashId, 501);
    assert(seededPeriodVersions === 501, "Finance export test must seed more than one 500-row period page.");
    const exported = await page.evaluate(() => window.desktopAPI.exportFinanceReport({ format: "xlsx", includeFullAccount: true }));
    assert(exported?.path === outputPath && fs.existsSync(outputPath), "Finance report should be exported to the selected path.", exported);
    const workbook = XLSX.readFile(outputPath);
    const expectedSheets = ["账户余额", "收入明细", "支出明细", "转账明细", "余额对账", "账户流水汇总", "月结余额", "月度汇总", "年度汇总", "期初与对账调整"];
    assert(JSON.stringify(workbook.SheetNames) === JSON.stringify(expectedSheets), "Finance report should contain ledger, balance, period and adjustment worksheets.", workbook.SheetNames);
    const accountRows = XLSX.utils.sheet_to_json(workbook.Sheets["账户余额"], { header: 1, raw: true });
    assert(accountRows.some((row) => row[0] === "月结银行" && row[3] === "1234567890"), "Finance account management permission should allow full account export.", accountRows);
    const monthRows = XLSX.utils.sheet_to_json(workbook.Sheets["月结余额"], { header: 1, raw: true });
    const pagedVersions = monthRows.filter((row) => row[0] === "2023-01").map((row) => Number(row[1]));
    assert(pagedVersions.length === 501 && pagedVersions.includes(1) && pagedVersions.includes(501),
      "Finance export must include every period version across all 500-row query pages.", { count: pagedVersions.length, first: Math.min(...pagedVersions), last: Math.max(...pagedVersions) });

    const backupExport = await page.evaluate(() => window.desktopAPI.exportData());
    const backup = JSON.parse(fs.readFileSync(backupExport.path, "utf8"));
    const finance=backup.snapshot.modules.finance;
    assert(backup.schemaVersion === 8 && finance.version === 1,"Plain backup must include the schema 8 finance module.");
    assert(finance.tables.finance_account.length === 3 && finance.tables.finance_period_close.length >= 5 && finance.tables.finance_period_account_snapshot.length > 0,
      "Finance backup must include accounts, versioned closes and snapshots.", finance.counts);
    const preview = await page.evaluate(async (payload) => {
      const state = await window.desktopAPI.getAppState();
      return window.desktopAPI.previewImport({ ...payload, baseRevision: Number(state.__revision || 0) });
    }, { ...backup, fileName: path.basename(backupExport.path) });
    assert(preview.canCommit && preview.report.financeIncluded && !preview.report.willClearExistingFinance,
      "A v6 backup preview must recognize the included finance ledger.", preview);
    await page.evaluate((previewToken) => window.desktopAPI.commitImport({ previewToken }), preview.previewToken);
    await page.reload(); await login(page);
    const restoredAnnual = await query(page, "financeAnnualSummary", { filters: { year: "2024" } });
    assert(restoredAnnual.rows[0]?.version === 2 && restoredAnnual.rows[0]?.accounts.some((row) => Number(row.accountId) === Number(cashId) && row.closingBalance === 1400),
      "v6 backup round-trip must preserve active annual snapshots exactly.", restoredAnnual);

    const oldPreview = await page.evaluate(async (payload) => {
      const state = await window.desktopAPI.getAppState();
      return window.desktopAPI.previewImport({ ...payload, baseRevision: Number(state.__revision || 0) });
    }, { data: backup.snapshot.data, ai: backup.snapshot.ai, fileName: "legacy-v5-without-finance.json" });
    assert(oldPreview.report.requiresFinanceClearConfirmation && oldPreview.report.willClearExistingFinance,
      "An old backup without finance data must require destructive ledger-clear confirmation.", oldPreview);
    let clearWithoutConfirmation = "";
    try { await page.evaluate((previewToken) => window.desktopAPI.commitImport({ previewToken }), oldPreview.previewToken); }
    catch (error) { clearWithoutConfirmation = `${error?.code || ""} ${error?.message || error}`; }
    assert(/FINANCE_CLEAR_CONFIRMATION_REQUIRED|确认清空当前资金账|IMPORT_BLOCKED|阻断/.test(clearWithoutConfirmation),
      "Old backup import must not clear finance data without explicit confirmation.", clearWithoutConfirmation);
    const financeStillPresent = await query(page, "financeAccounts");
    assert(financeStillPresent.rows.length === 3, "Rejected old-backup import must leave the finance ledger unchanged.", financeStillPresent);

    const confirmedOldPreview = await page.evaluate(async (payload) => {
      const state = await window.desktopAPI.getAppState();
      return window.desktopAPI.previewImport({ ...payload, baseRevision: Number(state.__revision || 0) });
    }, { data: backup.snapshot.data, ai: backup.snapshot.ai, fileName: "legacy-v5-without-finance.json" });
    if (confirmedOldPreview.report.requiresIsolatedRestore) {
      let rejected=false;
      try { await page.evaluate((previewToken) => window.desktopAPI.commitImport({previewToken,confirmFinanceClear:true}),confirmedOldPreview.previewToken); }
      catch { rejected=true; }
      assert(rejected && (await query(page,"financeAccounts")).rows.length===3,"A legacy backup cannot discard new commission data even with finance-clear confirmation.");
    } else {
      await page.evaluate((previewToken) => window.desktopAPI.commitImport({ previewToken, confirmFinanceClear: true }), confirmedOldPreview.previewToken);
      await page.reload(); await login(page);
      const clearedFinance = await query(page, "financeAccounts");
      assert(clearedFinance.rows.length === 0, "Confirmed legacy restore must not merge an unrelated finance ledger.", clearedFinance);
    }

    const stressLedgerCount = await seedFinanceExportLimit(app, cashId, 100001);
    assert(stressLedgerCount > 100000, "Finance export limit test must exceed the 100,000-row threshold.", stressLedgerCount);
    await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }); }, limitOutputPath);
    const overLimit = await page.evaluate(async () => {
      try { await window.desktopAPI.exportFinanceReport({ format: "xlsx" }); return { rejected: false }; }
      catch (error) { return { rejected: true, code: error?.code || "", message: error?.message || String(error) }; }
    });
    assert(overLimit.rejected && /100,000/.test(overLimit.message), "Finance export must clearly reject more than 100,000 rows.", overLimit);
    assert(!fs.existsSync(limitOutputPath), "An over-limit finance export must not create a partial target file.", limitOutputPath);

  } catch (error) {
    primaryError = error; primaryFailed = true;
    throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics,
      error: primaryError, failed: primaryFailed,
      close: [
        () => app ? withTimeout(app.close(), 15000) : undefined,
        async () => {
          if (!mainProcess) return;
          await withTimeout(new Promise(resolve => {
            if (mainProcess.exitCode !== null || mainProcess.signalCode !== null) resolve();
            else mainProcess.once("exit", resolve);
          }), 15000);
          assert(mainProcess.exitCode === 0 && mainProcess.signalCode === null,
            "The test main process must exit normally", { exitCode: mainProcess.exitCode, signalCode: mainProcess.signalCode });
        }
      ],
      cleanup: () => { removeDir(userData); removeDir(chromeData); removeDir(outputDirectory); }
    });
  }
})().then(() => {
  console.log("FINANCE_LEDGER_TEST_PASS");
}).catch((error) => {
  console.error(error?.stack || error);
  for (const closeError of resourceDiagnostics.closeErrors || error?.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || error?.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exit(1);
});
