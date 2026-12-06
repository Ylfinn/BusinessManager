const path = require("path");
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { uniqueTestDir, removeDir } = require("./test-paths");
const { nextNaturalMonth } = require('../src/shared/customer-commission');

function requireFromVendor(name) {
  try {
    return require(name);
  } catch (error) {
    return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name));
  }
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const cwd = process.cwd();
const seedWorker = process.argv.includes('--seed-worker');
const testUserData = seedWorker ? path.resolve(process.env.BUSINESS_MANAGER_STRESS_DATA_ROOT || '') : uniqueTestDir("tmp-stress-test");
if (seedWorker) assert(process.env.BUSINESS_MANAGER_STRESS_DATA_ROOT && path.basename(testUserData).startsWith('.tmp-stress-test-'), 'A dedicated stress fixture directory is required');
const testChromeUserData = path.join(testUserData, `chromium-profile-${process.pid}`);
const orderArg = process.argv.find((arg) => /^--orders=\d+$/.test(arg));
const requestedOrderCount = orderArg ? Number(orderArg.split("=")[1]) : Number(process.env.BUSINESS_MANAGER_STRESS_ORDER_COUNT || 10000);
const STRESS_ORDER_COUNT = Math.max(1800, requestedOrderCount);
const performanceFailures = [];

