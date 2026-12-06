const fs = require("fs");
const path = require("path");
const { uniqueTestDir, removeDir, withTimeout, finalizeTestResources, closeTestApplication } = require("./test-paths");
const { waitForRenderedPage } = require("./test-page-poll");
const { completeFixtureState: completeSqlFixtureState } = require('./fixtures/complete-ui-fixture.cjs');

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
const testUserData = uniqueTestDir("test-user-data-full");
const testChromeUserData = uniqueTestDir("test-user-data-full-chrome");
const artifactDir = uniqueTestDir("test-artifacts-full");
const coverageDirectory = require('./test-evidence-path').validationPath('desktop-functions');
const coverage = { kind: 'desktop-functional-coverage', round: Number(process.env.BUSINESS_MANAGER_REVIEW_ROUND || 0),
  modules: [], functions: [], inventory: [], excluded: [], pageErrors: [], passed: false, manualReview: 'pending' };
fs.mkdirSync(coverageDirectory, { recursive: true });
function saveCoverage() { fs.writeFileSync(path.join(coverageDirectory, 'result.json'), JSON.stringify(coverage, null, 2) + '\n'); }
let fullTestApplication = null;
removeDir(testUserData);
removeDir(testChromeUserData);
removeDir(artifactDir);
fs.mkdirSync(artifactDir, { recursive: true });

async function completeFixtureState(page) {
  return completeSqlFixtureState(fullTestApplication, page, testUserData, '.test-user-data-full-');
}

function localDate(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const TEST_STARTED_LOCAL_DATE = localDate();

function isCurrentTestDate(value) {
  const date = String(value || "").slice(0, 10);
  return date === TEST_STARTED_LOCAL_DATE || date === localDate();
}

const menuItems = [
  "订单创建与收款",
  "订单欠款",
  "客户欠款",
  "退货服务",
  "销售订单明细",
  "每日销售情况统计",
  "商品销售情况统计",
  "客户账目统计",
  "商品销售排行",
  "客户购买排行",
  "佣金统计",
  "提成统计",
  "库存预警",
  "库存情况",
  "库存维护",
  "账户信息",
  "客户基本信息",
  "商品类别维护",
  "商品维护",
  "商品批量维护",
  "用户管理",
  "角色管理",
  "配置管理",
  "颜色管理"
];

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
  const exactItem = page.locator(".menu-item").filter({ hasText: text }).first();
  if (await exactItem.count()) {
    await exactItem.evaluate((node) => node.scrollIntoView({ block: "center", inline: "nearest" }));
    await exactItem.click({ timeout: 10000 });
  } else {
    await page.locator(".menu-item").evaluateAll((items, menuText) => {
      const match = items.find((item) => item.textContent.includes(menuText) || menuText.includes(item.textContent.trim()));
      if (!match) throw new Error(`Missing menu ${menuText}`);
      match.click();
    }, text);
  }
  await page.locator("#pageTitle", { hasText: text }).waitFor({ timeout: 10000 }).catch(async () => {
    const title = await page.locator("#pageTitle").innerText();
    if (title !== text) throw new Error(`Expected page ${text}, got ${title}`);
  });
  await waitForRenderedPage(page, text);
}

async function clickButton(page, text) {
  await page.getByRole("button", { name: text, exact: true }).first().click({ timeout: 10000 });
}

async function saveModal(page) {
  await page.locator("#modalSave").click();
  try {
    await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
  } catch (error) {
    const appDialog = page.locator("#appDialogBackdrop:not(.hidden):not(.motion-layer-pending)");
    if (await appDialog.count()) {
      const message = await appDialog.locator("#appDialogMessage").innerText().catch(() => "");
      await appDialog.locator("#appDialogOk").click();
      await appDialog.waitFor({ state: "hidden", timeout: 10000 }).catch(() => {});
      await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 }).catch(() => {
        throw new Error(`Modal did not close after confirming save. App dialog: ${message}`);
      });
      return;
    }
    throw error;
  }
}

async function confirmInventoryOwner(page, owner = "admin", remark = "") {
  const dialog = page.locator(".inventory-owner-dialog");
  await dialog.waitFor({ timeout: 10000 });
  await dialog.locator(".inventory-owner-select").evaluate((control, preferred) => {
    const option = (control.__smartOptions || []).find((item) => item.value === preferred)
      || (control.__smartOptions || []).find((item) => item.value);
    control.value = option ? option.value : "";
    control.dispatchEvent(new Event("change", { bubbles: true }));
  }, owner);
  await dialog.locator("textarea[data-role='remark']").fill(remark);
  await dialog.getByRole("button", { name: "确定", exact: true }).click();
  await dialog.waitFor({ state: "detached", timeout: 10000 });
}

async function selectContaining(locator, text) {
  await locator.evaluate((select, needle) => {
    const option = [...select.options].find((item) => item.textContent.includes(needle)) || select.options[0];
    select.value = option.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }, text);
}

async function fillModalValues(page, values) {
  await page.evaluate((entries) => {
    for (const [key, value] of Object.entries(entries)) {
      const input = document.querySelector(`#modalBody [data-key='${key}']`);
      if (!input) continue;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }, values);
}

async function assertNoStatCards(page, label) {
  const count = await page.locator("#stats .stat").count();
  if (count) throw new Error(`${label} should not show generic stat cards, got ${count}`);
}

async function assertWideOperationModal(page, selector, label) {
  const metrics = await page.locator(selector).evaluate((modal) => {
    const body = modal.querySelector("#modalBody");
    const rect = modal.getBoundingClientRect();
    return {
      width: rect.width,
      height: rect.height,
      bodyOverflowX: body ? body.scrollWidth - body.clientWidth : 0
    };
  });
  if (metrics.width < 1100 || metrics.height < 620) {
    throw new Error(`${label} modal should use a wide operation layout, got ${Math.round(metrics.width)}x${Math.round(metrics.height)}`);
  }
  if (metrics.bodyOverflowX > 4) {
    throw new Error(`${label} modal should not horizontally overflow on open, overflow=${metrics.bodyOverflowX}`);
  }
}

async function assertInventoryEntryHeadersAligned(page) {
  const alignments = await page.locator(".inventory-entry-table th").evaluateAll((items) => items.map((item) => getComputedStyle(item).textAlign));
  if (alignments[0] !== "center" || alignments[alignments.length - 1] !== "center") {
    throw new Error(`Inventory entry 序号/操作 headers should stay centered, got ${alignments.join(",")}`);
  }
  const middle = alignments.slice(1, -1);
  if (!middle.length || middle.some((item) => item !== "left")) {
    throw new Error(`Inventory entry middle headers should be left aligned, got ${alignments.join(",")}`);
  }
}

async function chooseGoodsCategory(page, ...names) {
  await page.locator("#modalBody .category-cascader-field .category-cascader-trigger").first().click();
  for (const name of names) {
    await page.locator(".category-cascader-option").filter({ hasText: name }).first().click();
  }
}

async function chooseInventoryGoods(row, ...names) {
  const picker = row.locator(".inventory-goods-cascader");
  await picker.locator(".category-cascader-trigger").click();
  for (const name of names) {
    await picker.locator(".category-cascader-option").filter({ hasText: name }).first().click();
  }
}

async function setStatsDateRange(page, startDate, endDate) {
  const trigger = page.locator("#stats .date-range-trigger").first();
  await trigger.click();
  const clickCalendarDate = async (value) => {
    const targetMonth = value.slice(0, 7);
    for (let attempt = 0; attempt < 36; attempt += 1) {
      const day = page.locator(`.date-range-popover:not(.hidden) .calendar-day[data-date="${value}"]`).first();
      if (await day.count()) {
        await day.click();
        return;
      }
      const monthTexts = await page.locator(".date-range-popover:not(.hidden) .calendar-month-head strong").allInnerTexts();
      const months = monthTexts
        .map((text) => {
          const match = text.match(/(\d{4})\s*年\s*(\d{1,2})\s*月/);
          return match ? `${match[1]}-${String(match[2]).padStart(2, "0")}` : "";
        })
        .filter(Boolean);
      if (!months.length) break;
      if (targetMonth < months[0]) {
        await page.locator(".date-range-popover:not(.hidden) .calendar-nav-button[title='上一月']").first().click();
      } else {
        await page.locator(".date-range-popover:not(.hidden) .calendar-nav-button[title='下一月']").first().click();
      }
    }
    throw new Error(`Calendar date ${value} was not available`);
  };
  await clickCalendarDate(startDate);
  await clickCalendarDate(endDate);
  const value = (await trigger.innerText()).replace(/\s+/g, " ");
  if (!value.includes(startDate) || !value.includes(endDate)) {
    throw new Error(`Expected date range ${startDate} - ${endDate}, got ${value}`);
  }
}

async function assertInventoryEntryFits(page) {
  const metrics = await page.locator(".modal.inventory-modal").evaluate((modal) => {
    const wrap = modal.querySelector(".inventory-entry-table-wrap");
    const expectedWidth = Math.min(1780, window.innerWidth - 32);
    return {
      modalWidth: modal.offsetWidth,
      expectedWidth,
      tableOverflowX: wrap ? wrap.scrollWidth - wrap.clientWidth : -1
    };
  });
  if (Math.abs(metrics.modalWidth - metrics.expectedWidth) > 6) {
    throw new Error(`Inventory modal should use the available desktop width: ${JSON.stringify(metrics)}`);
  }
  if (metrics.tableOverflowX > 4) {
    throw new Error(`Inventory entry row should fit without horizontal scrolling: ${JSON.stringify(metrics)}`);
  }
}

async function seedSalesRankingMetricData(page) {
  await page.evaluate(async (data) => {
    const nextId = (list) => Math.max(0, ...list.map((item) => Number(item.id || 0))) + 1;
    const categoryId = data.goodsCategories[0]?.id || 0;
    const upsertGoods = (name, price, stock) => {
      let goods = data.goods.find((item) => item.name === name);
      if (!goods) {
        goods = {
          id: nextId(data.goods),
          categoryId,
          name,
          size: "TEST",
          color: "RANK",
          price,
          discount: 1,
          stock,
          warn: 1,
          promoted: 0,
          status: "启用"
        };
        data.goods.push(goods);
      }
      return goods;
    };
    const qtyGoods = upsertGoods("Ranking Qty Star", 1000, 100);
    const amountGoods = upsertGoods("Ranking Amount Star", 100000, 5);
    if (!data.orders.some((order) => order.orderNo === "FULL-RANK-METRIC")) {
      data.orders.push({
        id: nextId(data.orders),
        orderNo: "FULL-RANK-METRIC",
        date: "2026-05-30 09:00:00",
        customer: "Full Customer",
        salesRep: "李多鱼",
        quantity: 11,
        orderAmount: 110000,
        payableAmount: 110000,
        paidAmount: 110000,
        arrearsAmount: 0,
        status: "已结清",
        items: [
          { goodsId: qtyGoods.id, itemName: qtyGoods.name, size: qtyGoods.size, color: qtyGoods.color, unitPrice: 1000, quantity: 10, amount: 10000 },
          { goodsId: amountGoods.id, itemName: amountGoods.name, size: amountGoods.size, color: amountGoods.color, unitPrice: 100000, quantity: 1 }
        ]
      });
    }
    await window.desktopAPI.saveAppState(data, { action: "test-fixture-import", baseRevision: Number(data.__revision || 0) });
  }, await completeFixtureState(page));
  await page.reload();
  if (await page.locator("#loginOverlay").count()) {
    await page.locator("#loginUsername").fill("admin");
    await page.locator("#loginPassword").fill("admin123");
    await page.locator("#loginForm button[type='submit']").click();
  }
  await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 10000 });
}

function rankingPeriodSelect(page) {
  return page.locator("#filters .filter-control").filter({ hasText: "排行周期" }).locator("select").first();
}

function rankingMetricSelect(page) {
  return page.locator("#filters .filter-control").filter({ hasText: "排行依据" }).locator("select").first();
}

async function chooseRankingPeriod(page, mode, value = "") {
  await rankingPeriodSelect(page).evaluate((select, target) => {
    const option = [...select.options].find((item) => item.textContent.trim() === target || item.value === target);
    if (!option) throw new Error(`Missing ranking period option ${target}`);
    select.value = option.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }, mode);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const selected = await rankingPeriodSelect(page).evaluate((select) => select.value);
    const hasValueControl = await page.locator("#filters [data-key='ranking-period-value']").count();
    if (selected === mode && (mode === "总榜" ? hasValueControl === 0 : hasValueControl > 0)) break;
    await page.waitForTimeout(100);
  }
  if (mode === "总榜") return;
  const valueControl = page.locator("#filters [data-key='ranking-period-value']").first();
  await valueControl.waitFor({ state: "attached", timeout: 10000 });
  const tagName = await valueControl.evaluate((node) => node.tagName.toLowerCase());
  const inputType = tagName === "input" ? await valueControl.getAttribute("type") : "";
  if (tagName === "select") {
    await valueControl.evaluate((select, target) => {
      const option = [...select.options].find((item) => item.textContent.trim() === target || item.value === target);
      if (!option) throw new Error(`Missing ranking period value ${target}`);
      select.value = option.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, value);
  }
  else if (tagName === "input" && inputType !== "hidden") await valueControl.fill(value);
  else {
    const trigger = tagName === "input"
      ? valueControl.locator("xpath=..").locator(".month-picker-trigger")
      : valueControl;
    await trigger.click();
    const targetYear = Number(value.slice(0, 4));
    const head = page.locator(".month-picker-popover:not(.hidden) .month-picker-head strong");
    for (let step = 0; step < 20; step++) {
      const currentYear = Number((await head.innerText()).replace(/\D/g, ""));
      if (currentYear === targetYear) break;
      const navIndex = currentYear > targetYear ? 0 : 1;
      await page.locator(".month-picker-popover:not(.hidden) .month-picker-head .calendar-nav-button").nth(navIndex).click();
    }
    await page.locator(`.month-picker-popover:not(.hidden) .month-option[data-month='${value}']`).click();
  }
}

