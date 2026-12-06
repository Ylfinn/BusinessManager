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
const testUserData = uniqueTestDir("tmp-merchandising-format-test");
const testChromeUserData = uniqueTestDir("tmp-merchandising-format-test-chrome");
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

function statControl(page, label) {
  return page.locator("#stats .filter-control").filter({ hasText: label });
}

async function queryMerchandising(page) {
  await page.locator("#stats .merch-period-controls .primary").click();
  await page.waitForFunction(() => {
    const pageNode = document.querySelector('.page');
    return pageNode && pageNode.getAttribute('aria-busy') !== 'true' && !pageNode.classList.contains('database-query-pending');
  });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function merchandisingTable(page) {
  return page.evaluate(() => {
    const headers = [...document.querySelectorAll("#tableHead th")].map((item) => item.textContent.trim());
    const rows = [...document.querySelectorAll("#tableBody tr")].map((row) => {
      return [...row.children].map((cell) => ({
        text: cell.textContent.trim(),
        rowSpan: cell.rowSpan || 1,
        className: cell.className
      }));
    });
    return { headers, rows, bodyText: document.querySelector("#tableBody")?.textContent || "" };
  });
}

async function seedMerchandisingData(page) {
  await page.evaluate(async () => {
    const data = await window.desktopAPI.getAppState();
    data.customers = [{ id: 1, name: "Format Customer", salesRep: "Format Sales", returnBalance: 0, commissionBalance: 0 }];
    data.salesReps = [{ id: 1, name: "Format Sales", commissionRate: 0.003 }];
    data.goodsCategories = [
      { id: 1, parentId: 0, name: "RAREGEN", code: "raregen", priority: 1, hide: false, discount: 1, stockWarn: 100, remarks: "" },
      { id: 2, parentId: 1, name: "STW", code: "stw", priority: 1, hide: false, discount: 1, stockWarn: 100, remarks: "" },
      { id: 3, parentId: 0, name: "旧商品", code: "old", priority: 2, hide: false, discount: 1, stockWarn: 100, remarks: "" }
    ];
    data.goods = [
      { id: 1, categoryId: 2, name: "STW", color: "4", size: "8", price: 100, discount: 1, stock: 10, warn: 1, promoted: 0, status: "启用" },
      { id: 2, categoryId: 2, name: "STW", color: "99J", size: "8", price: 200, discount: 1, stock: 10, warn: 1, promoted: 0, status: "启用" },
      { id: 3, categoryId: 2, name: "STW", color: "NATURE", size: "10", price: 300, discount: 1, stock: 10, warn: 1, promoted: 0, status: "启用" },
      { id: 4, categoryId: 3, name: "Old Wig", color: "NATURE", size: "8", price: 500, discount: 1, stock: 10, warn: 1, promoted: 0, status: "启用" }
    ];
    data.orders = [
      {
        id: 1,
        orderNo: "MERCH-202606-0001",
        date: "2026-06-02 10:00:00",
        customer: "Format Customer",
        salesRep: "Format Sales",
        quantity: 13,
        orderAmount: 1600,
        payableAmount: 1600,
        paidAmount: 1600,
        arrearsAmount: 0,
        status: "已结清",
        items: [
          { goodsId: 2, itemName: "STW", size: "8", color: "99J", unitPrice: 200, quantity: 3, amount: 600 },
          { goodsId: 1, itemName: "STW", size: "8", color: "4", unitPrice: 100, quantity: 10, amount: 1000 }
        ]
      },
      {
        id: 2,
        orderNo: "MERCH-202606-0002",
        date: "2026-06-03 10:00:00",
        customer: "Format Customer",
        salesRep: "Format Sales",
        quantity: 2,
        orderAmount: 600,
        payableAmount: 600,
        paidAmount: 300,
        arrearsAmount: 300,
        status: "待付款",
        items: [
          { goodsId: 3, itemName: "STW", size: "10", color: "NATURE", unitPrice: 300, quantity: 2, amount: 600 }
        ]
      },
      {
        id: 3,
        orderNo: "MERCH-202605-0001",
        date: "2026-05-30 10:00:00",
        customer: "Format Customer",
        salesRep: "Format Sales",
        quantity: 1,
        orderAmount: 500,
        payableAmount: 500,
        paidAmount: 500,
        arrearsAmount: 0,
        status: "已结清",
        items: [
          { goodsId: 4, itemName: "Old Wig", size: "8", color: "NATURE", unitPrice: 500, quantity: 1, amount: 500 }
        ]
      }
    ];
    data.returns = [];
    data.sampleRecords = [{
      id: 1,
      sampleNo: "SAM-ORDERING-0001",
      date: "2026-06-04 09:00:00",
      customer: "Format Customer",
      salesRep: "Format Sales",
      owner: "admin",
      quantity: 15,
      stockDeducted: false,
      items: [
        { goodsId: 2, itemName: "STW", size: "8", color: "99J", unitPrice: 200, quantity: 3 },
        { goodsId: 1, itemName: "STW", size: "8", color: "4", unitPrice: 100, quantity: 10 },
        { goodsId: 3, itemName: "STW", size: "10", color: "NATURE", unitPrice: 300, quantity: 2 }
      ]
    }];
    data.inventoryMoves = [{
      id: 1,
      orderNo: "INV-ORDERING-0001",
      date: "2026-06-04 10:00:00",
      type: "进货",
      status: "已提交",
      owner: "admin",
      quantity: 15,
      items: [
        { goodsId: 2, itemName: "STW", size: "8", color: "99J", quantity: 3 },
        { goodsId: 1, itemName: "STW", size: "8", color: "4", quantity: 10 },
        { goodsId: 3, itemName: "STW", size: "10", color: "NATURE", quantity: 2 }
      ]
    }];
    await window.desktopAPI.saveAppState(data, { action: "test-fixture-import", baseRevision: Number(data.__revision || 0) });
  });
  await page.reload();
  await ensureLoggedIn(page);
}

(async () => {
  const app = await electron.launch({
    executablePath: electronPath,
    args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${testChromeUserData}`, cwd],
    cwd,
    env: { ...process.env, BUSINESS_MANAGER_USER_DATA: testUserData, BUSINESS_MANAGER_DISABLE_GPU: "1", BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1" }
  });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(10000);
    page.on("dialog", async (dialog) => dialog.accept().catch(() => {}));
    await login(page);
    await seedMerchandisingData(page);
    await clickMenu(page, "商品销售情况统计");
    await statControl(page, "统计方式").locator("select").selectOption({ label: "按月" });
    await queryMerchandising(page);
    await page.locator("#stats .month-picker-trigger", { hasText: "2026年06月" }).waitFor({ timeout: 10000 });
    await page.getByText("商品销售情况列表", { exact: true }).waitFor({ timeout: 10000 });

    let result = await merchandisingTable(page);

    const expectedHeaders = ["序号", "商品名称", "尺寸", "颜色", "销售总额", "销量", "同尺寸小计"];
    if (JSON.stringify(result.headers) !== JSON.stringify(expectedHeaders)) {
      throw new Error(`Unexpected headers: ${JSON.stringify(result.headers)}`);
    }
    if (result.headers.includes("统计日期") || result.headers.includes("统计月份")) {
      throw new Error("Merchandising table should not show period columns");
    }
    if (result.bodyText.includes("Old Wig")) throw new Error("Previous month data should not appear in the selected month");
    if (result.rows.length !== 3) throw new Error(`Expected 3 June detail rows, got ${result.rows.length}`);

    const first = result.rows[0].map((cell) => cell.text);
    const second = result.rows[1].map((cell) => cell.text);
    const third = result.rows[2].map((cell) => cell.text);
    if (JSON.stringify(first) !== JSON.stringify(["1", "STW", "10", "NATURE", "₦ 600", "2", "2"])) {
      throw new Error(`Unexpected first row: ${JSON.stringify(first)}`);
    }
    if (JSON.stringify(second) !== JSON.stringify(["2", "STW", "8", "4", "₦ 1,000", "10", "13"])) {
      throw new Error(`Unexpected second row: ${JSON.stringify(second)}`);
    }
    if (JSON.stringify(third) !== JSON.stringify(["3", "STW", "8", "99J", "₦ 600", "3", "13"])) {
      throw new Error(`Unexpected third row: ${JSON.stringify(third)}`);
    }
    if (result.rows.some((row) => row.some((cell) => cell.rowSpan > 1))) {
      throw new Error("Color-first ordering must not merge non-contiguous size subtotal cells");
    }

    const ordering = await page.evaluate(async () => {
      const [inventorySituation, orderItems, sampleItems, inventoryItems] = await Promise.all([
        window.desktopAPI.queryDatabaseStats({ module: "inventorySituation", filters: {}, page: 1, pageSize: 30 }),
        window.desktopAPI.queryDatabaseList({ module: "orderItemDetails", filters: { orderNos: ["MERCH-202606-0001"] }, page: 1, pageSize: 30 }),
        window.desktopAPI.queryDatabaseList({ module: "sampleItemDetails", filters: { sampleNo: "SAM-ORDERING-0001" }, page: 1, pageSize: 30 }),
        window.desktopAPI.queryDatabaseList({ module: "inventoryMoveDetails", filters: { orderNo: "INV-ORDERING-0001" }, page: 1, pageSize: 30 })
      ]);
      const compact = (rows) => (rows || []).map((row) => `${row.itemName || row.name}|${row.size}|${row.color || ""}`);
      return {
        inventorySituation: compact(inventorySituation.rows),
        orderItems: compact(orderItems.rows),
        sampleItems: compact(sampleItems.rows),
        inventoryItems: compact(inventoryItems.rows)
      };
    });
    if (ordering.inventorySituation.slice(0, 2).join(",") !== "RAREGEN STW|10|,RAREGEN STW|8|") {
      throw new Error(`Inventory situation did not follow category/color/size priority: ${JSON.stringify(ordering.inventorySituation)}`);
    }
    const expectedLineOrder = ["STW|10|NATURE", "STW|8|4", "STW|8|99J"];
    if (JSON.stringify(ordering.sampleItems) !== JSON.stringify(expectedLineOrder)) {
      throw new Error(`sampleItems did not use canonical goods ordering: ${JSON.stringify(ordering.sampleItems)}`);
    }
    const expectedInventoryEntryOrder = ["STW|8|99J", "STW|8|4", "STW|10|NATURE"];
    if (JSON.stringify(ordering.inventoryItems) !== JSON.stringify(expectedInventoryEntryOrder)) {
      throw new Error(`inventoryItems did not preserve user entry order: ${JSON.stringify(ordering.inventoryItems)}`);
    }
    if (JSON.stringify(ordering.orderItems) !== JSON.stringify(expectedLineOrder.slice(1))) {
      throw new Error(`Order item report did not use canonical goods ordering: ${JSON.stringify(ordering.orderItems)}`);
    }

    await statControl(page, "统计方式").locator("select").selectOption({ label: "按年" });
    await queryMerchandising(page);
    result = await merchandisingTable(page);
    if (!result.bodyText.includes("Old Wig")) throw new Error("Year mode should include previous month data in the same year");

    await statControl(page, "统计方式").locator("select").selectOption({ label: "按周" });
    await statControl(page, "统计周").locator("input").fill("2026-W23");
    await queryMerchandising(page);
    result = await merchandisingTable(page);
    if (result.bodyText.includes("Old Wig")) throw new Error("Week mode should not include data outside the selected week");
    if (!result.rows.some(cells => cells[1]?.text === "STW")) throw new Error("Week mode should include the selected week's saved product name");

    await statControl(page, "统计方式").locator("select").selectOption({ label: "自定义" });
    const rangeTrigger = page.locator("#stats .date-range-trigger").first();
    await rangeTrigger.click();
    await page.locator('.date-range-popover:not(.hidden) .calendar-day[data-date="2026-06-03"]').first().click();
    await page.locator('.date-range-popover:not(.hidden) .calendar-day[data-date="2026-06-03"]').first().click();
    await queryMerchandising(page);
    result = await merchandisingTable(page);
    if (result.rows.length !== 1) throw new Error(`Custom date range should show one row, got ${result.rows.length}`);
    const customRow = result.rows[0].map((cell) => cell.text);
    if (JSON.stringify(customRow) !== JSON.stringify(["1", "STW", "10", "NATURE", "₦ 600", "2", "2"])) {
      throw new Error(`Unexpected custom range row: ${JSON.stringify(customRow)}`);
    }

    await clickMenu(page, "库存维护");
    await page.locator("#tableBody button", { hasText: "详情" }).first().click();
    await page.locator(".inventory-move-summary").waitFor({ timeout: 10000 });
    const inventoryDetailLayout = await page.evaluate(() => {
      const summary = document.querySelector(".inventory-move-summary");
      const table = document.querySelector(".inventory-move-detail-table-wrap");
      const summaryRect = summary.getBoundingClientRect();
      const tableRect = table.getBoundingClientRect();
      return {
        columns: getComputedStyle(summary).gridTemplateColumns.split(/\s+/).filter(Boolean).length,
        summaryBottom: summaryRect.bottom,
        tableTop: tableRect.top,
        cellBackgrounds: [...summary.children].map((cell) => getComputedStyle(cell).backgroundColor)
      };
    });
    if (inventoryDetailLayout.columns !== 4) {
      throw new Error(`Inventory detail summary should use four clean columns, got ${inventoryDetailLayout.columns}`);
    }
    if (inventoryDetailLayout.tableTop < inventoryDetailLayout.summaryBottom + 8) {
      throw new Error("Inventory detail summary overlaps the goods table");
    }
    if (inventoryDetailLayout.cellBackgrounds.some((color) => color !== "rgba(0, 0, 0, 0)")) {
      throw new Error(`Inventory detail summary cells should not use striped backgrounds: ${JSON.stringify(inventoryDetailLayout.cellBackgrounds)}`);
    }

    console.log("MERCHANDISING_FORMAT_TEST_PASS");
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
