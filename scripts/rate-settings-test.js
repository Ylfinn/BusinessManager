const fs = require("fs");
const path = require("path");
const { uniqueTestDir, removeDir } = require("./test-paths");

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
const testUserData = uniqueTestDir("tmp-rate-settings-test");
const testChromeUserData = uniqueTestDir("tmp-rate-settings-test-chrome");
removeDir(testUserData);
removeDir(testChromeUserData);

function withTimeout(promise, ms) {
  return Promise.race([
    Promise.resolve(promise).catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, ms))
  ]);
}

async function login(page) {
  await page.evaluate(() => window.desktopAPI?.logout?.()).catch(() => {});
  await page.evaluate(() => localStorage.removeItem("businessManagerCurrentUser"));
  await page.reload();
  await ensureLoggedIn(page);
}

async function ensureLoggedIn(page) {
  if (!(await page.locator("#loginOverlay").count())) return;
  await page.locator("#loginUsername").fill("admin");
  await page.locator("#loginPassword").fill("admin123");
  await page.locator("#loginForm button[type='submit']").click();
  await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 10000 });
}

async function clickMenu(page, text) {
  const responsiveSidebarClosed = await page.evaluate(() => (
    window.matchMedia?.("(max-width: 1099px)")?.matches
      && !document.body.classList.contains("responsive-sidebar-open")
  ));
  if (responsiveSidebarClosed) {
    await page.locator("#sidebarToggle").click({ timeout: 10000 });
    await page.waitForFunction(() => document.body.classList.contains("responsive-sidebar-open"), null, { timeout: 3000 });
  }
  const group = await page.evaluate((menuText) => {
    const modules = window.moduleConfig || [];
    const item = modules.find((module) => module.title === menuText)
      || modules.find((module) => module.title.includes(menuText) || menuText.includes(module.title));
    return item?.group || "";
  }, text);
  if (group) {
    const title = page.locator(".group-title", { hasText: group }).first();
    if (await title.getAttribute("aria-expanded") !== "true") {
      await title.evaluate((node) => node.scrollIntoView({ block: "center", inline: "nearest" }));
      await title.click({ timeout: 10000 });
    }
  }
  const item = page.locator(".menu-item").filter({ hasText: text }).first();
  await item.evaluate((node) => node.scrollIntoView({ block: "center", inline: "nearest" }));
  await item.click({ timeout: 10000 });
  await page.locator("#pageTitle", { hasText: text }).waitFor({ timeout: 10000 }).catch(async () => {
    const title = await page.locator("#pageTitle").innerText();
    if (title !== text) throw new Error(`Expected page ${text}, got ${title}`);
  });
}

function settingInput(page, label) {
  return page.locator("#stats .filter-control").filter({ hasText: label }).locator("input").first();
}

async function waitTableCell(page, rowText, index, expected) {
  try {
    await page.waitForFunction(({ rowText, index, expected }) => {
      const rows = [...document.querySelectorAll("#tableBody tr")];
      const row = rows.find((item) => item.textContent.includes(rowText));
      if (!row) return false;
      const cell = row.querySelectorAll("td")[index];
      return cell && cell.textContent.trim() === expected;
    }, { rowText, index, expected }, { timeout: 10000 });
  } catch (error) {
    const actual = await page.locator("#tableBody tr").evaluateAll((rows, target) => {
      const row = rows.find((item) => item.textContent.includes(target));
      return row ? [...row.querySelectorAll("td")].map((cell) => cell.textContent.trim()) : null;
    }, rowText).catch(() => null);
    throw new Error(`Expected ${rowText} column ${index} to equal ${expected}; actual row=${JSON.stringify(actual)}. ${error.message}`);
  }
}

async function assertDatabaseSalesRate(page, expected) {
  const result = await page.evaluate(() => window.desktopAPI.queryDatabaseStats({
    module: "salesRepStats",
    filters: { period: "2026-06" },
    page: 1,
    pageSize: 20
  }));
  const row = result.rows?.find((item) => item.name === "Rate Sales");
  if (row?.commissionRates?.[0] !== expected) {
    throw new Error(`Historical sales commission rate changed: ${JSON.stringify(row)}`);
  }
}