async function assertRankingMonthPickerCanChangeYear(page) {
  const targetMonth = `${new Date().getFullYear() - 1}-01`;
  await chooseRankingPeriod(page, "按月", targetMonth);
  const valueControl = page.locator("#filters [data-key='ranking-period-value']");
  const tagName = await valueControl.evaluate((node) => node.tagName.toLowerCase());
  const text = (tagName === "input" ? await valueControl.inputValue() : await valueControl.innerText()).replace(/\s+/g, "");
  if (!text.includes(targetMonth.replace("-", "年")) && !text.includes(targetMonth)) {
    throw new Error(`Month picker should select previous-year month ${targetMonth}, got ${text}`);
  }
}

async function chooseVisibleMonth(page, selector, value) {
  const trigger = page.locator(selector).first();
  await trigger.click();
  const targetYear = Number(value.slice(0, 4));
  const head = page.locator(".month-picker-popover:not(.hidden) .month-picker-head strong");
  for (let step = 0; step < 20; step++) {
    const currentYear = Number((await head.innerText()).replace(/\D/g, ""));
    if (currentYear === targetYear) break;
    const navIndex = currentYear > targetYear ? 0 : 1;
    await page.locator(".month-picker-popover:not(.hidden) .month-picker-head .calendar-nav-button").nth(navIndex).click();
  }
  await page.locator(`.month-picker-popover:not(.hidden) .month-option[data-month='${value}']`).click();
}

function trackPopups(page) {
  page.__popupPages = [];
  page.on("popup", (popup) => {
    page.__popupPages.push(popup);
    popup.setDefaultTimeout(10000);
  });
}

async function closePrintPopup(popup) {
  if (!popup || popup.isClosed()) return;
  await popup.waitForLoadState("domcontentloaded").catch(() => {});
  const buttons = popup.locator("button");
  if (await buttons.count().catch(() => 0)) {
    const closeButton = await popup.locator("button[onclick*='close']").count().catch(() => 0)
      ? popup.locator("button[onclick*='close']").first()
      : buttons.last();
    const closePromise = popup.waitForEvent("close", { timeout: 3000 }).catch(() => null);
    await closeButton.click({ timeout: 3000 }).catch(() => null);
    await closePromise;
  }
  if (!popup.isClosed()) await popup.close().catch(() => {});
}

async function expectPrintPreview(page) {
  const preview = page.locator("#printPreviewBackdrop:not(.hidden)");
  await preview.waitFor({ timeout: 10000 });
  await preview.locator(".print-pdf-page-card canvas").first().waitFor({ timeout: 20000 });
  await preview.locator("#printPreviewCancel").click();
  await page.locator("#printPreviewBackdrop").waitFor({ state: "hidden", timeout: 10000 });
}

async function closeTrackedPopups(page) {
  for (const popup of page.__popupPages || []) {
    await closePrintPopup(popup);
  }
}

async function closeModalDialog(page) {
  await page.locator("#modalClose").click();
  await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
}

async function login(page) {
  await page.evaluate(() => window.desktopAPI?.logout?.()).catch(() => {});
  await page.evaluate(() => localStorage.removeItem("businessManagerCurrentUser"));
  await page.reload();
  const passwordToggle = page.locator("#loginPasswordToggle");
  await passwordToggle.waitFor({ state: "visible", timeout: 10000 });
  await page.mouse.move(0, 0);
  const initialToggleBox = await passwordToggle.boundingBox();
  await passwordToggle.hover();
  await page.waitForTimeout(350);
  const hoverToggleBox = await passwordToggle.boundingBox();
  await page.mouse.down();
  await page.waitForTimeout(350);
  const activeToggleBox = await passwordToggle.boundingBox();
  await page.mouse.move(0, 0);
  await page.mouse.up();
  if (!initialToggleBox || !hoverToggleBox || !activeToggleBox
    || Math.abs(initialToggleBox.y - hoverToggleBox.y) > 0.5
    || Math.abs(initialToggleBox.y - activeToggleBox.y) > 0.5) {
    throw new Error(`登录密码显隐按钮发生位移：${JSON.stringify({ initialToggleBox, hoverToggleBox, activeToggleBox })}`);
  }
  await page.locator("#loginUsername").fill("admin");
  await page.locator("#loginPassword").fill("admin123");
  await page.locator("#loginForm button[type='submit']").click();
  await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 10000 });
}

async function waitForDialogMessage(page, needle) {
  for (let i = 0; i < 50; i++) {
    const appDialog = page.locator("#appDialogBackdrop:not(.hidden):not(.motion-layer-pending)");
    if (await appDialog.count()) {
      const message = await appDialog.locator("#appDialogMessage").innerText().catch(() => "");
      if (message.includes(needle)) {
        await appDialog.locator("#appDialogOk").click();
        await appDialog.waitFor({ state: "hidden", timeout: 10000 }).catch(() => {});
        return message;
      }
    }
    const message = page.__dialogMessages.find((item) => item.includes(needle));
    if (message) return message;
    await page.waitForTimeout(100);
  }
  throw new Error(`Expected dialog containing ${needle}. Got: ${page.__dialogMessages.join(" | ")}`);
}

async function acceptAppDialog(page, needle = "") {
  for (let i = 0; i < 50; i++) {
    const appDialog = page.locator("#appDialogBackdrop:not(.hidden):not(.motion-layer-pending)");
    if (await appDialog.count()) {
      const title = await appDialog.locator("#appDialogTitle").innerText().catch(() => "");
      const message = await appDialog.locator("#appDialogMessage").innerText().catch(() => "");
      const combined = `${title} ${message}`.trim();
      if (!needle || combined.includes(needle)) {
        await appDialog.locator("#appDialogOk").click();
        await appDialog.waitFor({ state: "hidden", timeout: 10000 }).catch(() => {});
        return combined;
      }
    }
    await page.waitForTimeout(100);
  }
  throw new Error(`Expected app dialog${needle ? ` containing ${needle}` : ""}`);
}

async function cancelAppDialog(page, needle = "") {
  for (let i = 0; i < 50; i++) {
    const appDialog = page.locator("#appDialogBackdrop:not(.hidden):not(.motion-layer-pending)");
    if (await appDialog.count()) {
      const title = await appDialog.locator("#appDialogTitle").innerText().catch(() => "");
      const message = await appDialog.locator("#appDialogMessage").innerText().catch(() => "");
      const combined = `${title} ${message}`.trim();
      if (!needle || combined.includes(needle)) {
        await appDialog.locator("#appDialogCancel").click();
        await appDialog.waitFor({ state: "hidden", timeout: 10000 }).catch(() => {});
        return combined;
      }
    }
    await page.waitForTimeout(100);
  }
  throw new Error(`Expected app dialog${needle ? ` containing ${needle}` : ""}`);
}

async function injectDuplicateSeedCustomer(page) {
  await page.evaluate(async (data) => {
    const source = data.customers.find((item) => item.name === "Grace Beauty");
    if (!source || data.customers.filter((item) => item.name === "Grace Beauty").length > 1) return;
    const nextId = Math.max(0, ...data.customers.map((item) => Number(item.id || 0))) + 1;
    data.customers.push({ ...source, id: nextId, phone: "+234 800 000 0099", address: "Duplicate Address" });
    await window.desktopAPI.saveAppState(data, { action: "test-fixture-import", baseRevision: Number(data.__revision || 0) });
  }, await completeFixtureState(page));
  await login(page);
}

async function assertAllMenusOpen(page) {
  const firstGroup = await page.locator(".group-title").first().innerText();
  if (!firstGroup.includes("订单创建与收款")) throw new Error(`Expected first group to be 订单创建与收款, got ${firstGroup}`);
  const firstMenu = await page.locator(".menu-item").first().innerText();
  if (firstMenu !== "订单创建与收款") throw new Error(`Expected first menu to be 订单创建与收款, got ${firstMenu}`);
  const firstGroupMenus = await page.locator(".group").first().locator(".menu-item").evaluateAll((items) => items.map((item) => item.textContent.trim()));
  if (firstGroupMenus.includes("创建订单") || !firstGroupMenus.includes("订单创建与收款")) {
    throw new Error(`Expected merged order group to hide 创建订单 and contain 订单创建与收款, got ${firstGroupMenus.join(", ")}`);
  }
  const inventory = await page.evaluate(() => ({
    all: window.moduleConfig.map(item=>({id:item.id,title:item.title,hidden:Boolean(item.hidden)})),
    allowed: allowedModules().map(item=>({id:item.id,title:item.title,group:item.group}))
  }));
  coverage.inventory = inventory.all;
  coverage.excluded = inventory.all.filter(item=>!inventory.allowed.some(allowed=>allowed.id===item.id))
    .map(item=>({...item,status:'not-menu-page',reason:item.hidden?'hidden or embedded module':'not in effective navigation'}));
  const expectedMenus = [
    'orderMoney','arrearsOrder','customerArrears','returnService','returnAssociations','orderManage','orderTrash',
    'dailySales','merchandisingStats','salesRanking','customerAccounts','yearPurchaseRanking','commissionStats','commissionRuleManage','salesRepStats','reportStats',
    'aiAssistant','sampleRegister','inventoryWarn','inventorySituation','inventoryMaintain','stockHistory','accountDetails','customerManage',
    'goodsType','goodsManage','goodsMaintain','goodsPriceHistory','salesRepManage','userManage','roleManage','configManage','dictManage',
    'mobileOrder','dataManage','auditLog','usageGuide','cloudAccount','cloudBackup','appUpdate',
    'financeAccounts','financeLedger','financeCategories','financeTransfer','financeReconcile','financePeriods','financeReport'
  ];
  const available = inventory.allowed.map(item=>item.id);
  coverage.menuContract = { expected:expectedMenus, missing:expectedMenus.filter(id=>!available.includes(id)),
    unexpected:available.filter(id=>!expectedMenus.includes(id)), duplicates:available.filter((id,index)=>available.indexOf(id)!==index) };
  saveCoverage();
  if (coverage.menuContract.missing.length || coverage.menuContract.unexpected.length || coverage.menuContract.duplicates.length) {
    throw new Error('Administrator menu coverage differs from the reviewed inventory: ' + JSON.stringify(coverage.menuContract));
  }
  for (const item of inventory.allowed) {
    const group=page.locator('.group-title').filter({has:page.locator('.group-label',{hasText:item.group})}).first();
    if (await group.getAttribute('aria-expanded') !== 'true') await group.click();
    await page.locator(`.menu-item[data-module-id="${item.id}"]`).click();
    await waitForRenderedPage(page,item.title);
    const observation=await page.evaluate(()=>({id:state.activeModuleId,title:document.querySelector('#pageTitle')?.textContent,
      rendered:document.querySelector('.page')?.textContent.trim().length||0,buttons:[...document.querySelectorAll('.page button')]
        .filter(node=>node.getBoundingClientRect().width>0).map(node=>({text:node.textContent.trim(),disabled:node.disabled}))}));
    if(observation.id!==item.id || observation.rendered===0) throw new Error(`Module ${item.id} did not render its requested page.`);
    const screenshot=`page-${item.id}.png`;
    await page.screenshot({path:path.join(coverageDirectory,screenshot)});
    coverage.modules.push({...item,...observation,screenshot,passed:true});
    saveCoverage();
  }
  for (const [id,step] of [['commissionGroupManage','groups'],['commissionApplicationManage','applications']]) {
    await page.evaluate(id=>setActive(id),id);
    await page.waitForFunction(step=>state.activeModuleId==='commissionRuleManage'&&state.commissionWorkbenchStep===step,step);
    await waitForRenderedPage(page,'客户佣金设置与应用');
    const screenshot=`page-${id}.png`;
    await page.screenshot({path:path.join(coverageDirectory,screenshot)});
    coverage.modules.push({id,route:'commissionRuleManage',step,screenshot,passed:true});
    coverage.excluded=coverage.excluded.filter(item=>item.id!==id);
    saveCoverage();
  }
}

async function addCustomer(page) {
  await clickMenu(page, "客户基本信息");
  await clickButton(page, "新增");
  await fillModalValues(page, {
    name: "Full Customer",
    phone: "+234 911 000 0000",
    address: "Full Test Address",
    salesRep: "李多鱼",
    returnBalance: "0",
    commissionBalance: "0"
  });
  await saveModal(page);
  await page.locator("#tableBody tr").filter({ hasText: "Full Customer" }).first().waitFor({ timeout: 10000 });
}

async function assertDuplicateCustomerRejected(page) {
  await clickMenu(page, "客户基本信息");
  await clickButton(page, "新增");
  await fillModalValues(page, {
    name: "Full Customer",
    phone: "+234 911 000 0001",
    address: "Duplicate Customer",
    salesRep: "李多鱼",
    returnBalance: "0",
    commissionBalance: "0"
  });
  await page.locator("#modalSave").click();
  await waitForDialogMessage(page, "已存在");
  if (!(await page.locator("#modalBackdrop").isVisible())) {
    throw new Error("Duplicate customer save should keep the edit modal open");
  }
  await closeModalDialog(page);
  await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
  const duplicateRows = await page.locator("#tableBody tr").filter({ hasText: "Full Customer" }).count();
  if (duplicateRows !== 1) throw new Error(`Duplicate customer should be rejected, got ${duplicateRows} rows`);
}

