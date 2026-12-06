const path = require("path");
const { uniqueTestDir, removeDir, finalizeTestResources, closeTestApplication } = require("./test-paths");
const resourceDiagnostics = {};

function requireFromVendor(name) {
  try { return require(name); } catch (_error) {
    return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name));
  }
}

function assert(condition, message, detail = null) {
  if (!condition) throw new Error(`${message}${detail ? `\n${JSON.stringify(detail, null, 2)}` : ""}`);
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const { businessDate } = require("../src/shared/customer-commission");
const cwd = process.cwd();
const userData = uniqueTestDir("test-customer-commission-concurrency");
const chromeData = uniqueTestDir("test-customer-commission-concurrency-chrome");
removeDir(userData);
removeDir(chromeData);

async function mutate(page, action, payload, revision = null) {
  return page.evaluate(async ({ action, payload, revision }) => {
    const baseRevision = revision === null
      ? Number((await window.desktopAPI.getAppState()).__revision || 0)
      : Number(revision);
    return window.desktopAPI.mutateDatabase({ action, payload, meta: { baseRevision } });
  }, { action, payload, revision });
}

(async () => {
  const app = await electron.launch({
    executablePath: electronPath,
    args: [
      "--disable-gpu",
      "--disable-gpu-sandbox",
      "--disable-gpu-compositing",
      "--in-process-gpu",
      `--user-data-dir=${chromeData}`,
      cwd
    ],
    cwd,
    env: {
      ...process.env,
      BUSINESS_MANAGER_USER_DATA: userData,
      BUSINESS_MANAGER_DISABLE_GPU: "1",
      BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1",
      BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: "1"
    }
  });
  const mainProcess = app.process();
  let primaryError, primaryFailed = false;
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    // Finish the real login/bootstrap before starting the payment race. An IPC
    // object existing does not mean the initial ledger generation is loaded.
    await page.locator('#loginForm').waitFor({ state: 'visible' });
    await page.locator('#loginUsername').fill('admin');
    await page.locator('#loginPassword').fill('admin123');
    await page.locator('#loginForm button[type="submit"]').click();
    await page.waitForFunction(() => state.currentUser?.username === 'admin' && Boolean(state.data?.settings?.ledgerGeneration));
    const [catalog, representatives] = await page.evaluate(() => Promise.all([
      desktopAPI.queryDatabaseList({ module: 'goodsMaintain', page: 1, pageSize: 1 }),
      desktopAPI.queryDatabaseList({ module: 'salesRepManage', page: 1, pageSize: 1 })
    ]));
    const goods = catalog.rows[0];
    const salesRep = representatives.rows[0]?.name;
    assert(goods, "并发测试必须包含商品夹具");
    assert(salesRep, '并发测试必须包含持久化销售代表');
    await mutate(page, "desktop-goods-save", {
      ...goods,
      originalPrice: 1_000_000,
      price: 1_000_000,
      discount: 1,
      stock: Math.max(100, Number(goods.stock || 0)),
      actor: "commission_concurrency"
    });
    await mutate(page, "desktop-customer-save", {
      name: "原生并发佣金客户",
      phone: "08000000000",
      address: "Native SQLite concurrency test",
      salesRep,
      actor: "commission_concurrency"
    });
    const customers = await page.evaluate(() => desktopAPI.queryDatabaseList({
      module: 'customerManage', page: 1, pageSize: 10, filters: { search: '原生并发佣金客户' }
    }));
    const customer = customers.rows.find((row) => row.name === "原生并发佣金客户");
    assert(customer, "并发测试客户必须成功创建");

    const draft = await mutate(page, "desktop-commission-rule-save", {
      name: "原生并发 5%",
      type: "order_tier",
      currencyCode: "NGN",
      basis: "actual_payment",
      tierAlgorithm: "volume",
      fulfillmentType: "monthly",
      tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 5 }]
    });
    const versionId = Number(draft.result?.versionId || 0);
    assert(versionId > 0, "并发测试佣金规则必须成功创建", draft);
    const today = businessDate(new Date(), "Africa/Lagos");
    await mutate(page, "desktop-commission-rule-activate", {
      versionId,
      effectiveFrom: today,
      reason: "原生并发测试启用"
    });
    await mutate(page, "desktop-commission-assignment-save", {
      versionId,
      scopeType: "customer",
      customerId: customer.id,
      effectiveFrom: today,
      reason: "原生并发测试分配"
    });
    const created = await mutate(page, "desktop-order-create", {
      customer: customer.name,
      salesRep,
      items: [{ goodsId: goods.id, quantity: 1 }],
      actor: "commission_concurrency"
    });
    const orderNo = created.result?.orderNo;
    assert(orderNo && Number(created.result?.order?.payableAmount) === 1_000_000,
      "并发测试必须创建应收 100 万的订单", created.result);

    const concurrent = await page.evaluate(async ({ orderNo }) => {
      const baseRevision = Number((await window.desktopAPI.getAppState()).__revision || 0);
      const request = () => window.desktopAPI.mutateDatabase({
        action: "order-payment",
        payload: {
          orderNo,
          cashAmount: 600_000,
          method: "转账",
          source: "订单收款",
          collection: false
        },
        meta: { baseRevision }
      });
      const results = await Promise.allSettled([request(), request()]);
      return {
        baseRevision,
        results: results.map((row) => row.status === "fulfilled"
          ? { status: row.status, revision: row.value?.revision }
          : { status: row.status, code: row.reason?.code || "", message: row.reason?.message || String(row.reason) })
      };
    }, { orderNo });
    assert(concurrent.results.filter((row) => row.status === "fulfilled").length === 1,
      "相同版本发起的两个并发 60 万收款只能有一个成功", concurrent);
    assert(concurrent.results.filter((row) => row.status === "rejected").length === 1,
      "另一个并发请求必须被版本检查或剩余应收检查拒绝", concurrent);

    let order = await page.evaluate(async businessNo => (await desktopAPI.queryDatabaseDetail({ module: 'orders', businessNo })).row, orderNo);
    const firstLedger = await page.evaluate((customerId) => window.desktopAPI.queryDatabaseList({
      module: "commissionLedger",
      page: 1,
      pageSize: 20,
      filters: { customerId }
    }), customer.id);
    assert(Number(order?.paidAmount) === 600_000 && order?.paymentRecords?.length === 1,
      "并发竞争后订单只能保存一笔 60 万付款", order);
    assert(firstLedger.rows?.length === 1 && Number(firstLedger.rows[0].earnedAmount) === 30_000,
      "并发竞争后只能保存一条 3 万佣金事件", firstLedger);

    await mutate(page, "order-payment", {
      orderNo,
      cashAmount: 400_000,
      method: "转账",
      source: "订单收款",
      collection: true
    });
    order = await page.evaluate(async businessNo => (await desktopAPI.queryDatabaseDetail({ module: 'orders', businessNo })).row, orderNo);
    const finalLedger = await page.evaluate((customerId) => window.desktopAPI.queryDatabaseList({
      module: "commissionLedger",
      page: 1,
      pageSize: 20,
      filters: { customerId }
    }), customer.id);
    assert(Number(order?.paidAmount) === 1_000_000 && order?.paymentRecords?.length === 2,
      "并发失败后的 40 万合法重试必须准确结清订单", order);
    assert(finalLedger.rows.reduce((sum, row) => sum + Number(row.earnedAmount || 0), 0) === 50_000,
      "并发失败后的合法重试必须把总佣金补足到 5 万且不重复", finalLedger);
    assert(new Set(finalLedger.rows.map((row) => row.eventKey)).size === 2,
      "两笔成功付款必须拥有两个不同的可信佣金事件键", finalLedger.rows);

  } catch (error) {
    primaryError = error;
    primaryFailed = true;
    throw error;
  } finally {
    await finalizeTestResources({ error: primaryError, failed: primaryFailed, diagnostics: resourceDiagnostics,
      close: [() => closeTestApplication(app)]
    });
  }
})().then(() => {
  removeDir(userData);
  removeDir(chromeData);
  console.log("CUSTOMER_COMMISSION_CONCURRENCY_ELECTRON_TEST_PASS");
}).catch((error) => {
  console.error(error?.stack || error);
  for (const closeError of resourceDiagnostics.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exit(1);
});