async function seedRateData(page) {
  const exported = await page.evaluate(() => window.desktopAPI.exportData());
  const backup = JSON.parse(fs.readFileSync(exported.path, "utf8"));
  const data = backup.snapshot.data;
  data.customers = [
    { id: 1, name: "Rate Customer", phone: "", address: "", salesRep: "Rate Sales", returnBalance: 0, commissionBalance: 0 }
  ];
  data.salesReps = [
    { id: 1, name: "Rate Sales", commissionRate: 0.08 }
  ];
  data.goodsCategories = [
    { id: 1, parentId: 0, name: "Rate Category", code: "rate", priority: 1, hide: false, discount: 1, stockWarn: 100, remarks: "" }
  ];
  data.goods = [
    { id: 1, categoryId: 1, name: "Rate Goods", color: "NATURE", size: "30", price: 100000, discount: 1, customerCommissionRate: 0.05, stock: 10, warn: 1, promoted: 0, status: "启用" }
  ];
  data.orders = [
    {
      id: 1,
      orderNo: "RATE-20260601-0001",
      date: "2026-06-01 10:00:00",
      customer: "Rate Customer",
      salesRep: "Rate Sales",
      quantity: 1,
      orderAmount: 100000,
      payableAmount: 80000,
      paidAmount: 80000,
      arrearsAmount: 0,
      status: "已结清",
      items: [{ goodsId: 1, itemName: "Rate Goods", size: "30", color: "NATURE", unitPrice: 100000, quantity: 1, amount: 100000, customerCommissionRate: 0.05 }]
    }
  ];
  data.returns = [];
  data.inventoryMoves = [];
  data.settings.customerCommissionRate = 0.05;
  const baseRevision = await page.evaluate(async () => Number((await window.desktopAPI.getAppState()).__revision || 0));
  const preview = await page.evaluate(({ data: incoming, ai, finance, baseRevision: revision }) => (
    window.desktopAPI.previewImport({
      data: incoming,
      ai,
      finance,
      fileName: "rate-settings-legacy-backup.json",
      baseRevision: revision
    })
  ), { data, ai: backup.snapshot.ai, baseRevision });
  if (!preview?.canCommit) {
    throw new Error(`历史费率测试数据导入预览失败：${JSON.stringify(preview?.report || {})}`);
  }
  await page.evaluate((previewToken) => window.desktopAPI.commitImport({
    previewToken,
    confirmFinanceClear: true
  }), preview.previewToken);
  await page.reload();
  await ensureLoggedIn(page);
}