async function auditCustomerDedupAndDeleteProtection(page) {
  await clickMenu(page, "客户基本信息");
  let graceRows = await page.locator("#tableBody tr").filter({ hasText: "Grace Beauty" }).count();
  if (graceRows !== 1) throw new Error(`客户基本信息 should show one Grace Beauty row, got ${graceRows}`);
  await page.locator("#tableBody tr").filter({ hasText: "Grace Beauty" }).getByText("删除", { exact: true }).evaluate((button) => button.click());
  const message = await waitForDialogMessage(page, "无法删除");
  if (!["购买订单", "退货账户余额", "佣金账户余额"].some((text) => message.includes(text))) {
    throw new Error(`Unexpected protected delete dialog: ${message}`);
  }

  await clickMenu(page, "账户信息");
  graceRows = await page.locator("#tableBody tr").filter({ hasText: "Grace Beauty" }).count();
  if (graceRows !== 1) throw new Error(`账户信息 should show one Grace Beauty row, got ${graceRows}`);
}

async function addCategoryAndGoods(page) {
  await clickMenu(page, "商品类别维护");
  await clickButton(page, "添加一级类型");
  await page.locator("#modalBody input[data-key='name']").fill("Full 类别");
  await page.locator("#modalBody input[data-key='priority']").fill("8");
  await page.locator("#modalBody textarea").fill("Full 一级分类备注");
  await saveModal(page);
  await page.getByText("Full 类别").first().waitFor();
  await assertNoStatCards(page, "goods type");
  const headers = await page.locator("#tableHead th").evaluateAll((items) => items.map((item) => item.textContent.trim()));
  if (headers.join("|") !== "类型名称|优先级|操作") throw new Error(`商品类别维护表头异常：${headers.join("|")}`);
  const rootRow = page.locator("#tableBody tr").filter({ hasText: "Full 类别" });
  await rootRow.getByText("添加子类型", { exact: true }).click();
  await page.locator("#modalBody input[data-key='name']").fill("Full 二级类");
  await page.locator("#modalBody input[data-key='priority']").fill("1");
  await saveModal(page);
  await page.getByText("Full 二级类").first().waitFor();
  if (!(await rootRow.locator(".category-toggle").count())) throw new Error("商品类别维护缺少树形展开按钮");
  await rootRow.locator(".category-toggle").click();
  await page.waitForFunction(() => ![...document.querySelectorAll("#tableBody td")].some((cell) => cell.textContent.trim() === "Full 二级类"));
  await rootRow.locator(".category-toggle").click();
  await page.getByText("Full 二级类", { exact: true }).first().waitFor();

  await clickMenu(page, "商品维护");
  await clickButton(page, "添加商品");
  const modal = page.locator("#modalBody");
  await assertNoStatCards(page, "goods manage");
  await modal.locator(".category-cascader-field .category-cascader-trigger").first().click();
  if (!(await page.locator(".category-cascader-column").first().getByText("Full 类别", { exact: true }).count())) {
    throw new Error("商品类别级联选择器默认应显示大类");
  }
  if (await page.locator(".category-cascader-column").first().getByText("Full 二级类", { exact: true }).count()) {
    throw new Error("商品类别级联选择器默认不应直接显示子类");
  }
  await page.locator(".category-cascader-option").filter({ hasText: "Full 类别" }).first().click();
  await page.locator(".category-cascader-option").filter({ hasText: "Full 二级类" }).first().click();
  await selectContaining(modal.locator("select[data-key='color']"), "NATURE");
  const sizeInput = modal.locator("input.smart-select-input[data-key='size']");
  await sizeInput.fill("26");
  await sizeInput.press("Tab");
  await modal.locator("input[data-key='warn']").fill("4");
  await modal.locator("input[data-key='price']").fill("16000");
  await modal.locator("input[data-key='discount']").fill("1");
  await modal.locator("input[data-key='promoted']").check();
  await saveModal(page);
  await page.getByText("Full 类别 Full 二级类", { exact: true }).first().waitFor();
  await page.evaluate(async (data) => {
    const category = data.goodsCategories.find((item) => item.name === "Full 二级类");
    const goods = data.goods.find((item) => Number(item.categoryId) === Number(category?.id) && item.size === "26" && item.color === "NATURE");
    if (!goods) throw new Error("Missing Full test goods after save");
    goods.stock = 12;
    await window.desktopAPI.saveAppState(data, { action: "test-fixture-import", baseRevision: Number(data.__revision || 0) });
  }, await completeFixtureState(page));
  await login(page);
}