try {
  removeDir(testUserData);
} catch (error) {
  if (error.code !== "ENOENT") {
    console.warn(`Stress test cleanup before launch skipped: ${error.message}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function cleanupStressData() {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      removeDir(testUserData, { attempts: 1 });
      return;
    } catch (error) {
      if (attempt === 5) {
        console.warn(`Stress test cleanup skipped: ${error.message}`);
        return;
      }
      await sleep(200);
    }
  }
}

function pad(value, size = 2) {
  return String(value).padStart(size, "0");
}

async function ensureLoggedIn(page) {
  await page.waitForLoadState("domcontentloaded").catch(() => {});
  await page.waitForFunction(() => {
    try {
      return typeof state !== "undefined" && Boolean(state.data);
    } catch (_error) {
      return false;
    }
  }, null, { timeout: 15000 });
  if (!(await page.locator("#loginOverlay").count())) return;
  await page.locator("#loginUsername").fill("admin");
  await page.locator("#loginPassword").fill("admin123");
  await page.locator("#loginForm button[type='submit']").click();
  await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 10000 });
}

function buildStressFixture(data, orderCount) {
    const colors = ["NATURE", "1", "1B", "2", "4", "27", "30", "33", "99J", "350", "613", "BURG", "P4/30", "P1B/30", "T1B/30", "T1B/99J"];
    const sizes = ["8", "10", "12", "14", "16", "18", "20", "22", "24", "26", "28", "30"];
    const categories = [
      { id: 1, parentId: 0, name: "Stress Wig", code: "stress_wig", priority: 1, hide: false, discount: 1, stockWarn: 20, remarks: "" },
      { id: 2, parentId: 1, name: "Stress Lace", code: "stress_lace", priority: 1, hide: false, discount: 1, stockWarn: 20, remarks: "" },
      { id: 3, parentId: 1, name: "Stress Bundle", code: "stress_bundle", priority: 2, hide: false, discount: 1, stockWarn: 20, remarks: "" },
      { id: 4, parentId: 1, name: "Stress Closure", code: "stress_closure", priority: 3, hide: false, discount: 1, stockWarn: 20, remarks: "" }
    ];
    const salesReps = Array.from({ length: 12 }, (_item, index) => ({
      id: index + 1,
      name: `Stress Sales ${index + 1}`,
      phone: `+23480000${String(index + 1).padStart(4, "0")}`,
      commissionRate: 0.003 + (index % 4) * 0.001,
      mobileEnabled: true,
      mobilePassword: "123456"
    }));
    const customers = Array.from({ length: 120 }, (_item, index) => {
      const salesRep = salesReps[index % salesReps.length];
      return {
        id: index + 1,
        name: `Stress Customer ${String(index + 1).padStart(3, "0")}`,
        phone: `+23470000${String(index + 1).padStart(4, "0")}`,
        address: `Stress Address ${index + 1}`,
        salesRep: salesRep.name,
        returnBalance: index % 9 === 0 ? 1500 : 0,
        returnOpeningCurrencyCode: "NGN",
        commissionBalance: index % 7 === 0 ? 900 : 0,
        mobileEnabled: true,
        mobilePassword: "123456"
      };
    });
    const goods = Array.from({ length: 960 }, (_item, index) => {
      const category = categories[1 + (index % 3)];
      return {
        id: index + 1,
        categoryId: category.id,
        name: `${category.name} ${String(Math.floor(index / 48) + 1).padStart(2, "0")}`,
        color: colors[index % colors.length],
        size: sizes[Math.floor(index / colors.length) % sizes.length],
        price: 8000 + (index % 24) * 350,
        discount: index % 5 === 0 ? 0.95 : 1,
        customerCommissionRate: 0.05,
        stock: index % 37 === 0 ? 4 : 80 + (index % 40),
        warn: 8,
        promoted: index % 11 === 0 ? 1 : 0,
        status: "启用"
      };
    });
    const orders = [];
    for (let index = 0; index < orderCount; index += 1) {
      const customer = customers[index % customers.length];
      const itemCount = orderCount >= 100000 ? 1 : 2 + (index % 4);
      const items = [];
      let quantity = 0;
      let orderAmount = 0;
      for (let itemIndex = 0; itemIndex < itemCount; itemIndex += 1) {
        const goodsItem = goods[(index * 7 + itemIndex * 19) % goods.length];
        const itemQuantity = 1 + ((index + itemIndex) % 5);
        const unitPrice = Math.round(goodsItem.price * (goodsItem.discount || 1));
        const amount = unitPrice * itemQuantity;
        quantity += itemQuantity;
        orderAmount += amount;
        items.push({
          goodsId: goodsItem.id,
          itemName: goodsItem.name,
          size: goodsItem.size,
          color: goodsItem.color,
          unitPrice,
          quantity: itemQuantity,
          amount
        });
      }
      const day = 1 + (index % 28);
      const hour = 8 + (index % 10);
      const minute = index % 60;
      const date = `2026-06-${String(day).padStart(2, "0")} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00`;
      const hasCollectionAction = index % 5 !== 0;
      const paymentRatio = index % 6 === 0 ? 0.35 : index % 4 === 0 ? 0.6 : 1;
      const paidAmount = hasCollectionAction ? Math.round(orderAmount * paymentRatio) : 0;
      const arrearsAmount = Math.max(0, orderAmount - paidAmount);
      orders.push({
        id: index + 1,
        orderNo: `STRESS-202606-${String(index + 1).padStart(5, "0")}`,
        date,
        customer: customer.name,
        salesRep: customer.salesRep,
        quantity,
        orderAmount,
        payableAmount: orderAmount,
        paidAmount,
        arrearsAmount,
        status: arrearsAmount > 0 ? "待付款" : "已结清",
        collectionProcessed: hasCollectionAction,
        paymentMethod: hasCollectionAction ? "现金" : "",
        paymentRecords: hasCollectionAction
          ? [{
            time: date,
            amount: paidAmount,
            cashAmount: paidAmount,
            returnDeduction: 0,
            commissionDeduction: 0,
            source: "订单收款",
            method: "现金",
            remaining: arrearsAmount
          }]
          : [],
        items
      });
    }
    const returnSourceOrder = orders.find((order) => order.orderNo === "STRESS-202606-00002") || orders.find((order) => order.paymentRecords?.length);
    const returnSourceItem = returnSourceOrder?.items?.[0];
    const returns = returnSourceOrder && returnSourceItem ? [{
      id: 1,
      returnNo: "RT-STRESS-202606-00001",
      currencyCode: "NGN",
      sourceOrderNo: returnSourceOrder.orderNo,
      date: "2026-06-18 11:00:00",
      customer: returnSourceOrder.customer,
      salesRep: returnSourceOrder.salesRep,
      quantity: 1,
      deductionAmount: returnSourceItem.unitPrice,
      customerCommissionRate: 0.05,
      salesCommissionRate: 0.003,
      items: [{
        goodsId: returnSourceItem.goodsId,
        itemName: returnSourceItem.itemName,
        size: returnSourceItem.size,
        color: returnSourceItem.color,
        unitPrice: returnSourceItem.unitPrice,
        quantity: 1,
        amount: returnSourceItem.unitPrice
      }]
    }] : [];
    for (const returned of returns) {
      const customer = customers.find(row => row.name === returned.customer);
      customer.returnBalance += returned.deductionAmount;
    }
    const inventoryMoves = Array.from({ length: 600 }, (_item, index) => {
      const goodsItem = goods[(index * 13) % goods.length];
      const isDraft = index % 4 === 0;
      const type = index % 3 === 0 ? "库存" : "进货";
      const day = 1 + (index % 28);
      return {
        id: index + 1,
        orderNo: `INV-STRESS-202606-${String(index + 1).padStart(5, "0")}`,
        date: `2026-06-${String(day).padStart(2, "0")} 09:${String(index % 60).padStart(2, "0")}:00`,
        type,
        status: isDraft ? "草稿" : "已提交",
        owner: `keeper-${index % 8}`,
        remark: type === "库存" ? "Stress inventory adjustment" : "Stress restock",
        quantity: 1 + (index % 9),
        goodsId: goodsItem.id,
        goodsName: goodsItem.name,
        size: goodsItem.size,
        color: goodsItem.color,
        items: [{ goodsId: goodsItem.id, itemName: goodsItem.name, size: goodsItem.size, color: goodsItem.color, quantity: 1 + (index % 9) }]
      };
    });
    const sampleRecords = Array.from({ length: 300 }, (_item, index) => {
      const customer = customers[index % customers.length];
      const firstGoods = goods[(index * 11) % goods.length];
      const secondGoods = goods[(index * 11 + 23) % goods.length];
      const day = 1 + (index % 28);
      return {
        id: index + 1,
        sampleNo: `SP-STRESS-202606-${String(index + 1).padStart(5, "0")}`,
        date: `2026-06-${String(day).padStart(2, "0")} 10:${String(index % 60).padStart(2, "0")}:00`,
        customer: customer.name,
        salesRep: customer.salesRep,
        owner: `sample-${index % 6}`,
        quantity: 2,
        stockDeducted: index % 5 !== 0,
        remark: "Stress sample",
        items: [
          { goodsId: firstGoods.id, itemName: firstGoods.name, size: firstGoods.size, color: firstGoods.color, unitPrice: firstGoods.price, quantity: 1 },
          { goodsId: secondGoods.id, itemName: secondGoods.name, size: secondGoods.size, color: secondGoods.color, unitPrice: secondGoods.price, quantity: 1 }
        ]
      };
    });
    const stockHistory = Array.from({ length: 600 }, (_item, index) => {
      const goodsItem = goods[(index * 13) % goods.length];
      const day = 1 + (index % 28);
      const beforeStock = 80 + (index % 50);
      const changeQty = index % 2 === 0 ? 2 : -1;
      return {
        id: index + 1,
        changedAt: `2026-06-${String(day).padStart(2, "0")} 12:${String(index % 60).padStart(2, "0")}:00`,
        goodsId: goodsItem.id,
        goodsName: goodsItem.name,
        categoryId: goodsItem.categoryId,
        categoryName: categories.find((item) => item.id === goodsItem.categoryId)?.name || "",
        size: goodsItem.size,
        color: goodsItem.color,
        beforeStock,
        changeQty,
        afterStock: beforeStock + changeQty,
        sourceType: index % 2 === 0 ? "补货提交" : "移动订单创建",
        sourceNo: `HIST-STOCK-${String(index + 1).padStart(5, "0")}`,
        customer: customers[index % customers.length].name,
        actor: index % 3 === 0 ? "admin" : "Stress Sales 1",
        remark: "Stress stock history"
      };
    });
    const goodsPriceHistory = Array.from({ length: 240 }, (_item, index) => {
      const goodsItem = goods[(index * 17) % goods.length];
      const day = 1 + (index % 28);
      const beforePrice = goodsItem.price - 100;
      return {
        id: index + 1,
        changedAt: `2026-06-${String(day).padStart(2, "0")} 13:${String(index % 60).padStart(2, "0")}:00`,
        goodsId: goodsItem.id,
        goodsName: goodsItem.name,
        categoryId: goodsItem.categoryId,
        categoryName: categories.find((item) => item.id === goodsItem.categoryId)?.name || "",
        size: goodsItem.size,
        color: goodsItem.color,
        beforeOriginalPrice: beforePrice,
        afterOriginalPrice: goodsItem.price,
        beforeDiscount: 1,
        afterDiscount: goodsItem.discount,
        beforePrice,
        afterPrice: Math.round(goodsItem.price * goodsItem.discount),
        sourceType: index % 2 === 0 ? "商品维护" : "商品批量维护",
        sourceNo: `HIST-PRICE-${String(index + 1).padStart(5, "0")}`,
        actor: "admin",
        remark: "Stress price history"
      };
    });
    data.customers = customers;
    data.salesReps = salesReps;
    data.goodsCategories = categories;
    data.goods = goods;
    data.orders = orders;
    data.returns = returns;
    data.sampleRecords = sampleRecords;
    data.inventoryMoves = inventoryMoves;
    data.goodsPriceHistory = goodsPriceHistory;
    data.stockHistory = stockHistory;
    data.auditLog = [];
    data.dictionaries = [{
      id: 1,
      name: "假发颜色",
      code: "wig_color",
      priority: 1,
      remark: "",
      items: colors.map((color, index) => ({ id: index + 1, name: color, code: color, priority: index + 1 }))
    }];
    data.settings = {
      ...(data.settings || {}),
      customerCommissionRate: 0.05,
      salesCommissionRate: 0.003
    };
    return data;
}

async function prepareStressFixture() {
  if (!seedWorker) {
    console.log(JSON.stringify({ stressStage: 'seed-start', orders: STRESS_ORDER_COUNT, startedAt: new Date().toISOString() }));
    const result = require('node:child_process').spawnSync(electronPath, [__filename, '--seed-worker', '--orders=' + STRESS_ORDER_COUNT], {
      cwd, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', BUSINESS_MANAGER_STRESS_DATA_ROOT: testUserData,
        BUSINESS_MANAGER_USER_DATA: testUserData, BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1', BUSINESS_MANAGER_NEW_LEDGER_V2: '0',
        BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0' }, windowsHide: true, stdio: 'inherit', timeout: 600000
    });
    assert(result.status === 0 && !result.error, 'Stress fixture preparation must finish in its own process');
    const prepared = JSON.parse(fs.readFileSync(path.join(testUserData, 'stress-fixture-preparation.json'), 'utf8'));
    assert(prepared.orders === STRESS_ORDER_COUNT && prepared.amountFormatVersion === 1 && prepared.completedAt,
      'Successful seed-process exit must have the actual count/format completion artifact');
    return;
  }
  const Module = require('node:module'), originalLoad = Module._load;
  Module._load = function(name, ...args) { return name === 'electron' ? { app: { getPath: () => testUserData, getAppPath: () => cwd } } : originalLoad.call(this, name, ...args); };
  const store = require(path.join(cwd, 'src/store'));
  const data = buildStressFixture(await store.loadState(), STRESS_ORDER_COUNT);
  await store.saveState(data, { fixtureReset: true });
  const Database = require('../src/store/sqlite-driver').getNativeDatabase();
  const originalPrepare = Database.prototype.prepare;
  const plans = [];
  Database.prototype.prepare = function(sql, ...rest) {
    const statement = originalPrepare.call(this, sql, ...rest);
    if (!/goods_period_summary/.test(sql) || !/^\s*(SELECT|WITH)\b/i.test(sql)) return statement;
    const database = this;
    return new Proxy(statement, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return function(...parameters) {
        if (key === 'all' || key === 'iterate') plans.push({ sql, parameters,
          plan: originalPrepare.call(database, 'EXPLAIN QUERY PLAN ' + sql).all(...parameters) });
        return value.apply(target, parameters);
      };
    } });
  };
  try {
    await store.queryDatabaseStats({ module: 'merchandisingStats', filters: { startDate: '2026-06-01', endDate: '2026-06-30' } });
    assert(plans.length > 0, 'Record the actual merchandising summary query plan before measuring the fresh application.');
    const planFile = path.join(require('node:os').tmpdir(), `business-manager-stress-${STRESS_ORDER_COUNT}-${process.pid}-query-plans.json`);
    fs.writeFileSync(planFile, JSON.stringify({ orders: STRESS_ORDER_COUNT, plans }, null, 2));
    console.log(JSON.stringify({ merchandisingQueryPlanEvidence: planFile }));
  } finally { Database.prototype.prepare = originalPrepare; }
  const db = new (require('node:sqlite').DatabaseSync)(store.getSqliteStorePath(), { readOnly: true });
  try {
    const actual = db.prepare('SELECT COUNT(*) AS n FROM sales_order').get().n;
    const format = db.prepare("SELECT value FROM app_meta WHERE key='amount_format_version'").get()?.value || '1';
    assert(actual === STRESS_ORDER_COUNT && Number(format) === 1, 'Legacy stress fixture must preserve its actual order count and amount format');
    assert(Object.values(db.prepare('PRAGMA quick_check').get())[0] === 'ok', 'Stress fixture must be healthy before GUI launch');
    fs.writeFileSync(path.join(testUserData, 'stress-fixture-preparation.json'), JSON.stringify({ orders: actual, amountFormatVersion: Number(format),
      engine: store.databaseEngineStatus(), databaseFile: store.getSqliteStorePath(), completedAt: new Date().toISOString(), qualification: 'fixture-preparation-not-performance-acceptance' }, null, 2));
    console.log(JSON.stringify({ stressStage: 'seed-persisted', orders: actual, amountFormatVersion: Number(format), finishedAt: new Date().toISOString() }));
  } finally { db.close(); }
}

async function renderModule(page, id, options = {}) {
  const result = await page.evaluate(async ({ id, filters, draft }) => {
    if (filters) state.filters[id] = filters;
    if (draft) state.filterDrafts[id] = draft;
    state.activeModuleId = id;
    state.openTabs = [id];
    const started = performance.now();
    await render();
    const elapsed = performance.now() - started;
    return {
      id,
      elapsed,
      title: document.querySelector("#pageTitle")?.textContent || "",
      tableRows: document.querySelectorAll("#tableBody tr").length,
      statTextLength: document.querySelector("#stats")?.textContent?.trim().length || 0,
      bodyTextLength: document.querySelector("#tableWrap")?.textContent?.trim().length || 0
    };
  }, { id, filters: options.filters || null, draft: options.draft || null });
  const maxMs = options.maxMs || 10000;
  if (result.elapsed > maxMs) {
    performanceFailures.push(`${id} render exceeded ${maxMs}ms: ${Math.round(result.elapsed)}ms`);
  }
  if (!result.title) throw new Error(`${id} did not render a page title`);
  if (result.tableRows === 0 && result.bodyTextLength === 0 && result.statTextLength === 0) {
    throw new Error(`${id} rendered no visible content`);
  }
  if (options.minTableRows && result.tableRows < options.minTableRows) {
    throw new Error(`${id} rendered ${result.tableRows} table rows, expected at least ${options.minTableRows}`);
  }
  console.log(JSON.stringify({
    stressPage: id,
    elapsedMs: Math.round(result.elapsed),
    tableRows: result.tableRows,
    title: result.title
  }));
}

async function queryDatabaseModule(page, kind, options, maxMs = (kind === "list" ? 500 : 1000)) {
  const result = await page.evaluate(async ({ kind, options }) => {
    const started = performance.now();
    const payload = kind === "stats"
      ? await window.desktopAPI.queryDatabaseStats(options)
      : await window.desktopAPI.queryDatabaseList(options);
    return {
      elapsed: performance.now() - started,
      rowCount: Array.isArray(payload.rows) ? payload.rows.length : 0,
      total: Number(payload.total || payload.rows?.length || 0),
      source: payload.source || "",
      engine: payload.engine || ""
    };
  }, { kind, options });
  if (result.elapsed > maxMs) {
    performanceFailures.push(`database ${kind} ${options.module} exceeded ${maxMs}ms: ${Math.round(result.elapsed)}ms`);
  }
  if (!result.rowCount && !result.total) {
    throw new Error(`database ${kind} ${options.module} returned no rows`);
  }
  if (result.source !== "sqlite") {
    throw new Error(`database ${kind} ${options.module} did not use sqlite source`);
  }
  console.log(JSON.stringify({
    databaseQuery: options.module,
    kind,
    engine: result.engine,
    elapsedMs: Math.round(result.elapsed),
    rows: result.rowCount,
    total: result.total
  }));
  return result;
}

async function commissionStatsSnapshot(page, period, paged = false) {
  return page.evaluate(async ({ period, paged }) => {
    const started = performance.now();
    const payload = await window.desktopAPI.queryDatabaseStats({
      module: "commissionStats",
      filters: { period },
      ...(paged ? { page: 1, pageSize: 200 } : {})
    });
    const row = (payload.rows || []).find((item) => String(item.name || "") === "Stress Customer 001");
    return {
      elapsed: performance.now() - started,
      row: row ? {
        earnedAmount: Number(row.earnedAmount || 0),
        paidAmount: Number(row.paidAmount || 0),
        settlementStatus: String(row.settlementStatus || "")
      } : null,
      total: Number(payload.total || payload.rows?.length || 0),
      source: String(payload.source || "")
    };
  }, { period, paged });
}

async function assertDatabaseListFilter(page, label, options, predicate, maxMs = 500) {
  const result = await page.evaluate(async ({ options, predicate }) => {
    const started = performance.now();
    const payload = await window.desktopAPI.queryDatabaseList(options);
    const rows = Array.isArray(payload.rows) ? payload.rows : [];
    const checks = {
      arrearsPositive: (row) => Number(row.arrearsAmount || row.arrears || 0) > 0,
      arrearsCleared: (row) => Number(row.arrearsAmount || row.arrears || 0) <= 0,
      stockWarn: (row) => Number(row.stock || 0) <= Number(row.warn || 0),
      notPromoted: (row) => !Number(row.promoted || 0),
      juneDate: (row) => String(row.date || row.changedAt || row.createdAt || "").startsWith("2026-06"),
      categoryTwo: (row) => Number(row.categoryId || 0) === 2
    };
    const check = checks[predicate];
    if (!check) throw new Error(`Unknown predicate: ${predicate}`);
    return {
      elapsed: performance.now() - started,
      rows,
      rowCount: rows.length,
      total: Number(payload.total || rows.length || 0),
      source: payload.source || "",
      engine: payload.engine || "",
      failed: rows.filter((row) => !check(row)).slice(0, 3)
    };
  }, { options, predicate });
  if (result.elapsed > maxMs) {
    performanceFailures.push(`database filter ${label} exceeded ${maxMs}ms: ${Math.round(result.elapsed)}ms`);
  }
  if (!result.rowCount || !result.total) {
    throw new Error(`database filter ${label} returned no rows`);
  }
  if (result.source !== "sqlite") {
    throw new Error(`database filter ${label} did not use sqlite source`);
  }
  if (result.failed.length) {
    throw new Error(`database filter ${label} returned rows outside predicate: ${JSON.stringify(result.failed)}`);
  }
  console.log(JSON.stringify({
    databaseFilter: label,
    engine: result.engine,
    elapsedMs: Math.round(result.elapsed),
    rows: result.rowCount,
    total: result.total
  }));
}

async function mutateDatabaseAction(page, action, payload, maxMs = 2000) {
  const result = await page.evaluate(async ({ action, payload }) => {
    const started = performance.now();
    const response = await window.desktopAPI.mutateDatabase({
      action,
      payload,
      meta: { baseRevision: Number(state.data.__revision || 0) }
    });
    if (response?.revision !== undefined) state.data.__revision = response.revision;
    return { elapsed: performance.now() - started, response };
  }, { action, payload });
  if (result.elapsed > maxMs) performanceFailures.push(`database mutation ${action} exceeded ${maxMs}ms: ${Math.round(result.elapsed)}ms`);
  console.log(JSON.stringify({ databaseMutation: action, elapsedMs: Math.round(result.elapsed) }));
  return result.response;
}

if (seedWorker) prepareStressFixture().catch(error => { console.error(error.stack); process.exitCode = 1; });
else (async () => {
  const pageErrors = [];
  await prepareStressFixture();
  const app = await electron.launch({
    executablePath: electronPath,
    args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${testChromeUserData}`, cwd],
    cwd,
    env: { ...process.env, BUSINESS_MANAGER_USER_DATA: testUserData, BUSINESS_MANAGER_DISABLE_GPU: "1", BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1" }
  });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("dialog", async (dialog) => dialog.accept().catch(() => {}));
    await ensureLoggedIn(page);
    console.log(JSON.stringify({ stressStage: 'seed-reloaded', orders: STRESS_ORDER_COUNT, finishedAt: new Date().toISOString() }));
    const authoritativeRead = await app.evaluate(async (_electron, {project,orderCount}) => {
      const require = process.getBuiltinModule("module").createRequire(`${project}/package.json`);
      const store = require(require("path").join(project,"src/store"));
      const elapsed=[];
      for (let index=0;index<2;index++) {
        const started=performance.now();
        const loaded=await store.loadState();
        elapsed.push(Math.round(performance.now()-started));
        if (loaded.orders.length!==orderCount) throw new Error("Authoritative reload lost stress orders.");
        if (elapsed[index]>20000) throw new Error(`Authoritative reload exceeded 20 seconds: ${elapsed[index]}ms`);
      }
      return {orders:orderCount,firstReadMs:elapsed[0],repeatReadMs:elapsed[1],engine:store.databaseEngineStatus().active};
    }, {project:cwd,orderCount:STRESS_ORDER_COUNT});
    console.log(JSON.stringify({authoritativeRead}));
    const baseline = await page.evaluate(async () => {
      const listTotal = async (module, options = {}) => {
        const payload = await window.desktopAPI.queryDatabaseList({ module, page: 1, pageSize: 1, ...options });
        return Number(payload.total || 0);
      };
      const financialOrders = await listTotal("orderManage");
      const pendingOrders = await listTotal("orderMoney");
      return {
        customers: await listTotal("customerManage"),
        salesReps: state.data.salesReps.length,
        goods: await listTotal("goodsMaintain"),
        orders: financialOrders + pendingOrders,
        inventoryMoves: await listTotal("inventoryMaintain"),
        stockHistory: await listTotal("stockHistory"),
        goodsPriceHistory: await listTotal("goodsPriceHistory"),
        financialOrders,
        pendingOrders
      };
    });
    const expectedPendingOrders = Math.ceil(STRESS_ORDER_COUNT / 5);
    const expectedFinancialOrders = STRESS_ORDER_COUNT - expectedPendingOrders;
    if (baseline.orders !== STRESS_ORDER_COUNT || baseline.goods !== 960 || baseline.customers !== 120 || baseline.inventoryMoves !== 600 || baseline.stockHistory !== 600 || baseline.goodsPriceHistory !== 240) {
      throw new Error(`Stress data seed mismatch: ${JSON.stringify(baseline)}`);
    }
    if (baseline.financialOrders !== expectedFinancialOrders || baseline.pendingOrders !== expectedPendingOrders) {
      throw new Error(`Stress financial/pending order split mismatch: ${JSON.stringify(baseline)}`);
    }
    console.log(JSON.stringify({ stressBaseline: baseline }));

    const writeOrder = await mutateDatabaseAction(page, "desktop-order-create", {
      customer: "Stress Customer 001",
      salesRep: "Stress Sales 1",
      items: [{ goodsId: 1, quantity: 1 }],
      remark: "20万订单写入验收"
    });
    const writeOrderNo = writeOrder?.result?.orderNo;
    if (!writeOrderNo) throw new Error("Stress write test did not create an order number.");
    const writeOrderAmount = Number(writeOrder?.result?.order?.payableAmount || 0);
    await mutateDatabaseAction(page, "desktop-order-save", {
      id: writeOrder.result.order.id,
      orderNo: writeOrderNo,
      customer: writeOrder.result.order.customer,
      salesRep: writeOrder.result.order.salesRep,
      items: writeOrder.result.order.items,
      remark: "20万订单编辑写入验收"
    });
    const paymentWrite = await mutateDatabaseAction(page, "order-payment", { orderNo: writeOrderNo, cashAmount: writeOrderAmount, method: "转账" });
    const currentCommissionPeriod = String(
      paymentWrite?.result?.paymentRecord?.commissionPeriod
      || paymentWrite?.result?.paymentRecord?.time
      || ""
    ).slice(0, 7);
    if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(currentCommissionPeriod)
        || Number(paymentWrite?.result?.commission?.calculation?.amount || 0) <= 0
        || Number(paymentWrite?.result?.commissionLedgerId || 0) <= 0) {
      throw new Error(`Stress write test did not create a current-period commission ledger event: ${JSON.stringify({
        currentCommissionPeriod,
        commissionAmount: paymentWrite?.result?.commission?.calculation?.amount,
        commissionLedgerId: paymentWrite?.result?.commissionLedgerId
      })}`);
    }
    const commissionCold = await commissionStatsSnapshot(page, currentCommissionPeriod, false);
    const commissionHotPage = await commissionStatsSnapshot(page, currentCommissionPeriod, true);
    if (!commissionCold.row || !commissionHotPage.row || commissionCold.source !== "sqlite" || commissionHotPage.source !== "sqlite") {
      throw new Error(`Commission cache baseline is missing the target customer: ${JSON.stringify({ commissionCold, commissionHotPage })}`);
    }
    if (commissionHotPage.row.earnedAmount !== commissionCold.row.earnedAmount) {
      throw new Error(`Commission hot-cache page differs from the cold query: ${JSON.stringify({ commissionCold, commissionHotPage })}`);
    }
    const nextCommissionPeriod = nextNaturalMonth(currentCommissionPeriod);
    const nextCommissionCold = await commissionStatsSnapshot(page, nextCommissionPeriod, false);
    const nextCommissionHot = await commissionStatsSnapshot(page, nextCommissionPeriod, true);
    if (nextCommissionCold.source !== "sqlite" || nextCommissionHot.source !== "sqlite"
        || Number(nextCommissionCold.row?.earnedAmount || 0) !== Number(nextCommissionHot.row?.earnedAmount || 0)) {
      throw new Error(`Commission next-period cache baseline is inconsistent: ${JSON.stringify({ nextCommissionCold, nextCommissionHot })}`);
    }
    const cacheWriteOrder = await mutateDatabaseAction(page, "desktop-order-create", {
      customer: "Stress Customer 001",
      salesRep: "Stress Sales 1",
      items: [{ goodsId: 1, quantity: 1 }],
      remark: "佣金统计缓存失效验收"
    });
    const cacheWriteOrderNo = cacheWriteOrder?.result?.orderNo;
    const cacheWriteAmount = Number(cacheWriteOrder?.result?.order?.payableAmount || 0);
    if (!cacheWriteOrderNo || cacheWriteAmount <= 0) throw new Error("Commission cache invalidation order was not created.");
    const cachePaymentWrite = await mutateDatabaseAction(page, "order-payment", { orderNo: cacheWriteOrderNo, cashAmount: cacheWriteAmount, method: "转账" });
    const cacheWritePeriod = String(cachePaymentWrite?.result?.paymentRecord?.commissionPeriod || cachePaymentWrite?.result?.paymentRecord?.time || "").slice(0, 7);
    const cacheWriteCommission = Number(cachePaymentWrite?.result?.commission?.calculation?.amount || 0);
    if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(cacheWritePeriod) || cacheWriteCommission <= 0
        || Number(cachePaymentWrite?.result?.commissionLedgerId || 0) <= 0) {
      throw new Error("Commission cache write did not create a valid commission ledger event.");
    }
    if (cacheWritePeriod !== currentCommissionPeriod && cacheWritePeriod !== nextCommissionPeriod) {
      throw new Error("Commission cache test crossed more than one business month.");
    }
    const commissionWriteBaseline = cacheWritePeriod === currentCommissionPeriod ? commissionHotPage : nextCommissionHot;
    const commissionBeforeWrite = Number(commissionWriteBaseline.row?.earnedAmount || 0);
    const commissionAfterWrite = await commissionStatsSnapshot(page, cacheWritePeriod, true);
    if (!commissionAfterWrite.row || commissionAfterWrite.source !== "sqlite"
        || commissionAfterWrite.row.earnedAmount !== commissionBeforeWrite + cacheWriteCommission) {
      throw new Error(`Commission statistics cache remained stale after a successful write: ${JSON.stringify({ commissionCold, commissionHotPage, commissionAfterWrite })}`);
    }
    let previousPeriodAfter;
    if (cacheWritePeriod !== currentCommissionPeriod) {
      previousPeriodAfter = await commissionStatsSnapshot(page, currentCommissionPeriod, true);
      if (previousPeriodAfter.source !== "sqlite" || !previousPeriodAfter.row
          || previousPeriodAfter.row.earnedAmount !== commissionHotPage.row.earnedAmount) {
        throw new Error("The previous commission period changed after a following-month payment.");
      }
    }
    console.log(JSON.stringify({
      commissionCache: "cold-hot-write-invalidate",
      period: currentCommissionPeriod,
      paymentPeriod: cacheWritePeriod,
      before: commissionBeforeWrite,
      after: commissionAfterWrite.row.earnedAmount,
      previousPeriodAfter: previousPeriodAfter?.row?.earnedAmount,
      coldMs: Math.round(commissionCold.elapsed),
      hotPageMs: Math.round(commissionHotPage.elapsed),
      refreshedMs: Math.round(commissionAfterWrite.elapsed)
    }));
    await mutateDatabaseAction(page, "desktop-order-delete", { orderNo: writeOrderNo, reason: "压力测试删除" });
    await mutateDatabaseAction(page, "desktop-order-restore", { orderNo: writeOrderNo, reason: "压力测试恢复" });
    const returnWrite = await mutateDatabaseAction(page, "desktop-return-save", {
      customer: "Stress Customer 001",
      salesRep: "Stress Sales 1",
      priceOverrideReason: "压力测试无原单退货及合法撤销",
      items: [{ goodsId: 1, quantity: 1, manualUnitPrice: 8000, currentUnitPrice: 8000 }]
    });
    const returnNo = returnWrite?.result?.returnNo;
    if (!returnNo) throw new Error("Stress write test did not create a return number.");
    await mutateDatabaseAction(page, "desktop-return-delete", { returnNo });
    const inventoryWrite = await mutateDatabaseAction(page, "desktop-inventory-save", {
      asDraft: true,
      isRestock: true,
      owner: "admin",
      remark: "20万订单库存草稿验收",
      items: [{ goodsId: 1, itemName: "Stress", quantity: 1, boxNo: "" }]
    });
    const inventoryOrderNo = inventoryWrite?.result?.orderNo;
    if (!inventoryOrderNo) throw new Error("Stress write test did not create an inventory draft number.");
    await mutateDatabaseAction(page, "desktop-inventory-delete", { orderNo: inventoryOrderNo });

    await queryDatabaseModule(page, "list", { module: "orderManage", page: 1, pageSize: 30 });
    await queryDatabaseModule(page, "list", { module: "arrearsOrder", page: 1, pageSize: 30 });
    await queryDatabaseModule(page, "list", { module: "orderItemDetails", page: 1, pageSize: 30, filters: { month: "2026-06", name: "Stress" } });
    await queryDatabaseModule(page, "list", { module: "paymentFlowDetails", page: 1, pageSize: 30, filters: { month: "2026-06" } });
    await queryDatabaseModule(page, "list", { module: "commissionLedger", page: 1, pageSize: 30, filters: { exactCustomer: "Stress Customer 001", period: currentCommissionPeriod } });
    // Mobile list modules require an actor created by the HTTPS server. Their scoped
    // query paths are covered by mobile regression tests, not renderer-forged actors.
    await queryDatabaseModule(page, "list", { module: "goodsMaintain", page: 1, pageSize: 30 });
    await queryDatabaseModule(page, "list", { module: "inventoryMaintain", page: 1, pageSize: 30, filters: { month: "2026-06", inventoryStatus: "草稿" } });
    await queryDatabaseModule(page, "list", { module: "stockHistory", page: 1, pageSize: 30, filters: { month: "2026-06" } });
    await queryDatabaseModule(page, "list", { module: "goodsPriceHistory", page: 1, pageSize: 30, filters: { month: "2026-06" } });
    await queryDatabaseModule(page, "list", { module: "inventoryMoveDetails", page: 1, pageSize: 30, filters: { month: "2026-06", name: "Stress" } });
    await queryDatabaseModule(page, "list", { module: "sampleRegister", page: 1, pageSize: 30, filters: { month: "2026-06", customer: "Stress Customer" } });
    await queryDatabaseModule(page, "list", { module: "sampleItemDetails", page: 1, pageSize: 30, filters: { month: "2026-06", name: "Stress" } });
    await queryDatabaseModule(page, "list", { module: "customerManage", page: 1, pageSize: 30 });
    await queryDatabaseModule(page, "list", { module: "salesRepManage", page: 1, pageSize: 30 });
    await queryDatabaseModule(page, "list", { module: "dictManage", page: 1, pageSize: 30 });
    await queryDatabaseModule(page, "list", { module: "orderManage", suggest: true, suggestionFields: ["orderNo", "customer"], keyword: "STRESS", pageSize: 50 }, 2000);
    await queryDatabaseModule(page, "list", { module: "goodsManage", suggest: true, suggestionFields: ["name", "color", "size"], keyword: "Stress", pageSize: 50 });
    await queryDatabaseModule(page, "list", { module: "inventoryMaintain", suggest: true, suggestionFields: ["orderNo", "owner"], keyword: "INV-STRESS", pageSize: 50 });
    await assertDatabaseListFilter(page, "orderManage hasArrears 是", { module: "orderManage", page: 1, pageSize: 30, filters: { hasArrears: "是" } }, "arrearsPositive");
    await assertDatabaseListFilter(page, "orderManage hasArrears 否", { module: "orderManage", page: 1, pageSize: 30, filters: { hasArrears: "否" } }, "arrearsCleared");
    await assertDatabaseListFilter(page, "goodsManage stockWarn 是", { module: "goodsManage", page: 1, pageSize: 30, filters: { stockWarn: "是" } }, "stockWarn");
    await assertDatabaseListFilter(page, "goodsManage promoted 否", { module: "goodsManage", page: 1, pageSize: 30, filters: { promoted: "否" } }, "notPromoted");
    await assertDatabaseListFilter(page, "inventoryMaintain month 2026-06", { module: "inventoryMaintain", page: 1, pageSize: 30, filters: { month: "2026-06" } }, "juneDate");
    await assertDatabaseListFilter(page, "stockHistory categoryIds 2", { module: "stockHistory", page: 1, pageSize: 30, filters: { categoryIds: "2" } }, "categoryTwo");
    await assertDatabaseListFilter(page, "goodsPriceHistory categoryIds 2", { module: "goodsPriceHistory", page: 1, pageSize: 30, filters: { categoryIds: "2" } }, "categoryTwo");
    await queryDatabaseModule(page, "stats", { module: "dailySales" });
    await queryDatabaseModule(page, "stats", { module: "dailySales", page: 1, pageSize: 30 });
    await queryDatabaseModule(page, "stats", { module: "dailySalesItemSummary", filters: { startDate: "2026-06-01", endDate: "2026-06-01" } });
    await queryDatabaseModule(page, "stats", { module: "dailySalesItemSummary", page: 1, pageSize: 30, filters: { startDate: "2026-06-01", endDate: "2026-06-01" } });
    await queryDatabaseModule(page, "stats", { module: "returnSourceQuantitySummary", filters: { exactSourceOrderNo: "STRESS-202606-00002" } });
    await queryDatabaseModule(page, "stats", { module: "customerArrears" });
    await queryDatabaseModule(page, "stats", { module: "customerArrears", page: 1, pageSize: 30 });
    await queryDatabaseModule(page, "stats", { module: "customerArrears", page: 1, pageSize: 30, filters: { salesRep: "Stress Sales 1" } });
    await queryDatabaseModule(page, "stats", { module: "customerAccounts", filters: { mode: "month", period: "2026-06" } });
    await queryDatabaseModule(page, "stats", { module: "customerAccounts", page: 1, pageSize: 30, filters: { mode: "month", period: "2026-06" } });
    await queryDatabaseModule(page, "stats", { module: "customerAccounts", page: 1, pageSize: 30, filters: { mode: "month", period: "2026-06", salesRep: "Stress Sales 1" } });
    await queryDatabaseModule(page, "stats", { module: "commissionStats", filters: { period: currentCommissionPeriod } });
    await queryDatabaseModule(page, "stats", { module: "commissionStats", page: 1, pageSize: 30, filters: { period: currentCommissionPeriod } });
    await queryDatabaseModule(page, "stats", { module: "commissionStats", page: 1, pageSize: 30, filters: { period: currentCommissionPeriod, settlementStatus: "可结算" } });
    await queryDatabaseModule(page, "stats", { module: "salesRepStats", filters: { period: "2026-06" } });
    await queryDatabaseModule(page, "stats", { module: "salesRepStats", page: 1, pageSize: 30, filters: { period: "2026-06" } });
    await queryDatabaseModule(page, "stats", { module: "salesRepStats", page: 1, pageSize: 30, filters: { period: "2026-06", salesRep: "Stress Sales 1" } });
    await queryDatabaseModule(page, "stats", { module: "yearPurchaseRanking", filters: { periodMode: "month", period: "2026-06" } });
    await queryDatabaseModule(page, "stats", { module: "yearPurchaseRanking", page: 1, pageSize: 30, filters: { periodMode: "month", period: "2026-06" } });
    await queryDatabaseModule(page, "stats", { module: "yearPurchaseRanking", page: 1, pageSize: 30, filters: { periodMode: "month", period: "2026-06", salesRep: "Stress Sales 1" } });
    const merchandisingCold = await queryDatabaseModule(page, "stats", { module: "merchandisingStats", filters: { startDate: "2026-06-01", endDate: "2026-06-30" } });
    const merchandisingWarm = await queryDatabaseModule(page, "stats", { module: "merchandisingStats", filters: { startDate: "2026-06-01", endDate: "2026-06-30" } });
    assert.equal(merchandisingCold.rowCount, merchandisingWarm.rowCount);
    console.log(JSON.stringify({ merchandisingTiming: true, coldMs: Math.round(merchandisingCold.elapsed), warmMs: Math.round(merchandisingWarm.elapsed), maxMs: 1000 }));
    await queryDatabaseModule(page, "stats", { module: "merchandisingStats", page: 1, pageSize: 30, filters: { startDate: "2026-06-01", endDate: "2026-06-30" } });
    await queryDatabaseModule(page, "stats", { module: "salesRanking", filters: { periodMode: "month", period: "2026-06", metric: "quantity" } });
    await queryDatabaseModule(page, "stats", { module: "salesRanking", page: 1, pageSize: 30, filters: { periodMode: "month", period: "2026-06", metric: "quantity" } });
    await queryDatabaseModule(page, "stats", { module: "inventoryWarn" });
    await queryDatabaseModule(page, "stats", { module: "inventoryWarn", page: 1, pageSize: 30 });
    await queryDatabaseModule(page, "stats", { module: "inventoryWarn", page: 1, pageSize: 30, filters: { categoryId: 1, color: "NATURE" } });
    await queryDatabaseModule(page, "stats", { module: "inventorySituation" });
    await queryDatabaseModule(page, "stats", { module: "inventorySituation", page: 1, pageSize: 30 });
    await queryDatabaseModule(page, "stats", { module: "inventorySituation", page: 1, pageSize: 30, filters: { categoryId: 1, color: "NATURE" } });

    await renderModule(page, "orderMoney", { maxMs: 9000 });
    await renderModule(page, "arrearsOrder", { maxMs: 9000 });
    const customerArrearsTotal = await page.evaluate(async () => {
      const result = await window.desktopAPI.queryDatabaseStats({ module: "customerArrears", page: 1, pageSize: 30 });
      return Number(result.total || 0);
    });
    await renderModule(page, "customerArrears", { maxMs: 9000 });
    const renderedCustomerArrearsTotal = await page.evaluate(() => {
      const node = document.querySelector(".customer-arrears-card strong");
      return Number(String(node?.textContent || "").replace(/[^0-9.-]/g, ""));
    });
    if (renderedCustomerArrearsTotal !== customerArrearsTotal) {
      throw new Error(`customerArrears summary rendered ${renderedCustomerArrearsTotal}, expected database total ${customerArrearsTotal}`);
    }
    await renderModule(page, "orderManage", {
      filters: { "开始日期": "2026-06-01", "结束日期": "2026-06-30" },
      draft: { "开始日期": "2026-06-01", "结束日期": "2026-06-30" },
      maxMs: 12000
    });
    await renderModule(page, "orderManage", {
      filters: { "开始日期": "2026-06-01", "结束日期": "2026-06-30", "是否欠款": "是" },
      draft: { "开始日期": "2026-06-01", "结束日期": "2026-06-30", "是否欠款": "是" },
      maxMs: 12000,
      minTableRows: 1
    });
    await renderModule(page, "dailySales", {
      filters: { "选择年份": "2026", "选择月份": "06" },
      draft: { "选择年份": "2026", "选择月份": "06" },
      maxMs: 12000
    });
    await renderModule(page, "merchandisingStats", { maxMs: 15000 });
    await renderModule(page, "salesRanking", { maxMs: 12000 });
    await renderModule(page, "customerAccounts", { maxMs: 12000 });
    await renderModule(page, "commissionStats", { maxMs: 12000 });
    await renderModule(page, "salesRepStats", { maxMs: 12000 });
    await renderModule(page, "reportStats", { maxMs: 2000 });
    await renderModule(page, "goodsMaintain", { maxMs: 9000, minTableRows: 30 });
    await renderModule(page, "goodsManage", {
      filters: { "库存报警": "是", "是否宣传": "否" },
      draft: { "库存报警": "是", "是否宣传": "否" },
      maxMs: 9000,
      minTableRows: 1
    });
    await renderModule(page, "inventoryWarn", { maxMs: 9000, minTableRows: 20 });
    await renderModule(page, "inventorySituation", { maxMs: 9000, minTableRows: 20 });
    await renderModule(page, "inventoryMaintain", {
      filters: { "选择月": "2026-06", "请选择": "草稿" },
      draft: { "选择月": "2026-06", "请选择": "草稿" },
      maxMs: 9000
    });
    await renderModule(page, "stockHistory", {
      filters: { "商品名称": "2" },
      draft: { "商品名称": "2" },
      maxMs: 9000,
      minTableRows: 1
    });
    await renderModule(page, "goodsPriceHistory", {
      filters: { "商品名称": "2" },
      draft: { "商品名称": "2" },
      maxMs: 9000,
      minTableRows: 1
    });

    await renderModule(page, "sampleRegister", { maxMs: 9000, minTableRows: 30 });
    await renderModule(page, "salesRepManage", { maxMs: 9000, minTableRows: 12 });
    await renderModule(page, "dictManage", { maxMs: 9000, minTableRows: 1 });

    const maintenancePerformance=await app.evaluate(async(_electron,project)=>{
      const require=process.getBuiltinModule("module").createRequire(`${project}/package.json`);
      const store=require(require("path").join(project,"src/store"));
      const goods=(await store.queryDatabaseList({module:"goodsManage",page:1,pageSize:200})).rows.find(row=>Number(row.stock)>=60);
      const customer=(await store.queryDatabaseList({module:"customerManage",page:1,pageSize:1})).rows[0];
      const representative=(await store.queryDatabaseList({module:"salesRepManage",page:1,pageSize:1})).rows[0];
      if(!goods || !customer || !representative)throw new Error("Missing maintenance stress fixture.");
      const date=require(require("path").join(project,"src/shared/local-time")).localDateStamp();
      const before=await store.previewBusinessNo({prefix:"SO",date});
      const started=performance.now(),numbers=[];
      for(let index=0;index<50;index++) {
        const order=await store.mutateDesktopOrderCreateInDatabase({customer:customer.name,salesRep:customer.salesRep,date,items:[{goodsId:goods.id,quantity:1}],actor:"stress_counter"});
        numbers.push(order.order.orderNo);
      }
      const creationMs=performance.now()-started;
      const after=await store.previewBusinessNo({prefix:"SO",date});
      if(new Set(numbers).size!==50 || after.sequence!==before.sequence+50)throw new Error("Sequential transactions must reserve each business number once.");
      const editStart=performance.now();
      const edit=await store.mutateActionInDatabase("desktop-sales-rep-save",{...representative,phone:"08001230000",commissionRate:representative.commissionRate,actor:"stress_representative"});
      const editMs=performance.now()-editStart;
      const arrays=Object.keys(edit.__statePatch?.arrays || {});
      if(arrays.some(name=>["orders","returns","customers","sampleRecords"].includes(name)))throw new Error("Ordinary staff edits must not return full customer or business history.");
      if(editMs>3000)throw new Error(`Ordinary staff edit exceeded 3 seconds: ${Math.round(editMs)} ms`);
      return {orderCount:50,creationMs:Math.round(creationMs),representativeEditMs:Math.round(editMs),returnedArrays:arrays};
    },cwd);
    console.log(JSON.stringify({maintenancePerformance}));

    if (pageErrors.length) {
      throw new Error(`Unexpected page errors: ${pageErrors.join(" | ")}`);
    }
    if (performanceFailures.length) {
      throw new Error(`Performance thresholds failed: ${performanceFailures.join(" | ")}`);
    }
    console.log("STRESS_TEST_PASS");
  } finally {
    await app.close();
    await cleanupStressData();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