(async () => {
  const app = await electron.launch({
    executablePath: electronPath,
    args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${testChromeUserData}`, cwd],
    cwd,
    env: {
      ...process.env,
      BUSINESS_MANAGER_USER_DATA: testUserData,
      BUSINESS_MANAGER_EXPORT_DIR: testUserData,
      BUSINESS_MANAGER_DISABLE_GPU: "1",
      BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1"
    }
  });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(10000);
    page.on("dialog", async (dialog) => dialog.accept().catch(() => {}));
    await login(page);
    await seedRateData(page);

    await clickMenu(page, "客户佣金统计");
    if (await settingInput(page, "佣金比例").count()) throw new Error("客户佣金统计不应直接显示可编辑佣金比例设置");
    await page.locator("#stats .commission-summary-cell", { hasText: "已赚取 / 当单抵扣" }).waitFor({ timeout: 10000 });
    if (await page.locator("th", { hasText: "佣金1" }).count()) throw new Error("佣金统计 should not show 佣金1");
    if (await page.locator("th", { hasText: "佣金2" }).count()) throw new Error("佣金统计 should not show 佣金2");
    await page.locator("th", { hasText: /^佣金$/ }).waitFor({ timeout: 10000 });
    await waitTableCell(page, "Rate Customer", 9, "₦ 4,000");

    const financialRulesVisibility = await page.evaluate(() => ({
      hidden: Boolean(state.modules.find((item) => item.id === "financialRules")?.hidden),
      allowed: allowedModules().some((item) => item.id === "financialRules"),
      menuVisible: [...document.querySelectorAll(".menu-item")].some((item) => item.textContent.trim() === "财务规则设置")
    }));
    if (!financialRulesVisibility.hidden || financialRulesVisibility.allowed || financialRulesVisibility.menuVisible) {
      throw new Error(`财务规则设置 should be hidden while historical rates remain compatible: ${JSON.stringify(financialRulesVisibility)}`);
    }

    await clickMenu(page, "商品维护");
    await page.locator("#tableHead th", { hasText: "客户佣金" }).waitFor({ timeout: 10000 });
    const goodsRow = page.locator("#tableBody tr[data-record-id='1']");
    await goodsRow.getByText("5%", { exact: true }).waitFor({ timeout: 10000 });
    await goodsRow.getByRole("button", { name: "编辑", exact: true }).click();
    const goodsCommissionInput = page.locator("#modalBody input[data-key='customerCommissionPercent']");
    if (await goodsCommissionInput.inputValue() !== "5") throw new Error("商品编辑应显示当前客户佣金比例 5%");
    await goodsCommissionInput.fill("3");
    await page.locator("#modalSave").click();
    await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
    await goodsRow.getByText("3%", { exact: true }).waitFor({ timeout: 10000 });

    const savedGoodsRate = await page.evaluate(async () => {
      const data = await window.desktopAPI.getAppState();
      const goods = data.goods.find((item) => Number(item.id) === 1);
      const audit = data.auditLog.find((item) => item.action === "商品编辑" && Number(item.entityId) === 1);
      return {
        goodsRate: Number(goods?.customerCommissionRate),
        legacyRate: Number(data.settings?.customerCommissionRate),
        auditBeforeRate: Number(JSON.parse(audit?.beforeJson || "{}").customerCommissionRate),
        auditAfterRate: Number(JSON.parse(audit?.afterJson || "{}").customerCommissionRate)
      };
    });
    if (Math.abs(savedGoodsRate.goodsRate - 0.03) > 0.000001) throw new Error(`Expected saved goods rate 0.03, got ${JSON.stringify(savedGoodsRate)}`);
    if (Math.abs(savedGoodsRate.legacyRate - 0.05) > 0.000001) throw new Error(`Goods edit must not change legacy global rate: ${JSON.stringify(savedGoodsRate)}`);
    if (Math.abs(savedGoodsRate.auditBeforeRate - 0.05) > 0.000001 || Math.abs(savedGoodsRate.auditAfterRate - 0.03) > 0.000001) {
      throw new Error(`Goods commission audit should keep before/after rates: ${JSON.stringify(savedGoodsRate)}`);
    }

    await clickMenu(page, "客户佣金统计");
    await page.locator("#stats .commission-summary-cell", { hasText: "已赚取 / 当单抵扣" }).waitFor({ timeout: 10000 });
    await waitTableCell(page, "Rate Customer", 9, "₦ 4,000");

    await clickMenu(page, "提成统计");
    if (await settingInput(page, "提成比例").count()) throw new Error("销售提成统计不应再显示全局提成比例设置");
    await assertDatabaseSalesRate(page, 0.08);
    await waitTableCell(page, "Rate Sales", 3, "8%");
    await waitTableCell(page, "Rate Sales", 14, "₦ 6,400");
    await page.evaluate(async () => {
      const data = await window.desktopAPI.getAppState();
      const salesRep = data.salesReps.find((item) => item.name === "Rate Sales");
      if (!salesRep) throw new Error("Missing Rate Sales before rate update");
      await window.desktopAPI.mutateDatabase({
        action: "desktop-sales-rep-save",
        payload: { ...salesRep, commissionRate: 0.1, actor: "admin", moduleId: "salesRepManage" },
        meta: { baseRevision: Number(data.__revision || 0) }
      });
    });
    await page.reload();
    await ensureLoggedIn(page);
    await clickMenu(page, "提成统计");
    if (await settingInput(page, "提成比例").count()) throw new Error("销售提成统计刷新后不应显示全局提成比例设置");
    await assertDatabaseSalesRate(page, 0.08);
    await waitTableCell(page, "Rate Sales", 3, "8%");
    await waitTableCell(page, "Rate Sales", 14, "₦ 6,400");

    console.log("RATE_SETTINGS_TEST_PASS");
  } finally {
    await withTimeout(app.close(), 5000);
    removeDir(testUserData);
    removeDir(testChromeUserData);
  }
})().then(() => {
  process.exit(0);
}).catch((error) => {
  console.error(error);
  process.exit(1);
});