async function addOrderCollectPrint(page) {
  await clickMenu(page, "订单创建与收款");
  await clickButton(page, "添加订单");
  const modal = page.locator("#modalBody");
  const selects = modal.locator("select");
  const orderNoInput = modal.locator("input[data-key='orderNo']");
  const orderDateInput = modal.locator("input[data-key='date']");
  const defaultOrderNo = await orderNoInput.inputValue();
  const defaultOrderDate = await orderDateInput.inputValue();
  if (!/^SO-\d{8}-\d{5}$/.test(defaultOrderNo) || !isCurrentTestDate(defaultOrderDate) || !(await orderNoInput.isDisabled()) || !(await orderDateInput.isDisabled())) {
    throw new Error(`Unexpected system order number/date: no=${defaultOrderNo}, date=${defaultOrderDate}`);
  }
  const fullOrderNo = defaultOrderNo;
  page.__fullOrderNo = fullOrderNo;
  await modal.locator("input[data-key='customer']").fill("Full Customer");
  await modal.locator("input[data-key='customer']").dispatchEvent("input");
  await page.waitForTimeout(500);
  const selectedRep = await selects.nth(0).inputValue();
  const selectedRepDisabled = await selects.nth(0).isDisabled();
  if (selectedRep !== "李多鱼" || !selectedRepDisabled) {
    throw new Error(`Order sales rep should auto-lock to the selected customer's sales rep: value=${selectedRep} disabled=${selectedRepDisabled} selects=${await selects.count()}`);
  }
  const line = modal.locator(".line-editor tbody tr").first();
  if (await line.locator(".order-goods-cell select").count()) {
    throw new Error("创建订单商品选择框应使用新级联选择器，不应是普通下拉框");
  }
  await chooseInventoryGoods(line, "Full 类别", "Full 二级类");
  await line.locator("input[data-role='quantity']").fill("2");
  await saveModal(page);
  await page.evaluate(async ({ orderNo, data }) => {
    const order = data.orders.find((item) => item.orderNo === orderNo);
    if (!order) throw new Error(`Missing saved full order ${orderNo}`);
    order.date = "2026-05-31 10:00:00";
    await window.desktopAPI.saveAppState(data, { action: "test-fixture-import", baseRevision: Number(data.__revision || 0) });
  }, { orderNo: fullOrderNo, data: await completeFixtureState(page) });
  await login(page);
  await clickMenu(page, "订单创建与收款");
  await page.locator("#tableBody").getByText("Full Customer", { exact: true }).first().waitFor();

  if (await page.locator(".menu-item", { hasText: "创建订单" }).count()) {
    throw new Error("创建订单入口应从左侧菜单移除");
  }
  if (!(await page.locator("#stats").getByRole("button", { name: "添加订单", exact: true }).count())) {
    throw new Error("订单创建与收款统计行应显示添加订单按钮");
  }
  if (await page.locator("#filters").locator("input, select, button").count()) {
    throw new Error("订单创建与收款页面不应再显示旧查询筛选行");
  }
  if (await page.locator("#tableBody").getByRole("button", { name: "打印", exact: true }).count()) {
    throw new Error("订单收款外层不应该直接显示打印按钮");
  }
  const quickSearch = page.locator("#stats .order-money-search");
  await quickSearch.fill("Full Customer");
  await page.locator(".order-money-search-apply").click();
  await page.locator("#tableBody").getByText("Full Customer", { exact: true }).first().waitFor();
  await quickSearch.fill("missing-order");
  await page.locator(".order-money-search-apply").click();
  await page.locator("#tableBody", { hasText: "暂无数据" }).waitFor({ timeout: 10000 });
  await quickSearch.fill("");
  await page.locator(".order-money-search-apply").click();
  await page.locator("#tableBody").getByText("Full Customer", { exact: true }).first().waitFor();
  const fullOrderMoneyRow = page.locator("#tableBody tr").filter({ hasText: "Full Customer" }).first();
  await fullOrderMoneyRow.getByRole("button", { name: "收款", exact: true }).click();
  await page.locator("#modalTitle", { hasText: "订单收款" }).waitFor({ timeout: 10000 });
  await page.locator("#modalBody").getByText("客户实付金额").waitFor({ timeout: 10000 });
  const popupCountBeforePrintPreview = page.__popupPages.length;
  await page.locator("#previewPrintOrder").click();
  await page.locator("#printPreviewBackdrop:not(.hidden)").waitFor({ timeout: 10000 });
  await page.locator(".print-pdf-page-card canvas").first().waitFor({ timeout: 20000 });
  const printPreviewText = await page.evaluate(() => {
    const template = document.createElement("template");
    template.innerHTML = activePrintPreview?.sheetHtml || "";
    return template.content.textContent || "";
  });
  if (!printPreviewText.includes("Full Customer")) {
    throw new Error(`Print preview should include customer name, got: ${printPreviewText.slice(0, 200)}`);
  }
  if (page.__popupPages.length !== popupCountBeforePrintPreview) {
    throw new Error("Print preview should render in the app instead of opening a separate window");
  }
  await page.locator("#printPreviewCancel").click();
  await page.locator("#printPreviewBackdrop").waitFor({ state: "hidden", timeout: 10000 });

  const collectionInput = page.locator("#modalBody input[data-key='amount']");
  await collectionInput.fill("999999");
  await page.waitForFunction((selector) => document.querySelector(selector).value === "32000", "input[data-key='amount']", { timeout: 10000 });
  await collectionInput.fill("32000");
  const collectionTenders = page.locator("#modalBody [data-role='collection-payment-tenders']");
  await collectionTenders.waitFor({ timeout: 10000 });
  const defaultTender = await collectionTenders.evaluate((node) => node.__paymentTenders?.values?.() || []);
  if (defaultTender.length !== 1 || defaultTender[0].method !== "转账" || Number(defaultTender[0].amount) !== 32000) {
    throw new Error(`Collection should default to one transfer tender for the customer amount: ${JSON.stringify(defaultTender)}`);
  }
  await page.locator("#confirmCollection").click();
  await page.locator("#collectionRemaining", { hasText: "0" }).waitFor({ timeout: 10000 });
  await acceptAppDialog(page);
  await cancelAppDialog(page);
  await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
  page.__fullAccountingDate = await page.evaluate(async (orderNo) => {
    const result = await window.desktopAPI.queryDatabaseList({
      module: "orderManage",
      filters: { orderNo },
      page: 1,
      pageSize: 10
    });
    const order = result?.rows?.find((item) => item.orderNo === orderNo);
    const accountingDate = String(order?.accountingDate || order?.financialDate || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(accountingDate)) throw new Error(`Missing accounting date for ${orderNo}`);
    return accountingDate;
  }, fullOrderNo);
  if (await page.locator("#tableBody").getByText("Full Customer", { exact: true }).count()) {
    throw new Error("已结清订单不应继续显示在订单收款页面");
  }
  await clickMenu(page, "销售订单明细");
  await page.locator("#stats").getByText("订单统计", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#stats").getByText("订单列表", { exact: true }).waitFor({ timeout: 10000 });
  await clickButton(page, "重置");
  await setStatsDateRange(page, page.__fullAccountingDate, page.__fullAccountingDate);
  await page.locator("#stats input[placeholder='客户名称']").fill("Full Customer");
  await clickButton(page, "查询");
  const paidOrderRow = page.locator("#tableBody tr").filter({ hasText: "Full Customer" }).first();
  await paidOrderRow.waitFor({ timeout: 10000 }).catch(async () => {
    const tableText = await page.locator("#tableBody").innerText().catch(() => "");
    throw new Error(`Paid sales order row missing after filters. Table: ${tableText.slice(0, 500)}`);
  });
  const paidOrderText = await paidOrderRow.innerText();
  if (!paidOrderText.includes("32,000") || !paidOrderText.split(/\s+/).includes("0")) {
    throw new Error(`Paid sales order row should show amount 32,000 and arrears 0, got: ${paidOrderText}`);
  }
  await clickButton(page, "重置");
}

async function addReturn(page) {
  await clickMenu(page, "退货服务");
  await clickButton(page, "退货登记");
  const modal = page.locator("#modalBody");
  const selects = modal.locator("select");
  const returnNoInput = modal.locator("input[data-key='returnNo']");
  const returnDateInput = modal.locator("input[data-key='date']");
  const defaultReturnNo = await returnNoInput.inputValue();
  const defaultReturnDate = await returnDateInput.inputValue();
  if (!/^RT-\d{8}-\d{5}$/.test(defaultReturnNo) || !isCurrentTestDate(defaultReturnDate) || !(await returnNoInput.isDisabled()) || !(await returnDateInput.isDisabled())) {
    throw new Error(`Unexpected system return number/date: no=${defaultReturnNo}, date=${defaultReturnDate}`);
  }
  await modal.locator("input[data-key='customer']").fill("Full Customer");
  await modal.locator("input[data-key='customer']").dispatchEvent("input");
  if ((await selects.nth(1).inputValue()) !== "李多鱼" || !(await selects.nth(1).isDisabled())) {
    throw new Error("Return sales rep should auto-lock to the selected customer's sales rep");
  }
  const sourceOrderControl = modal.locator(".smart-combobox[data-key='sourceOrderNo']");
  await sourceOrderControl.locator(".smart-select-input").fill(page.__fullOrderNo);
  await page.getByRole("option", { name: page.__fullOrderNo, exact: true }).click();
  await page.waitForFunction(orderNo => {
    const source = document.querySelector("#modalBody .smart-combobox[data-key='sourceOrderNo']");
    const line = document.querySelector("#modalBody .line-editor tbody tr");
    return source?.value === orderNo
      && line?.querySelector("[data-role='size']")?.value === "26"
      && line?.querySelector("[data-role='color']")?.value === "NATURE"
      && Number(line?.querySelector("input[data-role='price']")?.value) === 16000;
  }, page.__fullOrderNo, { timeout: 10000 });
  const line = modal.locator(".line-editor tbody tr").first();
  if (await line.locator(".order-goods-cell select").count()) {
    throw new Error("退货商品选择框应使用新级联选择器，不应是普通下拉框");
  }
  await chooseInventoryGoods(line, "Full 类别", "Full 二级类");
  await line.locator("input[data-role='quantity']").fill("1");
  await saveModal(page);
  await page.getByText("Full Customer", { exact: true }).first().waitFor();
}

async function batchGoods(page) {
  await clickMenu(page, "商品维护");
  await clickButton(page, "批量添加商品");
  await page.locator(".modal.bulk-entry-modal").waitFor({ timeout: 10000 });
  await assertWideOperationModal(page, ".modal.bulk-entry-modal", "batch add goods");
  await page.locator(".batch-add-goods-table th", { hasText: "客户佣金比例" }).waitFor({ timeout: 10000 });
  await page.locator(".batch-add-goods .category-cascader-trigger").click();
  if (!(await page.locator(".category-cascader-column").first().getByText("Full 类别", { exact: true }).count())) {
    throw new Error("批量添加商品的类别级联默认应显示顶级大类");
  }
  if (await page.locator(".category-cascader-column").first().getByText("Full 二级类", { exact: true }).count()) {
    throw new Error("批量添加商品的类别级联默认不应直接显示子类");
  }
  await page.locator(".category-cascader-option").filter({ hasText: "Full 类别" }).first().click();
  await page.locator(".category-cascader-option").filter({ hasText: "Full 二级类" }).first().click();
  await selectContaining(page.locator(".batch-add-goods-table select[data-role='color']").first(), "NATURE");
  await selectContaining(page.locator(".batch-add-goods-table select[data-role='size']").first(), "24");
  await page.locator(".batch-add-goods-table input[data-role='price']").first().fill("15500");
  await saveModal(page);
  await page.getByText("Full 类别 Full 二级类", { exact: true }).first().waitFor({ timeout: 10000 });

  await clickMenu(page, "商品批量维护");
  await page.locator(".goods-maintain-radio", { hasText: "按照商品设置" }).waitFor({ timeout: 10000 });
  const toolbarLayout = await page.locator(".page.goods-maintain-page .actions").evaluate((toolbar) => {
    const toolbarRect = toolbar.getBoundingClientRect();
    const buttons = [...toolbar.querySelectorAll("button")].map((button) => {
      const rect = button.getBoundingClientRect();
      return {
        text: button.textContent.trim(),
        top: rect.top,
        bottom: rect.bottom,
        right: rect.right,
        clippedText: button.scrollWidth > button.clientWidth + 1
      };
    });
    return {
      toolbarRight: toolbarRect.right,
      buttons,
      rowSpread: buttons.length ? Math.max(...buttons.map((button) => button.top)) - Math.min(...buttons.map((button) => button.top)) : 0
    };
  });
  if (toolbarLayout.buttons.length !== 7 || toolbarLayout.rowSpread > 1) {
    throw new Error(`商品批量维护顶部按钮应完整显示在同一行：${JSON.stringify(toolbarLayout)}`);
  }
  if (toolbarLayout.buttons.some((button) => button.clippedText)) {
    throw new Error(`商品批量维护顶部按钮文字不应被裁切：${JSON.stringify(toolbarLayout.buttons)}`);
  }
  await page.locator(".goods-maintain-tree-node").filter({ hasText: "Full 类别" }).first().click();
  await page.locator("#tableBody", { hasText: "请选择下级具体类别" }).waitFor({ timeout: 10000 });
  if (!(await page.getByRole("button", { name: "添加商品", exact: true }).isDisabled())) {
    throw new Error("大类别不能直接添加商品，添加商品按钮应禁用");
  }
  const leafNode = page.locator(".goods-maintain-tree-node").filter({ hasText: "Full 二级类" }).first();
  await leafNode.waitFor({ timeout: 10000 });
  await leafNode.scrollIntoViewIfNeeded();
  await leafNode.click();
  let selectedLeaf = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    selectedLeaf = await page.evaluate(() => categoryPath(state.goodsMaintainSelectedCategoryId).includes("Full 二级类"));
    if (selectedLeaf) break;
    await page.waitForTimeout(100);
  }
  if (!selectedLeaf) throw new Error("Goods maintain tree should select Full 二级类");
  const draftChoices = await page.evaluate(() => {
    const categoryId = Number(state.goodsMaintainSelectedCategoryId);
    const used = new Set((state.data.goods || [])
      .filter((goods) => Number(goods.categoryId) === categoryId)
      .map((goods) => `${goods.size}__${String(goods.color || "").toLowerCase()}`));
    const colors = ((state.data.dictionaries || []).find((dict) => dict.code === "wig_color")?.items || [])
      .sort((left, right) => Number(left.priority || 0) - Number(right.priority || 0))
      .map((item) => item.name || item.code)
      .filter(Boolean);
    const sizes = Array.from({ length: 25 }, (_, index) => String((index + 1) * 2));
    const choices = [];
    for (const color of colors) {
      for (const size of sizes) {
        if (!used.has(`${size}__${String(color).toLowerCase()}`)) choices.push({ color, size });
        if (choices.length >= 2) return choices;
      }
    }
    return choices;
  });
  if (draftChoices.length < 2) throw new Error("Full test fixture should have two unused goods SKU combinations for draft rows.");
  const addGoodsButton = page.getByRole("button", { name: "\u6dfb\u52a0\u5546\u54c1", exact: true });
  await addGoodsButton.click();
  let draftRows = page.locator("#tableBody tr.goods-maintain-new-row");
  await draftRows.first().waitFor({ state: 'visible', timeout: 10000 });
  if (await draftRows.count() !== 1) throw new Error("Goods maintain should append one draft row for each Add Goods click.");
  await selectContaining(draftRows.first().locator("select.goods-maintain-color"), draftChoices[0].color);
  await selectContaining(draftRows.first().locator("select.goods-maintain-size"), draftChoices[0].size);
  await draftRows.first().locator("input.goods-maintain-warn").fill("321");
  await addGoodsButton.click();
  draftRows = page.locator("#tableBody tr.goods-maintain-new-row");
  await draftRows.nth(1).waitFor({ state: 'visible', timeout: 10000 });
  if (await draftRows.count() !== 2) throw new Error("Repeated Add Goods clicks should append multiple independent draft rows.");
  if (await draftRows.nth(1).locator("select.goods-maintain-color").inputValue() !== draftChoices[0].color
    || await draftRows.nth(1).locator("select.goods-maintain-size").inputValue() !== draftChoices[0].size
    || await draftRows.nth(1).locator("input.goods-maintain-warn").inputValue() !== "321") {
    throw new Error("Adding another goods draft row must preserve unfinished values in existing draft rows.");
  }
  await selectContaining(draftRows.first().locator("select.goods-maintain-color"), draftChoices[1].color);
  await selectContaining(draftRows.first().locator("select.goods-maintain-size"), draftChoices[1].size);
  await draftRows.first().locator("input.goods-maintain-price").fill("15000");
  await page.getByText("价格历史", { exact: true }).first().click();
  const unsavedDialog = page.locator(".app-dialog-backdrop:not(.hidden)");
  await unsavedDialog.locator("#appDialogTitle").getByText("待保存商品", { exact: true }).waitFor({ timeout: 10000 });
  await unsavedDialog.locator("#appDialogCancel").click();
  if (await page.locator(".goods-maintain-new-row").count() !== 2) throw new Error("Canceling the unsaved-goods warning should keep the draft rows.");
  await page.locator("#tableBody tr.goods-maintain-new-row").first().getByRole("button", { name: "保存", exact: true }).click();
  try {
    await page.waitForFunction(() => document.querySelectorAll("#tableBody tr.goods-maintain-new-row").length === 0, null, { timeout: 10000 });
  } catch (error) {
    const debug = await page.evaluate(() => ({
      toast: document.querySelector("#toast")?.textContent || "",
      dialog: document.querySelector("#appDialogMessage")?.textContent || "",
      rows: [...document.querySelectorAll("#tableBody tr.goods-maintain-new-row")].map((row) => ({
        color: row.querySelector("select.goods-maintain-color")?.value || "",
        size: row.querySelector("select.goods-maintain-size")?.value || "",
        price: row.querySelector("input.goods-maintain-price")?.value || "",
        warn: row.querySelector("input.goods-maintain-warn")?.value || ""
      })),
      drafts: state.goodsMaintainDraftRows
    }));
    throw new Error(`Saving all goods drafts failed: ${JSON.stringify(debug)}`);
  }
  await page.locator("#tableBody", { hasText: "NATURE" }).waitFor({ timeout: 10000 });
  await page.locator("#tableBody", { hasText: "16,000" }).waitFor({ timeout: 10000 });
  await page.locator("#tableBody tr").filter({ hasText: "16,000" }).first().locator("input[type='checkbox']").check();
  await clickButton(page, "批量设置商品价格");
  await page.locator("#modalBackdrop:not(.hidden) .modal").waitFor({ state: "visible", timeout: 10000 });
  const modal = page.locator("#modalBody");
  const priceValueField = modal.locator("[data-field-key='value']");
  const priceInput = priceValueField.locator("input[type='number']");
  const priceLabelText = async () => String(await priceValueField.locator(".field-label").textContent() || "")
    .replace(/\s+/g, " ")
    .trim();
  if (await priceLabelText() !== "* 单价倍率") {
    throw new Error("批量价格倍率模式应显示单价倍率标签");
  }
  await priceValueField.getByText("1.10 表示上调 10%，0.90 表示下调 10%", { exact: true }).waitFor({ timeout: 10000 });
  const priceModeSelect = modal.locator("select[data-key='priceMode']");
  await priceModeSelect.selectOption({ label: "按金额增减" });
  if (await priceLabelText() !== "* 增减金额") {
    throw new Error("批量价格金额模式应显示增减金额标签");
  }
  await priceValueField.getByText("1000 表示每件增加 ₦1,000，-1000 表示每件减少 ₦1,000", { exact: true }).waitFor({ timeout: 10000 });
  if (await priceInput.getAttribute("step") !== "100" || await priceInput.inputValue() !== "0") {
    throw new Error("批量价格金额模式应同步步长和默认值");
  }
  await priceModeSelect.selectOption({ label: "按倍率调整" });
  if (await priceInput.getAttribute("step") !== "0.01" || await priceInput.getAttribute("min") !== "0" || await priceInput.inputValue() !== "1.00") {
    throw new Error("批量价格倍率模式应恢复步长、最小值和默认值");
  }
  await priceInput.fill("1.0625");
  await saveModal(page);
  await page.getByText("₦ 17,000", { exact: true }).first().waitFor({ timeout: 10000 });

  let targetGoodsRow = page.locator("#tableBody tr").filter({ hasText: "17,000" }).first();
  await targetGoodsRow.locator("input[type='checkbox']").check();
  await clickButton(page, "批量设置客户佣金");
  const commissionField = page.locator("#modalBody [data-field-key='value']");
  const commissionInput = commissionField.locator("input[type='number']");
  if (await commissionInput.inputValue() !== "") throw new Error("批量客户佣金输入框默认应留空");
  await page.locator("#modalBody .batch-goods-target-summary", { hasText: "已选择 1 个商品" }).waitFor({ timeout: 10000 });
  await commissionField.locator(".field-control-suffix", { hasText: "%" }).waitFor({ timeout: 10000 });
  const commissionLayout = await commissionField.evaluate((field) => {
    const input = field.querySelector("input");
    const suffix = field.querySelector(".field-control-suffix");
    const summary = document.querySelector(".batch-goods-target-summary");
    const body = document.querySelector("#modalBody");
    const inputRect = input?.getBoundingClientRect();
    const suffixRect = suffix?.getBoundingClientRect();
    return {
      suffixInsideInput: Boolean(inputRect && suffixRect && suffixRect.left > inputRect.left && suffixRect.right < inputRect.right),
      summaryWidth: summary?.getBoundingClientRect().width || 0,
      bodyWidth: body?.getBoundingClientRect().width || 0
    };
  });
  if (!commissionLayout.suffixInsideInput || commissionLayout.summaryWidth >= commissionLayout.bodyWidth * 0.7) {
    throw new Error(`批量佣金输入和选择提示应保持紧凑布局：${JSON.stringify(commissionLayout)}`);
  }
  await commissionField.getByText("输入 5 表示 5%，输入 0 表示无佣金", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#modalSave").click();
  await page.locator("#modalBackdrop:not(.hidden)").waitFor({ timeout: 10000 });
  const commissionValidationDialog = page.locator("#appDialogBackdrop:not(.hidden):not(.motion-layer-pending)");
  await commissionValidationDialog.waitFor({ timeout: 10000 });
  const commissionValidationMessage = await commissionValidationDialog.locator("#appDialogMessage").innerText();
  if (!commissionValidationMessage.includes("请填写客户佣金比例")) {
    throw new Error(`空客户佣金比例应显示必填提示，实际为：${commissionValidationMessage}`);
  }
  const emptyCommissionGuard = await commissionInput.evaluate((input) => ({
    value: input.value,
    modalVisible: !document.querySelector("#modalBackdrop")?.classList.contains("hidden")
  }));
  if (emptyCommissionGuard.value !== "" || !emptyCommissionGuard.modalVisible) {
    throw new Error(`空客户佣金比例不应允许保存：${JSON.stringify(emptyCommissionGuard)}`);
  }
  await commissionValidationDialog.locator("#appDialogOk").click();
  await commissionValidationDialog.waitFor({ state: "hidden", timeout: 10000 });
  await commissionInput.fill("101");
  if (await commissionInput.inputValue() !== "100") throw new Error("批量客户佣金比例不得超过 100%");
  await commissionInput.fill("5");
  await saveModal(page);
  targetGoodsRow = page.locator("#tableBody tr").filter({ hasText: "17,000" }).first();
  await targetGoodsRow.getByText("5%", { exact: true }).waitFor({ timeout: 10000 });

  await targetGoodsRow.locator("input[type='checkbox']").check();
  await clickButton(page, "批量设置客户佣金");
  await page.locator("#modalBody input[data-key='value']").fill("0");
  await saveModal(page);
  targetGoodsRow = page.locator("#tableBody tr").filter({ hasText: "17,000" }).first();
  await targetGoodsRow.getByText("0%", { exact: true }).waitFor({ timeout: 10000 });

  await targetGoodsRow.locator("input[type='checkbox']").check();
  await clickButton(page, "批量设置上下架");
  await page.locator("#modalBody select[data-key='status']").selectOption("disabled");
  await saveModal(page);
  targetGoodsRow = page.locator("#tableBody tr").filter({ hasText: "17,000" }).first();
  await targetGoodsRow.getByText("下架", { exact: true }).waitFor({ timeout: 10000 });
  await targetGoodsRow.locator("input[type='checkbox']").check();
  await clickButton(page, "批量设置上下架");
  await page.locator("#modalBody select[data-key='status']").selectOption("enabled");
  await saveModal(page);
  targetGoodsRow = page.locator("#tableBody tr").filter({ hasText: "17,000" }).first();
  await targetGoodsRow.getByText("在售", { exact: true }).waitFor({ timeout: 10000 });

  await targetGoodsRow.getByRole("button", { name: "下架", exact: true }).click();
  const directOfflineDialog = page.locator("#appDialogBackdrop:not(.hidden):not(.motion-layer-pending)");
  await directOfflineDialog.locator("#appDialogTitle").getByText("确认下架商品", { exact: true }).waitFor({ timeout: 10000 });
  const directOfflineMessage = await directOfflineDialog.locator("#appDialogMessage").innerText();
  if (!directOfflineMessage.includes("不能加入新订单")) throw new Error(`单品下架确认提示不完整：${directOfflineMessage}`);
  await directOfflineDialog.locator("#appDialogCancel").click();
  await directOfflineDialog.waitFor({ state: "hidden", timeout: 10000 });
  await targetGoodsRow.getByText("在售", { exact: true }).waitFor({ timeout: 10000 });
  await targetGoodsRow.getByRole("button", { name: "下架", exact: true }).click();
  await directOfflineDialog.waitFor({ timeout: 10000 });
  await directOfflineDialog.locator("#appDialogOk").click();
  await targetGoodsRow.getByRole("button", { name: "上架", exact: true }).waitFor({ timeout: 10000 });
  await targetGoodsRow.getByRole("button", { name: "上架", exact: true }).click();
  await targetGoodsRow.getByRole("button", { name: "下架", exact: true }).waitFor({ timeout: 10000 });

  await page.locator(".goods-maintain-radio", { hasText: "按照商品类别设置" }).click();
  await page.getByRole("button", { name: "批量设置上下架", exact: true }).waitFor({ timeout: 10000 });
  const categoryHeaders = await page.locator("#tableHead th").allInnerTexts();
  if (!categoryHeaders.includes("商品数量") || categoryHeaders.includes("商品。")) {
    throw new Error(`类别批量维护的商品数量表头异常：${categoryHeaders.join("|")}`);
  }
  const categoryRow = page.locator("#tableBody tr").filter({ hasText: "Full 二级类" }).first();
  await categoryRow.getByRole("button", { name: "应用设置", exact: true }).click();
  const categoryCommissionField = page.locator("#modalBody [data-field-key='customerCommissionPercent']");
  const categoryCommissionInput = categoryCommissionField.locator("input[type='number']");
  if (await categoryCommissionInput.inputValue() !== "") throw new Error("类别客户佣金比例默认应留空以表示保持不变");
  await categoryCommissionField.locator(".field-control-suffix", { hasText: "%" }).waitFor({ timeout: 10000 });
  const categoryFieldLayout = await page.evaluate(() => {
    const commission = document.querySelector("[data-field-key='customerCommissionPercent']");
    const status = document.querySelector("[data-field-key='status']");
    const commissionControl = commission?.children[1]?.getBoundingClientRect();
    const statusControl = status?.children[1]?.getBoundingClientRect();
    return {
      modalClass: document.querySelector(".modal")?.classList.contains("category-goods-apply-modal"),
      controlTopDelta: Math.abs((commissionControl?.top || 0) - (statusControl?.top || 0))
    };
  });
  if (!categoryFieldLayout.modalClass || categoryFieldLayout.controlTopDelta > 2) {
    throw new Error(`类别应用弹窗第二行字段未对齐：${JSON.stringify(categoryFieldLayout)}`);
  }
  await categoryCommissionField.getByText("输入 5 表示 5%，留空表示保持不变", { exact: true }).waitFor({ timeout: 10000 });
  await categoryCommissionInput.fill("3");
  await page.locator("#modalSave").click();
  const categoryApplyDialog = page.locator("#appDialogBackdrop:not(.hidden):not(.motion-layer-pending)");
  await categoryApplyDialog.waitFor({ timeout: 10000 });
  const categoryApplyMessage = await categoryApplyDialog.locator("#appDialogMessage").innerText();
  if (!categoryApplyMessage.includes("客户佣金比例")) throw new Error(`类别应用确认提示应包含客户佣金比例：${categoryApplyMessage}`);
  await categoryApplyDialog.locator("#appDialogOk").click();
  await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
  const categoryCommissionRates = await page.evaluate(async () => {
    const categoryId = Number(state.goodsMaintainSelectedCategoryId);
    const data = await window.desktopAPI.queryDatabaseList({ module: 'goodsMaintain', filters: { categoryId }, page: 1, pageSize: 200 });
    if (data.total > data.rows.length) throw new Error('Category assertion fixture exceeded its query bound');
    return data.rows.filter((goods) => Number(goods.categoryId) === categoryId).map((goods) => Number(goods.customerCommissionRate));
  });
  if (!categoryCommissionRates.length || categoryCommissionRates.some((rate) => Math.abs(rate - 0.03) > 0.000001)) {
    throw new Error(`类别应用客户佣金比例失败：${JSON.stringify(categoryCommissionRates)}`);
  }
  const categoryCheckbox = page.locator("#tableBody input[type='checkbox']:not(:disabled)").first();
  await categoryCheckbox.waitFor({ timeout: 10000 });
  await categoryCheckbox.check();
  await page.waitForFunction(() => state.goodsMaintainSelectedIds.size > 0, null, { timeout: 10000 });
  const categorySelection = await page.evaluate(() => {
    const selectedIds = [...state.goodsMaintainSelectedIds].map(Number);
    const allGoods = state.data.goods || [];
    const untouched = allGoods.find((goods) => !selectedIds.includes(Number(goods.id)));
    return { selectedIds, untouchedId: Number(untouched?.id || 0), untouchedStatus: untouched?.status || "" };
  });
  if (!categorySelection.selectedIds.length) throw new Error("类别模式勾选后应解析出实际商品 ID");
  await clickButton(page, "批量设置上下架");
  await page.locator("#modalBody select[data-key='status']").selectOption("disabled");
  await saveModal(page);
  const disabledCategoryResult = await page.evaluate(async ({ selectedIds, untouchedId }) => {
    const ids = [...selectedIds, untouchedId].filter(Boolean);
    const data = await window.desktopAPI.queryDatabaseList({ module: 'goodsMaintain', filters: { ids: ids.join(',') }, page: 1, pageSize: Math.max(20, ids.length) });
    return {
      selectedStatuses: data.rows.filter((goods) => selectedIds.includes(Number(goods.id))).map((goods) => goods.status),
      untouchedStatus: data.rows.find((goods) => Number(goods.id) === untouchedId)?.status || ""
    };
  }, categorySelection);
  if (!disabledCategoryResult.selectedStatuses.length || disabledCategoryResult.selectedStatuses.some((status) => status !== "禁用")) {
    throw new Error(`类别模式批量下架未正确更新已选商品：${JSON.stringify(disabledCategoryResult)}`);
  }
  if (categorySelection.untouchedId && disabledCategoryResult.untouchedStatus !== categorySelection.untouchedStatus) {
    throw new Error("类别模式批量下架不应影响未勾选商品");
  }
  await categoryCheckbox.check();
  await clickButton(page, "批量设置上下架");
  await page.locator("#modalBody select[data-key='status']").selectOption("enabled");
  await saveModal(page);
  const restoredCategoryStatuses = await page.evaluate(async (selectedIds) => {
    const data = await window.desktopAPI.queryDatabaseList({ module: 'goodsMaintain', filters: { ids: selectedIds.join(',') }, page: 1, pageSize: Math.max(20, selectedIds.length) });
    return data.rows.map((goods) => goods.status);
  }, categorySelection.selectedIds);
  if (restoredCategoryStatuses.some((status) => status !== "启用")) throw new Error("类别模式应能批量恢复商品在售状态");

  await page.locator(".goods-maintain-radio", { hasText: "按照商品设置" }).click();
  await page.locator("#tableBody", { hasText: "17,000" }).waitFor({ timeout: 10000 });
  const syncOrderButton = page.getByRole("button", { name: "同步商品排序", exact: true });
  await syncOrderButton.click();
  const syncSuccessDialog = page.locator("#appDialogBackdrop:not(.hidden):not(.motion-layer-pending)");
  await syncSuccessDialog.locator("#appDialogTitle").getByText("同步商品排序成功", { exact: true }).waitFor({ timeout: 10000 });
  const syncSuccessMessage = await syncSuccessDialog.locator("#appDialogMessage").innerText();
  if (!syncSuccessMessage.includes("类别优先级") || !syncSuccessMessage.includes("数字尺寸")) {
    throw new Error(`同步商品排序成功提示应说明排序规则：${syncSuccessMessage}`);
  }
  await syncSuccessDialog.locator("#appDialogOk").click();
  await syncSuccessDialog.waitFor({ state: "hidden", timeout: 10000 });

  await page.evaluate(() => {
    globalThis.__fullTestOriginalGoodsOrderSync = mutateDesktopGoodsOrderSync;
    mutateDesktopGoodsOrderSync = async () => {
      throw new Error("模拟商品排序数据库故障");
    };
  });
  try {
    await syncOrderButton.click();
    const syncFailureDialog = page.locator("#appDialogBackdrop:not(.hidden):not(.motion-layer-pending)");
    await syncFailureDialog.locator("#appDialogTitle").getByText("同步商品排序失败", { exact: true }).waitFor({ timeout: 10000 });
    const syncFailureMessage = await syncFailureDialog.locator("#appDialogMessage").innerText();
    if (!syncFailureMessage.includes("模拟商品排序数据库故障")) {
      throw new Error(`同步商品排序失败提示应保留可处理的错误原因：${syncFailureMessage}`);
    }
    await syncFailureDialog.locator("#appDialogOk").click();
    await syncFailureDialog.waitFor({ state: "hidden", timeout: 10000 });
  } finally {
    await page.evaluate(() => {
      mutateDesktopGoodsOrderSync = globalThis.__fullTestOriginalGoodsOrderSync;
      delete globalThis.__fullTestOriginalGoodsOrderSync;
    });
  }

  await page.locator("#tableBody").getByText("编辑", { exact: true }).first().click();
  let editRow = page.locator("#tableBody tr.goods-maintain-edit-row").first();
  await editRow.getByText("保存", { exact: true }).waitFor({ timeout: 10000 });
  const editActionLayout = await editRow.locator(".goods-maintain-row-actions").evaluate((actions) => {
    const buttons = [...actions.querySelectorAll("button")].map((button) => {
      const rect = button.getBoundingClientRect();
      return { text: button.textContent.trim(), top: rect.top, right: rect.right };
    });
    return {
      buttons,
      rowSpread: buttons.length ? Math.max(...buttons.map((button) => button.top)) - Math.min(...buttons.map((button) => button.top)) : 0,
      overflow: actions.scrollWidth - actions.clientWidth
    };
  });
  if (editActionLayout.buttons.map((button) => button.text).join("|") !== "保存|取消|删除"
    || editActionLayout.rowSpread > 1 || editActionLayout.overflow > 1) {
    throw new Error(`行内编辑操作应完整显示保存、取消、删除三个按钮：${JSON.stringify(editActionLayout)}`);
  }
  const editBeforeCancel = await page.evaluate(() => {
    const goods = state.data.goods.find((row) => Number(row.id) === Number(state.goodsMaintainEditingId));
    return { id: Number(goods?.id || 0), warn: Number(goods?.warn || 0) };
  });
  await editRow.locator("input.goods-maintain-warn").fill(String(editBeforeCancel.warn + 77));
  await editRow.getByRole("button", { name: "取消", exact: true }).click();
  await page.locator("#tableBody tr.goods-maintain-edit-row").waitFor({ state: "detached", timeout: 10000 });
  const editAfterCancel = await page.evaluate(async (id) => {
    const data = await window.desktopAPI.queryDatabaseDetail({ module: 'goodsMaintain', rowId: id });
    if (!data.row) throw new Error('Existing goods disappeared during cancelled editing');
    return Number(data.row.warn || 0);
  }, editBeforeCancel.id);
  if (editAfterCancel !== editBeforeCancel.warn) throw new Error("取消行内编辑不应保存输入值");
  await page.locator("#tableBody").getByText("编辑", { exact: true }).first().click();
  editRow = page.locator("#tableBody tr.goods-maintain-edit-row").first();
  await editRow.getByText("保存", { exact: true }).waitFor({ timeout: 10000 });
  if (await page.locator("#tableBody select.goods-maintain-color").first().isEnabled()) {
    throw new Error("已有商品编辑时颜色不应允许修改");
  }
  if (await page.locator("#tableBody select.goods-maintain-size").first().isEnabled()) {
    throw new Error("已有商品编辑时尺寸不应允许修改");
  }
  const sizeOptions = await page.locator("#tableBody select.goods-maintain-size option").allTextContents();
  if (!sizeOptions.includes("-") || !sizeOptions.includes("2") || !sizeOptions.includes("4")) {
    throw new Error(`尺寸选项缺少默认符号或偶数：${sizeOptions.join(",")}`);
  }
  if (!sizeOptions.includes("50") || !sizeOptions.includes("100") || sizeOptions.includes("102")) {
    throw new Error(`尺寸预设最大值应为100：${sizeOptions.join(",")}`);
  }
  if (sizeOptions.some((item) => /^-\d/.test(item) || (Number(item) && Number(item) % 2 !== 0))) {
    throw new Error(`尺寸选项包含负数或奇数：${sizeOptions.join(",")}`);
  }
  await page.locator("#tableBody").getByText("保存", { exact: true }).first().click();
  await page.locator("#tableBody").getByText("编辑", { exact: true }).first().waitFor({ timeout: 10000 });
}

async function passwordFieldToggles(page) {
  const cases = [
    { kind: "sales", key: "mobilePassword", edit: false },
    { kind: "customer", key: "mobilePassword", edit: false },
    { kind: "user", key: "password", edit: false },
    { kind: "sales", key: "mobilePassword", edit: true },
    { kind: "customer", key: "mobilePassword", edit: true },
    { kind: "user", key: "password", edit: true }
  ];
  for (const testCase of cases) {
    await page.evaluate(({ openKind, edit }) => {
      if (openKind === "sales") return openEditor({ entity: "salesReps", id: "salesRepManage" }, edit ? state.data.salesReps[0] : null);
      if (openKind === "customer") return openCustomerEditor({ id: "customerManage" }, edit ? state.data.customers[0] : null);
      return openUserEditor({ id: "userManage" }, edit ? state.data.users[0] : null);
    }, { openKind: testCase.kind, edit: testCase.edit });
    const input = page.locator("#modalBody input[data-key='" + testCase.key + "']");
    await input.waitFor({ timeout: 10000 });
    if (await input.getAttribute("type") !== "password") throw new Error("密码字段应使用密文输入：" + testCase.kind);
    if (testCase.edit && (await input.getAttribute("placeholder")) !== "••••••••") {
      throw new Error("编辑密码字段应显示固定密文占位：" + testCase.kind);
    }
    const toggle = input.locator("..").locator(".field-password-toggle");
    if (await toggle.count() !== 1) throw new Error("密码字段缺少显隐按钮：" + testCase.kind);
    await input.fill("Secret123");
    await toggle.click();
    if (await input.getAttribute("type") !== "text") throw new Error("密码显隐按钮未显示明文：" + testCase.kind);
    await toggle.click();
    if (await input.getAttribute("type") !== "password") throw new Error("密码显隐按钮未恢复密文：" + testCase.kind);
    await page.locator("#modalCancel").click();
    await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
  }
}

async function inventoryDraft(page) {
  await clickMenu(page, "库存维护");
  await clickButton(page, "补货登记");
  const modal = page.locator("#modalBody");
  await page.locator("#modalTitle", { hasText: "补货登记" }).waitFor({ timeout: 10000 });
  await assertWideOperationModal(page, ".modal.inventory-modal", "inventory restock");
  await assertInventoryEntryFits(page);
  await assertInventoryEntryHeadersAligned(page);
  await page.locator("#modalBody").getByText("总条数：").waitFor({ timeout: 10000 });
  await page.locator("#modalBody th", { hasText: "箱号" }).waitFor({ timeout: 10000 });
  if (await page.locator("#modalBody th", { hasText: "商品类别" }).count()) {
    throw new Error("补货登记不应再显示商品类别列");
  }
  if (await modal.locator(".inventory-entry-table tbody tr").count()) {
    throw new Error("补货登记打开时不应自动生成商品明细行");
  }
  await modal.locator("[data-action='add']").click();
  const restockLine = modal.locator(".inventory-entry-table tbody tr").first();
  if (await restockLine.locator("select[data-role='goods']").count()) {
    throw new Error("Inventory goods selector should use cascader, not native select");
  }
  if ((await restockLine.locator("input[data-role='goods']").inputValue()) !== "") {
    throw new Error("补货登记新增行不应默认选中商品");
  }
  await chooseInventoryGoods(restockLine, "Full 类别", "Full 二级类");
  await selectContaining(restockLine.locator("select[data-role='size']"), "26");
  await selectContaining(restockLine.locator("select[data-role='color']"), "NATURE");
  await restockLine.locator("input[data-role='quantity']").fill("5");
  await modal.locator("[data-action='add']").click();
  const secondRestockLine = modal.locator(".inventory-entry-table tbody tr").nth(1);
  await chooseInventoryGoods(secondRestockLine, "Full 类别", "Full 二级类");
  await selectContaining(secondRestockLine.locator("select[data-role='size']"), "24");
  await selectContaining(secondRestockLine.locator("select[data-role='color']"), "NATURE");
  await secondRestockLine.locator("input[data-role='quantity']").fill("3");
  await page.locator("#modalBody").getByText("总条数：8").waitFor({ timeout: 10000 });
  await assertInventoryEntryFits(page);
  await page.locator("#inventoryDraftSave").click();
  await page.locator("#tableBody").getByText("草稿", { exact: true }).first().waitFor();
  const firstInventoryRow = await page.locator("#tableBody tr").first().innerText();
  if (!/INV-\d{8}-\d{5}/.test(firstInventoryRow)) throw new Error(`Unexpected inventory number: ${firstInventoryRow}`);
  const draftOrderNo = firstInventoryRow.match(/INV-\d{8}-\d{5}/)[0];
  const draftRow = page.locator("#tableBody tr").filter({ hasText: draftOrderNo }).first();
  const draftButtonCount = await draftRow.locator("button").count();
  if (draftButtonCount < 4) throw new Error(`Draft inventory row should expose detail/submit/delete/edit actions, got ${draftButtonCount}`);
  if (!/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(firstInventoryRow)) {
    throw new Error(`Inventory maintain date should include time, got: ${firstInventoryRow}`);
  }
  await clickButton(page, "提交");
  await acceptAppDialog(page);
  await confirmInventoryOwner(page, "admin", "full submit");
  await page.locator("#tableBody").getByText("已提交", { exact: true }).first().waitFor();
  const submittedButtonCount = await draftRow.locator("button").count();
  if (submittedButtonCount !== 1) throw new Error(`Submitted inventory row should only expose detail action, got ${submittedButtonCount}`);

  await draftRow.getByRole("button", { name: "详情", exact: true }).click();
  await page.locator("#modalTitle", { hasText: draftOrderNo }).waitFor({ timeout: 10000 });
  const savedSizes = await page.locator(".inventory-move-detail-table tbody tr td:nth-child(2)").allInnerTexts();
  if (JSON.stringify(savedSizes) !== JSON.stringify(["26", "24"])) {
    throw new Error(`Inventory detail should preserve user entry order 26 then 24, got ${JSON.stringify(savedSizes)}`);
  }
  const databaseSizes = await page.evaluate(async (orderNo) => {
    const result = await window.desktopAPI.queryDatabaseList({
      module: "inventoryMoveDetails",
      filters: { orderNo },
      page: 1,
      pageSize: 30
    });
    return (result.rows || []).map((item) => String(item.size || ""));
  }, draftOrderNo);
  if (JSON.stringify(databaseSizes) !== JSON.stringify(["26", "24"])) {
    throw new Error(`Inventory SQLite line_index should preserve entry order, got ${JSON.stringify(databaseSizes)}`);
  }
  await closeModalDialog(page);

  await clickButton(page, "盘点调整");
  await page.locator("#modalTitle", { hasText: "盘点调整" }).waitFor({ timeout: 10000 });
  await assertWideOperationModal(page, ".modal.inventory-modal", "inventory adjustment");
  await assertInventoryEntryFits(page);
  await assertInventoryEntryHeadersAligned(page);
  if (await page.locator("#modalBody .inventory-entry-table tbody tr").count()) {
    throw new Error("盘点调整打开时不应自动生成商品明细行");
  }
  await page.locator("#modalBody [data-action='add']").click();
  const adjustmentLine = page.locator("#modalBody .inventory-entry-table tbody tr").first();
  await chooseInventoryGoods(adjustmentLine, "Full 类别", "Full 二级类");
  await selectContaining(adjustmentLine.locator("select[data-role='size']"), "26");
  await selectContaining(adjustmentLine.locator("select[data-role='color']"), "NATURE");
  if (await page.locator("#modalBody th", { hasText: "箱号" }).count()) {
    throw new Error("盘点调整不应显示箱号列");
  }
  const adjustmentQuantity = adjustmentLine.locator("input[data-role='quantity']");
  await adjustmentQuantity.fill("-2");
  if ((await adjustmentQuantity.inputValue()) !== "-2") {
    throw new Error("盘点调整数量应允许录入负数");
  }
  await page.locator("#modalBody").getByText("总条数：-2").waitFor({ timeout: 10000 });
  await page.locator("#modalSave").click();
  await acceptAppDialog(page);
  await confirmInventoryOwner(page, "admin", "full adjustment");
  await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
}

async function auditBusinessDetails(page) {
  await clickMenu(page, "订单欠款");
  await page.getByRole("button", { name: "明细", exact: true }).first().click();
  await page.locator("#modalBody").getByText("付款时间").waitFor({ timeout: 10000 });
  await closeModalDialog(page);

  await clickMenu(page, "客户欠款");
  const graceRows = await page.locator("#tableBody tr").filter({ hasText: "Grace Beauty" }).count();
  if (graceRows !== 1) throw new Error(`Customer arrears should aggregate duplicate customer records, got ${graceRows} rows`);
  await page.getByRole("button", { name: "详情", exact: true }).first().click();
  await page.locator("#modalTitle", { hasText: "欠款还款" }).waitFor({ timeout: 10000 });
  await page.locator("#modalBody").getByText("欠款订单详情").waitFor({ timeout: 10000 });
  await page.locator("#modalBody").getByRole("button", { name: "还款", exact: true }).first().waitFor({ timeout: 10000 });
  await closeModalDialog(page);

  await clickMenu(page, "每日销售情况统计");
  await page.locator("#stats").getByText("每日销售情况统计", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#stats").getByText("月订单总额（₦）", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#stats").getByText("月应付总额（₦）", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#stats").getByText("当期欠款总额（₦）", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#stats").getByText("实时欠款（₦）", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#stats").getByText("月已付总额（₦）", { exact: true }).waitFor({ timeout: 10000 });
  const yearSelect = page.locator("#stats select").nth(0);
  const monthSelect = page.locator("#stats select").nth(1);
  await yearSelect.waitFor({ timeout: 10000 });
  const yearOptions = await yearSelect.locator("option").allTextContents();
  if (!yearOptions.includes("2026")) throw new Error("Daily sales year filter should include data year 2026");
  if (yearOptions.includes("2025")) throw new Error("Daily sales year filter should not show years before the earliest data year");
  await yearSelect.selectOption({ label: "2026" });
  await monthSelect.selectOption({ value: "05" });
  await clickButton(page, "查询");
  if (await page.getByRole("button", { name: "明细", exact: true }).count()) {
    throw new Error("Daily sales summary rows should not show order-level 明细 buttons");
  }
  await page.getByRole("button", { name: "详情", exact: true }).first().click();
  await page.locator("#modalTitle", { hasText: "每日销售详情" }).waitFor({ timeout: 10000 });
  await page.locator("#modalBody").getByText("商品名称").waitFor({ timeout: 10000 });
  await page.locator("#modalBody").getByText("NATURE").first().waitFor({ timeout: 10000 });
  await closeModalDialog(page);

  await clickMenu(page, "账户信息");
  await page.getByRole("button", { name: "退货详情", exact: true }).first().click();
  await page.locator("#modalTitle", { hasText: "详情" }).waitFor({ timeout: 10000 });
  await page.locator("#modalBody").getByText("工单编号").waitFor({ timeout: 10000 });
  await closeModalDialog(page);

  await clickMenu(page, "佣金统计");
  await page.getByRole("button", { name: "详情", exact: true }).first().click();
  await page.locator("#modalTitle", { hasText: "佣金详情" }).waitFor({ timeout: 10000 });
  await page.locator("#modalBody").getByText("已赚取佣金", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#modalBody").getByRole("button", { name: "查看完整账本", exact: true }).click();
  await page.locator("#modalTitle", { hasText: "佣金账本" }).waitFor({ timeout: 10000 });
  await page.locator("#modalBody").getByText("计佣基数", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#modalBody").getByText("事件", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#modalClose").click();

  await clickMenu(page, "库存情况");
  await page.getByText("总价值", { exact: true }).first().waitFor({ timeout: 10000 });
  await page.locator("thead").getByText("NATURE", { exact: true }).first().waitFor({ timeout: 10000 });

  await clickMenu(page, "库存维护");
  await page.getByRole("button", { name: "详情", exact: true }).first().click();
  await page.locator("#modalTitle", { hasText: "库存维护详情" }).waitFor({ timeout: 10000 });
  await page.locator("#modalBody").getByText("商品总数量").waitFor({ timeout: 10000 });
  await page.locator(".inventory-move-summary").waitFor({ timeout: 10000 });
  await page.locator(".inventory-move-detail-table-wrap").waitFor({ timeout: 10000 });
  if (await page.locator("#modalSave:visible").count()) throw new Error("Inventory detail should not show a misleading save button");
  const inventoryDetailLayout = await page.locator(".inventory-move-summary").evaluate((node) => ({
    display: getComputedStyle(node).display,
    columns: getComputedStyle(node).gridTemplateColumns,
    background: getComputedStyle(node).backgroundColor
  }));
  if (inventoryDetailLayout.display !== "grid" || inventoryDetailLayout.columns.split(" ").length < 3) {
    throw new Error(`Inventory detail summary should use the compact grid layout: ${JSON.stringify(inventoryDetailLayout)}`);
  }
  await closeModalDialog(page);
}

async function auditMerchandisingPeriod(page) {
  await clickMenu(page, "商品销售情况统计");
  await page.locator("#stats").getByText("商品销售情况统计", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#stats").getByText("商品销售情况列表", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#stats").getByText("订单/应付总额", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#stats").getByText("订单/商品总数", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#stats").getByText("周期/实时欠款", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#stats .month-picker-trigger").waitFor({ timeout: 10000 });
  await page.locator("#tableHead").getByText("商品名称", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#tableHead").getByText("同尺寸小计", { exact: true }).waitFor({ timeout: 10000 });
  if (await page.locator("#tableHead").getByText("统计日期", { exact: true }).count()) {
    throw new Error("商品销售情况统计不应显示统计日期列");
  }
  if (await page.locator("#tableHead").getByText("商品品类", { exact: true }).count()) {
    throw new Error("商品销售情况统计表头应显示商品名称");
  }
}

async function auditSalesRankingPeriod(page) {
  await seedSalesRankingMetricData(page);
  await clickMenu(page, "商品销售排行");
  const periodSelect = rankingPeriodSelect(page);
  await periodSelect.waitFor({ timeout: 10000 });
  const options = await periodSelect.locator("option").allTextContents();
  for (const item of ["总榜", "按日", "按周", "按月", "按年"]) {
    if (!options.includes(item)) throw new Error(`Missing sales ranking period option ${item}`);
  }
  const metricOptions = await rankingMetricSelect(page).locator("option").allTextContents();
  for (const item of ["销售数量", "销售额"]) {
    if (!metricOptions.includes(item)) throw new Error(`Missing sales ranking metric option ${item}`);
  }
  await page.getByText("排行范围", { exact: true }).first().waitFor({ timeout: 10000 });
  await page.locator("#tableBody").getByText("总榜", { exact: true }).first().waitFor({ timeout: 10000 });
  await page.getByText("排名", { exact: true }).first().waitFor({ timeout: 10000 });
  await assertRankingMonthPickerCanChangeYear(page);
  await chooseRankingPeriod(page, "总榜");
  await rankingMetricSelect(page).selectOption({ label: "销售数量" });
  await clickButton(page, "查询");
  await page.waitForFunction(() => document.querySelector('#tableBody tr td:nth-child(3)')?.textContent === 'Ranking Qty Star', null, { timeout: 10000 });
  let topGoods = await page.locator("#tableBody tr").first().locator("td").nth(2).innerText();
  if (topGoods !== "Ranking Qty Star") throw new Error(`Sales quantity ranking should preserve the stored name Ranking Qty Star, got ${topGoods}`);

  await rankingMetricSelect(page).selectOption({ label: "销售额" });
  await clickButton(page, "查询");
  await page.waitForFunction(() => document.querySelector('#tableBody tr td:nth-child(3)')?.textContent === 'Ranking Amount Star', null, { timeout: 10000 });
  topGoods = await page.locator("#tableBody tr").first().locator("td").nth(2).innerText();
  if (topGoods !== "Ranking Amount Star") throw new Error(`Sales amount ranking should preserve the stored name Ranking Amount Star, got ${topGoods}`);

  await chooseRankingPeriod(page, "按日", "2026-05-30");
  await clickButton(page, "查询");
  await page.getByText("排行日期", { exact: true }).first().waitFor({ timeout: 10000 });
  await page.locator("#tableBody").getByText("2026-05-30", { exact: true }).first().waitFor({ timeout: 10000 });

  await chooseRankingPeriod(page, "按周", "2026-W22");
  await clickButton(page, "查询");
  await page.getByText("排行周", { exact: true }).first().waitFor({ timeout: 10000 });
  await page.locator("#tableBody tr").filter({ hasText: "2026-W22" }).first().waitFor({ timeout: 10000 });

  await chooseRankingPeriod(page, "按月", "2026-05");
  await clickButton(page, "查询");
  await page.getByText("排行月份", { exact: true }).first().waitFor({ timeout: 10000 });
  await page.locator("#tableBody").getByText("2026-05", { exact: true }).first().waitFor({ timeout: 10000 });

  await chooseRankingPeriod(page, "按年", "2026");
  await rankingMetricSelect(page).selectOption({ label: "销售额" });
  await clickButton(page, "查询");
  await page.getByText("排行年份", { exact: true }).first().waitFor({ timeout: 10000 });
  await page.locator("#tableBody").getByText("2026", { exact: true }).first().waitFor({ timeout: 10000 });
}

async function auditYearPurchaseRanking(page) {
  await clickMenu(page, "客户购买排行");
  await page.locator("#stats").getByText("客户购买排行", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#stats").getByText("订单总额").first().waitFor({ timeout: 10000 });
  await page.locator("#stats").getByText("总收款").first().waitFor({ timeout: 10000 });
  if (await page.locator("#filters select").count()) throw new Error("客户购买排行不应显示旧的通用状态筛选框");
  const yearSelect = page.locator("#stats .year-ranking-controls select").nth(1);
  await yearSelect.selectOption({ label: "2026" });
  await page.locator("#tableBody").getByText("Full Customer", { exact: true }).first().waitFor({ timeout: 10000 });
  await page.locator("#tableBody tr").first().locator("td").nth(5).waitFor({ timeout: 10000 });
}

async function auditSalesRepStatsLayout(page) {
  await clickMenu(page, "提成统计");
  await page.locator("#stats").getByText("销售代表业绩统计", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#stats").getByText("统计周期", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#stats .month-picker-trigger").waitFor({ timeout: 10000 });
  await page.locator("#stats").getByText("有效业绩总额", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#stats").getByText("提成总额", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("th", { hasText: "业绩总额" }).waitFor({ timeout: 10000 });
  await page.locator("th", { hasText: "提成总额" }).waitFor({ timeout: 10000 });
  if (await page.getByRole("button", { name: "立即更新", exact: true }).count()) {
    throw new Error("提成统计 should use page-level 查询/重置 instead of 立即更新");
  }
  await chooseVisibleMonth(page, "#stats .month-picker-trigger", "2025-01");
  await clickButton(page, "查询");
  await page.locator("#tableBody").getByText("暂无数据", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#stats").getByText("₦ 0", { exact: true }).first().waitFor({ timeout: 10000 });
}

async function auditFiltersAndRepayment(page) {
  await clickMenu(page, "销售订单明细");
  const expectFilterSuggestions = async (input, label) => {
    const listId = await input.getAttribute("list");
    if (listId) {
      const optionCount = await page.locator(`datalist#${listId} option`).count();
      if (!optionCount) throw new Error(`${label} datalist should contain existing suggestions`);
      return;
    }
    await input.click();
    const option = page.locator(".smart-select-panel:not(.hidden) .smart-select-option").first();
    await option.waitFor({ timeout: 10000 }).catch(async () => {
      const debug = await input.evaluate((node) => {
        const smartRoot = node.closest(".smart-select");
        return {
          placeholder: node.getAttribute("placeholder"),
          tag: node.tagName,
          value: node.value,
          hasSmartRoot: Boolean(smartRoot),
          smartOptionCount: smartRoot?.__smartOptions?.length || 0,
          smartOptions: (smartRoot?.__smartOptions || []).slice(0, 10).map((item) => item.label || item.value),
          panelHidden: smartRoot?.__smartPanel?.classList.contains("hidden"),
          panelText: smartRoot?.__smartPanel?.textContent || "",
          salesReps: (window.state?.data?.salesReps || []).map((item) => item.name).slice(0, 10),
          customers: (window.state?.data?.customers || []).map((item) => ({ name: item.name, salesRep: item.salesRep })).slice(0, 10)
        };
      }).catch((error) => ({ error: error.message || String(error) }));
      throw new Error(`${label} filter should expose smart suggestions: ${JSON.stringify(debug)}`);
    });
  };
  const rangeTrigger = page.locator("#stats .date-range-trigger").first();
  await rangeTrigger.waitFor({ timeout: 10000 });
  const defaultRange = await rangeTrigger.innerText();
  if (!/\d{4}-\d{2}-\d{2}/.test(defaultRange)) throw new Error(`Order detail should show default date range, got ${defaultRange}`);
  const customerInput = page.locator("#stats input[placeholder='客户名称']");
  await setStatsDateRange(page, "2026-05-31", "2026-05-31");
  await clickButton(page, "查询");
  await page.locator("#tableBody").getByText("Full Customer", { exact: true }).waitFor({ state: "detached", timeout: 10000 }).catch(async () => {
    const tableText = await page.locator("#tableBody").innerText().catch(() => "");
    throw new Error(`Non-accounting date filter should hide Full Customer. Table: ${tableText.slice(0, 500)}`);
  });
  if (!page.__fullAccountingDate) throw new Error("Full order accounting date fixture is missing.");
  await setStatsDateRange(page, page.__fullAccountingDate, page.__fullAccountingDate);
  await customerInput.fill("Full Customer");
  if (await page.locator("#tableBody").getByText("Full Customer", { exact: true }).count()) {
    throw new Error("Order detail filters should wait for 查询 before applying changed date/customer");
  }
  const orderInput = page.locator("#stats input[placeholder='订单编号']");
  await expectFilterSuggestions(orderInput, "Order");
  const salesRepInput = page.locator("#stats input[placeholder='销售代表']");
  await expectFilterSuggestions(salesRepInput, "Sales rep");
  const arrearsSelectOptions = await page.locator("#stats select").first().locator("option").allTextContents();
  for (const item of ["全部", "是", "否"]) {
    if (!arrearsSelectOptions.includes(item)) throw new Error(`Arrears filter missing ${item}`);
  }
  await clickButton(page, "查询");
  await page.locator("#tableBody").getByText("Full Customer", { exact: true }).first().waitFor({ timeout: 10000 });
  if (await page.locator("#tableBody").getByText("Grace Beauty", { exact: true }).count()) {
    throw new Error("Filters should apply after clicking 查询");
  }
  await clickButton(page, "重置");
  await page.locator("#tableBody").getByText("Full Customer", { exact: true }).first().waitFor({ timeout: 10000 });

  await clickMenu(page, "订单欠款");
  await page.getByRole("button", { name: "还款", exact: true }).first().click();
  await page.locator("#modalTitle", { hasText: "欠款还款" }).waitFor({ timeout: 10000 });
  await page.locator("#modalBody input[data-role='debt-amount']").first().fill("100");
  await page.locator("#modalBody button[data-role='debt-submit']").first().click();
  await acceptAppDialog(page);
  await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });

  await clickMenu(page, "客户欠款");
  if (await page.locator("#tableBody").getByRole("button", { name: "还款", exact: true }).count()) {
    throw new Error("Customer arrears list should only expose 详情 at the outer level");
  }
  await page.getByRole("button", { name: "详情", exact: true }).first().click();
  await page.locator("#modalBody").getByRole("button", { name: "还款", exact: true }).first().waitFor({ timeout: 10000 });
  await closeModalDialog(page);
}

async function auditContextualFilterOptions(page) {
  await clickMenu(page, "订单创建与收款");
  if (await page.locator("#filters").locator("input, select, button").count()) {
    throw new Error("Merged order collection page should not render the old query/status filter row");
  }
  if (!(await page.locator("#stats .order-money-search").count())) {
    throw new Error("Merged order collection page should render the quick unpaid order search box");
  }

  await clickMenu(page, "商品维护");
  const goodsFilterLabels = await page.locator("#filters .filter-control").evaluateAll((nodes) => nodes.map((node) => node.dataset.filterLabel || ""));
  const expectedGoodsFilterLabels = ["商品名称", "颜色", "尺寸", "折扣", "库存报警", "是否宣传", "状态"];
  if (JSON.stringify(goodsFilterLabels.slice(0, expectedGoodsFilterLabels.length)) !== JSON.stringify(expectedGoodsFilterLabels)) {
    throw new Error(`Goods filters order mismatch: ${JSON.stringify(goodsFilterLabels)}`);
  }
  const goodsFilterOptions = await page.locator('#filters .filter-control[data-filter-label="状态"] select').locator("option").allTextContents();
  for (const item of ["全部", "在售", "下架"]) {
    if (!goodsFilterOptions.includes(item)) throw new Error(`Goods status filter missing ${item}`);
  }

  for (const menuName of ["价格历史", "库存历史"]) {
    await clickMenu(page, menuName);
    const productPicker = page.locator("#filters .category-filter-picker.history-filter-product .category-cascader-trigger");
    if (!(await productPicker.count())) {
      throw new Error(`${menuName} should reuse the category cascader product filter`);
    }
  }

  await clickMenu(page, "库存维护");
  const inventoryOptions = await page.locator("#filters select").first().locator("option").allTextContents();
  for (const item of ["全部", "草稿", "已提交", "已完成", "进货", "库存", "扣减"]) {
    if (!inventoryOptions.includes(item)) throw new Error(`Inventory status filter missing ${item}`);
  }
  if (inventoryOptions.includes("入库")) throw new Error("Inventory status filter should show 库存 instead of old 入库");
}

async function systemCrud(page) {
  const hiddenModules = await page.evaluate(() => ({
    allowed: allowedModules().map((item) => item.id),
    hidden: state.modules.filter((item) => item.hidden).map((item) => item.id),
    menuText: [...document.querySelectorAll(".menu-item")].map((item) => item.textContent.trim())
  }));
  for (const [id, title] of [["deviceManage", "设备管理"], ["financialRules", "财务规则设置"]]) {
    if (!hiddenModules.hidden.includes(id) || hiddenModules.allowed.includes(id) || hiddenModules.menuText.includes(title)) {
      throw new Error(`${title} should remain compatibility-only and hidden from the desktop workspace`);
    }
  }

  await page.evaluate(async () => {
    await mutateDesktopSystemRecordSave({
      entity: "configs",
      name: "Full Legacy Config",
      code: "full_legacy_config",
      value: "enabled",
      type: "text",
      remark: "legacy custom config",
      moduleId: "configManage"
    });
  });

  await clickMenu(page, "配置管理");
  const configActionLabels = await page.locator("#actions button").allTextContents();
  if (configActionLabels.some((label) => ["添加", "新增配置"].includes(label.trim())) || !configActionLabels.some((label) => label.includes("同步配置缓存"))) {
    throw new Error(`配置管理 should only expose cache synchronization: ${JSON.stringify(configActionLabels)}`);
  }

  const systemRow = page.locator("#tableBody tr").filter({ hasText: "sys_default" }).first();
  await systemRow.waitFor({ timeout: 10000 });
  if (await systemRow.getByRole("button", { name: "删除", exact: true }).count()) {
    throw new Error("Built-in configuration rows must not render a delete action");
  }
  await systemRow.getByRole("button", { name: "编辑", exact: true }).click();
  for (const key of ["name", "code", "type", "remark"]) {
    if (!(await page.locator(`#modalBody [data-key='${key}']`).first().isDisabled())) {
      throw new Error(`Built-in configuration field ${key} must be locked`);
    }
  }
  const systemValue = page.locator("#modalBody [data-key='value']").first();
  if (await systemValue.isDisabled()) throw new Error("Built-in configuration value must remain editable");
  await systemValue.fill("off");
  await saveModal(page);
  await systemRow.filter({ hasText: "off" }).waitFor({ timeout: 10000 });

  const customRow = page.locator("#tableBody tr").filter({ hasText: "Full Legacy Config" }).first();
  await customRow.waitFor({ timeout: 10000 });
  await customRow.getByRole("button", { name: "编辑", exact: true }).click();
  const customValue = page.locator("#modalBody [data-key='value']").first();
  await customValue.fill("updated");
  await saveModal(page);
  await customRow.filter({ hasText: "updated" }).waitFor({ timeout: 10000 });
  await customRow.getByRole("button", { name: "删除", exact: true }).click();
  await acceptAppDialog(page, "删除");
  await customRow.waitFor({ state: "detached", timeout: 10000 });

  await clickMenu(page, "颜色管理");
  await clickButton(page, "新增颜色");
  const inputs = page.locator("#modalBody input");
  await inputs.nth(0).fill("FULL-COLOR");
  await inputs.nth(1).fill("99");
  await inputs.nth(2).fill("full");
  await saveModal(page);
  const colorRow = page.locator("#tableBody tr").filter({ hasText: "FULL-COLOR" }).first();
  await colorRow.waitFor({ timeout: 10000 });
  const colorActionStyles = await colorRow.locator(".color-management-actions .category-action").evaluateAll((buttons) => buttons.map((button) => {
    const style = window.getComputedStyle(button);
    return {
      height: Number.parseFloat(style.height),
      paddingLeft: Number.parseFloat(style.paddingLeft),
      borderRadius: Number.parseFloat(style.borderRadius)
    };
  }));
  if (colorActionStyles.length !== 4 || colorActionStyles.some((style) => style.height < 26 || style.paddingLeft < 8 || style.borderRadius < 13)) {
    throw new Error("颜色管理操作按钮未复用商品类别维护的胶囊按钮尺寸");
  }
}

async function permissions(page) {
  await clickMenu(page, "角色管理");
  await clickButton(page, "添加");
  await fillModalValues(page, {
    name: "Full Limited",
    code: "full_limited",
    scope: "指定销售代表",
    remark: "limited"
  });
  const checks = page.locator(".permission-box input");
  if (await page.locator(".permission-box input[value='deviceManage'], .permission-box input[value='financialRules']").count()) {
    throw new Error("Hidden compatibility modules must not appear in role permissions");
  }
  const count = await checks.count();
  for (let i = 0; i < count; i++) await checks.nth(i).uncheck();
  await checks.first().check();
  await saveModal(page);
  await page.locator("#tableBody tr").filter({ hasText: "Full Limited" }).first().waitFor({ timeout: 10000 });

  await clickMenu(page, "用户管理");
  await clickButton(page, "添加");
  await fillModalValues(page, {
    nickname: "Full User",
    username: "full_user",
    password: "full123",
    phone: "123",
    remark: "limited"
  });
  await page.locator("#modalBody select").nth(0).selectOption({ label: "Full Limited" });
  await page.locator("#modalBody select").nth(1).selectOption({ label: "启用" });
  await saveModal(page);
  await page.locator("#tableBody tr").filter({ hasText: "Full User" }).first().waitFor({ timeout: 10000 });
}

async function exportImport(page) {
  // The earlier aggregation scenario deliberately added an unreferenced duplicate
  // customer. Remove that fixture before exporting a sealed schema 7 snapshot.
  await page.evaluate(async(fixture)=>{
    const seen=new Set(),removed=[];
    fixture.customers=fixture.customers.filter(customer=>{
      const key=String(customer.name || "").trim().toLowerCase();
      if(seen.has(key)){removed.push(customer.id);return false;}
      seen.add(key);return true;
    });
    if(!removed.length)return;
    if(fixture.orders.some(order=>removed.includes(order.customerId)))throw new Error("Duplicate fixture is unexpectedly referenced by an order.");
    await window.desktopAPI.saveAppState(fixture,{action:"test-fixture-import",baseRevision:Number(fixture.__revision)});
    await load({ full: false });
  }, await completeFixtureState(page));
  await page.evaluate(() => {
    state.data.customers.push({
      id: 999999,
      name: "Renderer Tampered Export Customer",
      phone: "",
      address: "",
      salesRep: "",
      returnBalance: 0,
      commissionBalance: 0
    });
  });
  await clickMenu(page, "数据管理");
  await clickButton(page, "导出完整 JSON");
  await acceptAppDialog(page, "导出明文 JSON");
  await page.waitForFunction(() => window.__lastExportPath, null, { timeout: 10000 });
  const exportPath = await page.evaluate(() => window.__lastExportPath);
  if (!fs.existsSync(exportPath)) throw new Error("Export file was not saved");
  const exported = JSON.parse(fs.readFileSync(exportPath, "utf8"));
  const exportedCustomers = exported.snapshot?.data?.customers || exported.data?.customers || [];
  if (exportedCustomers.some((customer) => customer.name === "Renderer Tampered Export Customer")) {
    throw new Error("Export should use main-process state, not unsaved renderer memory.");
  }

  const importBackup = JSON.parse(JSON.stringify(exported));
  if (importBackup.data?.customers) {
    const seenCustomers = new Set();
    importBackup.data.customers = importBackup.data.customers.filter((customer) => {
      const key = String(customer.name || "").trim().toLowerCase();
      if (!key || seenCustomers.has(key)) return false;
      seenCustomers.add(key);
      return true;
    });
  }
  const importPreview = await page.evaluate(async (backup) => {
    const payload = {
      ...([7, 8, 9, 10].includes(backup.schemaVersion) ? backup : { data: backup.data || backup }),
      ...(Object.prototype.hasOwnProperty.call(backup, "ai") ? { ai: backup.ai } : {}),
      fileName: "full-test-export.json",
      baseRevision: Number(state.data.__revision || 0)
    };
    return window.desktopAPI.previewImport(payload);
  }, importBackup);
  if (!importPreview?.canCommit) throw new Error(`Import preview should be valid: ${JSON.stringify(importPreview?.report || {})}`);
  await page.evaluate((previewToken) => window.desktopAPI.commitImport({ previewToken }), importPreview.previewToken);
  await page.reload(); await login(page);
  await page.locator("#pageTitle").waitFor({ timeout: 10000 });
}

(async () => {
  const app = await electron.launch({
    executablePath: electronPath,
    args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${testChromeUserData}`, cwd],
    cwd,
    env: { ...process.env, BUSINESS_MANAGER_USER_DATA: testUserData, BUSINESS_MANAGER_DISABLE_GPU: "1", BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1", BUSINESS_MANAGER_EXPORT_DIR: artifactDir }
  });
  fullTestApplication = app;
  let page = null;
  let primaryError = null;
  try {
    page = await app.firstWindow();
    await page.setViewportSize({ width: 1560, height: 960 });
    await page.waitForFunction(() => window.innerWidth >= 1560 && window.innerHeight >= 900, null, { timeout: 3000 });
    page.setDefaultTimeout(10000);
    page.on('pageerror',error=>coverage.pageErrors.push(error.message));
    trackPopups(page);
    page.__dialogMessages = [];
    page.on("dialog", async (dialog) => {
      page.__dialogMessages.push(dialog.message());
      await dialog.accept().catch(() => {});
    });
    await login(page);
    await injectDuplicateSeedCustomer(page);
    for(const operation of [assertAllMenusOpen,addCustomer,assertDuplicateCustomerRejected,auditCustomerDedupAndDeleteProtection,
      addCategoryAndGoods,addOrderCollectPrint,addReturn,batchGoods,passwordFieldToggles,inventoryDraft,auditBusinessDetails,
      auditMerchandisingPeriod,auditSalesRankingPeriod,auditYearPurchaseRanking,auditSalesRepStatsLayout,auditFiltersAndRepayment,
      auditContextualFilterOptions,systemCrud,permissions,exportImport]) {
      const record={name:operation.name,startedAt:new Date().toISOString(),passed:false};
      coverage.functions.push(record);saveCoverage();
      try {await operation(page);record.passed=true;}
      catch(error){record.error=error.stack;throw error;}
      finally{record.completedAt=new Date().toISOString();saveCoverage();}
    }
    if(coverage.pageErrors.length)throw new Error('Renderer errors during full workflows: '+coverage.pageErrors.join(' | '));
  } catch (error) {
    primaryError=error;
    const evidenceDirectory = process.env.BUSINESS_MANAGER_TEST_EVIDENCE_DIR;
    if (evidenceDirectory && page) {
      try {
        fs.mkdirSync(evidenceDirectory, { recursive: true });
        await page.screenshot({ path: path.join(evidenceDirectory, "failure.png"), fullPage: true }).catch(() => {});
        const view = await page.evaluate(() => ({
          title: document.querySelector("#pageTitle")?.textContent,
          activeModule: typeof state === "undefined" ? null : state.activeModuleId,
          revision: typeof state === "undefined" ? null : state.data?.__revision,
          body: document.body.innerText.slice(0, 50000)
        })).catch(captureError => ({ captureError: captureError.message }));
        fs.writeFileSync(path.join(evidenceDirectory, "failure.json"), JSON.stringify({ error: error.stack, view, dialogs: page.__dialogMessages || [] }, null, 2) + "\n");
      } catch (captureError) { console.warn("Full-test failure evidence could not be saved:", captureError.message); }
    }
    throw error;
  } finally {
    await finalizeTestResources({error:primaryError,
      close:[()=>page?withTimeout(closeTrackedPopups(page),3000):undefined,()=>closeTestApplication(app)],
      evidence:coverage,saveEvidence:saveCoverage,
      cleanup:()=>{removeDir(testUserData);removeDir(testChromeUserData);removeDir(artifactDir);}});
  }
})().then(() => {
  coverage.passed=true;saveCoverage();
  console.log('FULL_TEST_COVERAGE '+path.join(coverageDirectory,'result.json'));
  console.log('FULL_TEST_PASS');
  process.exit(0);
}).catch((error) => {
  console.error(error);
  process.exit(1);
});
