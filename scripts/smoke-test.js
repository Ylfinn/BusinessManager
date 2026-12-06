const fs = require("fs");
const path = require("path");
const { uniqueTestDir, removeDir, withTimeout, closeTestApplication } = require("./test-paths");
const { waitForAsyncPagePredicate, waitForRenderedPage } = require("./test-page-poll");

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
const testUserData = uniqueTestDir("test-user-data-smoke");
const testChromeUserData = uniqueTestDir("test-user-data-smoke-chrome");
removeDir(testUserData);
removeDir(testChromeUserData);
let collectedSmokeOrderNo = "";

function installSmokeSnapshotCapture() {
  window.__captureSmokeSnapshot = async fields => {
    const snapshot = JSON.parse(JSON.stringify(fields));
    // The renderer keeps only recent audit rows. Restoring a fixture from
    // that cache would delete earlier SQL audit evidence from this test run.
    const audit = await window.desktopAPI.queryDatabaseList({ module: 'auditLog', page: 1, pageSize: 200 });
    if (!Array.isArray(audit.rows) || Number(audit.total) > audit.rows.length) {
      throw new Error('Smoke audit fixture exceeds its bounded snapshot; refusing a partial restore.');
    }
    snapshot.data.auditLog = audit.rows;
    snapshot.data.counts = { ...(snapshot.data.counts || {}), auditLog: Number(audit.total) };
    return snapshot;
  };
}

function localDate() {
  const date = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function monthOffset(offset) {
  const date = new Date();
  date.setDate(1);
  date.setMonth(date.getMonth() - offset);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
}

function assertDesktopDisplayRegressionSource() {
  const appJs = fs.readFileSync(path.join(cwd, "src", "renderer", "app.js"), "utf8");
  const aiCenterJs = fs.readFileSync(path.join(cwd, "src", "renderer", "ai-center.js"), "utf8");
  const stylesCss = fs.readFileSync(path.join(cwd, "src", "renderer", "styles.css"), "utf8");
  const storeJs = fs.readFileSync(path.join(cwd, "src", "store.js"), "utf8");
  const mobileOrderJs = fs.readFileSync(path.join(cwd, "src", "shared", "mobile-order.js"), "utf8");
  const mainJs = fs.readFileSync(path.join(cwd, "src", "main.js"), "utf8");
  const preloadJs = fs.readFileSync(path.join(cwd, "src", "preload.js"), "utf8");
  const moduleConfigJs = fs.readFileSync(path.join(cwd, "src", "renderer", "module-config.js"), "utf8");
  const mobileJs = fs.readFileSync(path.join(cwd, "src", "mobile", "mobile.js"), "utf8");
  const forbidden = [
    "原订。",
    "请输入订单号关键。",
    "自动生。",
    'categoryAction("字典。"',
    'actionPrefix: "字典。"',
    'td.textContent = "暂无字典。"',
    "高风。",
    "字典。·",
    "字典项名称/th>",
    "字典项编码/th>",
    "优先级/th>",
    "\"Total \" +",
    "\"Preview \" +",
    "+ \" rows\"",
    "+ \" items\"",
    "row.expanded ? \"<\"",
    "expanded ? \"<\"",
    "Synced ",
    "[\"categoryName\", \"商品类别\"], [\"name\", \"名称\"]"
  ];
  const leftovers = forbidden.filter((needle) => appJs.includes(needle) || stylesCss.includes(needle) || storeJs.includes(needle));
  if (leftovers.length) {
    throw new Error(`Desktop display source should not contain known old labels/English counters: ${leftovers.join(", ")}`);
  }
  const expandedToggleCount = (appJs.match(/classList\.toggle\("expanded"/g) || []).length;
  if (
    !appJs.includes('label: "原订单"')
    || !appJs.includes('placeholder: "请输入原订单号"')
    || !appJs.includes('count.textContent = "共 " + reportRowsTotal(rows) + " 条"')
    || !appJs.includes('label: "每页 " + value + " 行"')
    || !appJs.includes('orderManageButton("选择月份", "ghost", () => openReportMonthShortcut(definition.id))')
    || !appJs.includes('function renderReportColumns(definition)')
    || !appJs.includes('report-column-disclosure')
    || !appJs.includes("scheduleReportPreviewRefresh(definition.id")
    || !appJs.includes("refreshReportCardPreview(definition.id")
    || !appJs.includes("reportDateRangeFilter(definition")
    || !appJs.includes('dom.tableWrap.classList.remove("data-management-hidden")')
    || !appJs.includes("renderTaskIsCurrent(renderToken, expectedModuleId)")
    || !aiCenterJs.includes("mountVersion")
    || !aiCenterJs.includes("mountIsCurrent(version, container)")
    || !stylesCss.includes(".report-filter-field .date-range-trigger")
    || !stylesCss.includes(".date-picker-popover")
    || !appJs.includes('addActionButton("新增颜色", "primary"')
    || !appJs.includes('td.textContent = "暂无颜色"')
    || !appJs.includes("return goodsFullDisplayName(row);")
    || !appJs.includes("async function saveAllGoodsMaintainDrafts")
    || !appJs.includes("state.data.configs = SYSTEM_CONFIG_DEFINITIONS.map")
    || !appJs.includes("mutateDesktopGoodsBatchAdd")
    || !appJs.includes("async function confirmGoodsMaintainDraftExit")
    || !appJs.includes("待保存商品")
    || expandedToggleCount < 3
    || !stylesCss.includes(".goods-maintain-tree-toggle.expanded")
    || !stylesCss.includes(".category-toggle.expanded")
    || !stylesCss.includes("transform: rotate(90deg);")
    || !stylesCss.includes("minmax(225px, 1.45fr)")
    || !appJs.includes('goodsManage: [["id", "序号"], ["displayName", "商品名称"')
    || !appJs.includes("goodsFullDisplayName(row)")
    || !appJs.includes("historyGoodsNameDisplay")
    || !appJs.includes("allowDatabaseGoodsOptions: () => !text(sourceOrderSelect?.value).trim()")
    || !stylesCss.includes(".collection-pay-group input[type=\"radio\"]")
    || !stylesCss.includes("background: transparent;")
    || !stylesCss.includes(".goods-maintain-edit-row .goods-maintain-size")
    || !appJs.includes("sortedOrderLineItems(order.items).map")
    || !appJs.includes("sort((left, right) => compareGoodsOrder(left.sortGoods, right.sortGoods))")
    || !appJs.includes("sort((left, right) => compareOrderLineItems(left.item, right.item))")
    || !stylesCss.includes(".inventory-move-summary")
    || !stylesCss.includes("grid-template-columns: repeat(4, minmax(0, 1fr));")
    || !storeJs.includes("goodsPriceHistory")
    || !storeJs.includes("goods_price_history.goods_name")
    || !storeJs.includes("displayName: displayName")
    || !mobileOrderJs.includes("function normalizeRecordItemOrder")
    || !storeJs.includes("function goodsCanonicalColorValueSql")
    || !appJs.includes('panel.setAttribute("role", "listbox")')
    || !appJs.includes('input.setAttribute("role", "combobox")')
    || !appJs.includes('trigger.setAttribute("role", "combobox")')
    || !appJs.includes('root.__smartAnchor?.setAttribute("aria-expanded", "true")')
    || !appJs.includes('root.__smartAnchor?.setAttribute("aria-activedescendant", node.id)')
  ) {
    throw new Error("Desktop display source should include Chinese labels, stable arrows/radios, full goods names, canonical goods ordering, and compact responsive controls.");
  }
  if (!appJs.includes("function showCloudAccess()")
    || !appJs.includes("async function renderCloudServicePage")
    || !stylesCss.includes(".cloud-access-overlay")
    || !moduleConfigJs.includes('adminOnly: true')
    || !moduleConfigJs.includes('alwaysAllowed: true')
    || !mainJs.includes("createUpdateService")
    || !mainJs.includes("assertUpdateBusinessWriteAllowed")
    || !mainJs.includes("function initialWindowSize()")
    || !mainJs.includes("Math.min(1560, availableWidth)")
    || !mainJs.includes("Math.min(960, availableHeight)")
    || !preloadJs.includes("checkForUpdates")
    || !preloadJs.includes("restoreCloudBackup")
    || mobileJs.includes('"1.0.12"')) {
    throw new Error("Cloud authorization, backup, update IPC, permission boundaries, and dynamic mobile version should be present.");
  }
}

function previousMonth() {
  return monthOffset(1);
}

async function assertStorageNamespaceMigration(page) {
  const result = await page.evaluate(() => {
    const values = new Map([
      ["retiredProductCurrentUser", "manager"],
      ["retiredProductOpenTabs:manager", JSON.stringify(["orderMoney"])]
    ]);
    const storage = {
      get length() { return values.size; },
      key(index) { return [...values.keys()][index] ?? null; },
      getItem(key) { return values.has(key) ? values.get(key) : null; },
      setItem(key, value) { values.set(key, String(value)); },
      removeItem(key) { values.delete(key); }
    };
    window.migrateBusinessManagerStorage(storage);
    return {
      currentUser: storage.getItem("businessManagerCurrentUser"),
      openTabs: storage.getItem("businessManagerOpenTabs:manager"),
      oldCurrentUser: storage.getItem("retiredProductCurrentUser"),
      oldOpenTabs: storage.getItem("retiredProductOpenTabs:manager")
    };
  });
  if (result.currentUser !== "manager" || !result.openTabs || result.oldCurrentUser !== null || result.oldOpenTabs !== null) {
    throw new Error(`Storage namespace migration failed: ${JSON.stringify(result)}`);
  }
}

function twoMonthsAgo() {
  return monthOffset(2);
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
  await page.locator("#pageTitle", { hasText: text }).waitFor({ timeout: 10000 });
  await waitForRenderedPage(page, text);
}

async function clickButton(page, text) {
  await page.getByRole("button", { name: text, exact: true }).first().click({ timeout: 10000 });
}

async function assertPageTransitionStability(page) {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const initialViewport = page.viewportSize() || { width: 1440, height: 900 };
  await page.setViewportSize({ width: 1024, height: Math.min(Math.max(650, initialViewport.height), 720) });
  await clickMenu(page, "销售订单明细");
  const drawerClosedAfterNavigation = await page.evaluate(() => (
    !document.body.classList.contains("responsive-sidebar-open")
      && document.querySelector("#sidebarToggle")?.getAttribute("aria-expanded") === "false"
  ));
  if (!drawerClosedAfterNavigation) throw new Error("Responsive sidebar should close after menu navigation.");
  const workingViewport = initialViewport.width > 1099
    ? initialViewport
    : { width: 1440, height: Math.max(820, initialViewport.height) };
  await page.setViewportSize(workingViewport);
  await page.waitForFunction(() => window.innerWidth >= 1100, null, { timeout: 3000 });
  await page.waitForTimeout(120);
  await page.waitForFunction(() => document.querySelector("#tableHead")?.textContent.includes("日期"), null, { timeout: 10000 });
  await page.waitForTimeout(180);
  await page.evaluate(() => {
    window.__pageTransitionSamples = [];
    window.__pageTransitionSamplingDone = false;
    const startedAt = performance.now();
    const sample = () => {
      const pageNode = document.querySelector(".page");
      if (!pageNode) return;
      const rect = pageNode.getBoundingClientRect();
      const style = getComputedStyle(pageNode);
      window.__pageTransitionSamples.push({
        elapsed: performance.now() - startedAt,
        title: document.querySelector("#pageTitle")?.textContent || "",
        header: document.querySelector("#tableHead")?.textContent || "",
        top: rect.top,
        left: rect.left,
        width: rect.width,
        height: rect.height,
        opacity: Number(style.opacity || 1),
        transform: style.transform
      });
      if (performance.now() - startedAt < 1000) requestAnimationFrame(sample);
      else window.__pageTransitionSamplingDone = true;
    };
    requestAnimationFrame(sample);
  });
  await clickMenu(page, "订单垃圾桶");
  await page.waitForFunction(() => window.__pageTransitionSamplingDone === true, null, { timeout: 3000 });
  const samples = await page.evaluate(() => window.__pageTransitionSamples || []);
  const targetSamples = samples.filter((sample) => sample.title.includes("订单垃圾桶"));
  if (!targetSamples.length) throw new Error("页面切换稳定性测试未捕获订单垃圾桶帧");
  const topTravel = Math.max(...targetSamples.map((sample) => sample.top)) - Math.min(...targetSamples.map((sample) => sample.top));
  const leftTravel = Math.max(...targetSamples.map((sample) => sample.left)) - Math.min(...targetSamples.map((sample) => sample.left));
  const widthTravel = Math.max(...targetSamples.map((sample) => sample.width)) - Math.min(...targetSamples.map((sample) => sample.width));
  const heightTravel = Math.max(...targetSamples.map((sample) => sample.height)) - Math.min(...targetSamples.map((sample) => sample.height));
  const transforms = targetSamples.map((sample) => sample.transform || "none");
  const hasVerticalOrScale = transforms.some((value) => {
    if (!value || value === "none") return false;
    const match = value.match(/^matrix(?:3d)?\(([^)]+)\)$/);
    if (!match) return false;
    const parts = match[1].split(",").map(Number);
    if (parts.length === 6) return Math.abs(parts[5]) > 0.5 || Math.abs(parts[0] - 1) > 0.001 || Math.abs(parts[3] - 1) > 0.001;
    return Math.abs(parts[13]) > 0.5 || Math.abs(parts[0] - 1) > 0.001 || Math.abs(parts[5] - 1) > 0.001 || Math.abs(parts[10] - 1) > 0.001;
  });
  const fadedSamples = targetSamples.filter((sample) => sample.opacity < 0.999);
  const prematureFade = fadedSamples.some((sample) => !sample.header.includes("删除时间"));
  // Under a busy Electron renderer the first animation frame can be sampled
  // after most of the subtle horizontal fade has already completed. The
  // safety invariant is that content never travels beyond the intended 8px
  // range (and never moves vertically or scales), not that every frame must
  // observe a minimum distance.
  if (!fadedSamples.length || topTravel > 0.5 || widthTravel > 0.5 || heightTravel > 0.5
    || leftTravel > 8 || hasVerticalOrScale || prematureFade) {
    throw new Error(`页面切换应在目标内容完成后平滑淡入且不发生位移：${JSON.stringify({ fadedFrames: fadedSamples.length, topTravel, leftTravel, prematureFade })}`);
  }
}

async function assertFullStateSaveBoundary(page) {
  const result = await page.evaluate(async () => {
    const action = "desktop:orderMoney:save";
    const data = await window.desktopAPI.getAppState();
    let rendererMessage = "";
    let mainMessage = "";
    let refreshMessage = "";
    let saveAppStateMessage = "";
    try {
      await persist(action);
    } catch (error) {
      rendererMessage = error?.message || String(error);
    }
    try {
      await window.desktopAPI.mutateDatabase({
        action,
        state: data,
        meta: { action, baseRevision: Number(data.__revision || 0) }
      });
    } catch (error) {
      mainMessage = error?.message || String(error);
    }
    try {
      await window.desktopAPI.mutateDatabase({ action: "refresh-relational-cache" });
    } catch (error) {
      refreshMessage = error?.message || String(error);
    }
    try {
      await window.desktopAPI.saveAppState(data);
    } catch (error) {
      saveAppStateMessage = error?.message || String(error);
    }
    return { rendererMessage, mainMessage, refreshMessage, saveAppStateMessage };
  });
  if (!result.rendererMessage.includes("不允许全量保存应用数据")) {
    throw new Error(`Renderer should reject ordinary full-state saves, got ${JSON.stringify(result)}`);
  }
  if (!result.mainMessage.includes("不允许全量保存应用数据")) {
    throw new Error(`Main process should reject ordinary full-state db mutations, got ${JSON.stringify(result)}`);
  }
  if (!result.refreshMessage.includes("缺少写入版本号")) {
    throw new Error(`Main process should require revision metadata for write mutations, got ${JSON.stringify(result)}`);
  }
  if (!result.saveAppStateMessage.includes("不允许匿名全量保存")) {
    throw new Error(`Main process should reject anonymous saveAppState calls, got ${JSON.stringify(result)}`);
  }
}

async function assertTabBulkActions(page) {
  await clickMenu(page, "订单创建与收款");
  await clickMenu(page, "订单欠款");
  await clickMenu(page, "客户欠款");
  await page.waitForFunction(() => document.querySelectorAll("#tabs .tab").length >= 3, null, { timeout: 10000 });
  let result = await page.evaluate(() => ({
    active: state.activeModuleId,
    openTabs: [...state.openTabs],
    tabCount: document.querySelectorAll("#tabs .tab").length
  }));
  if (result.openTabs.slice(0, 3).join("|") !== "customerArrears|arrearsOrder|orderMoney") {
    throw new Error(`Tabs should sort by most recent use first, got ${JSON.stringify(result)}`);
  }
  await page.evaluate(() => {
    const title = (window.moduleConfig || []).find((module) => module.id === "orderMoney")?.title || "订单创建与收款";
    const tab = [...document.querySelectorAll("#tabs .tab")].find((item) => item.title === title || item.textContent.includes(title));
    if (!tab) throw new Error("Order creation and collection tab not found");
    tab.click();
  });
  await page.waitForFunction(() => state.openTabs[0] === "orderMoney" && state.activeModuleId === "orderMoney", null, { timeout: 10000 });
  result = await page.evaluate(() => ({
    active: state.activeModuleId,
    openTabs: [...state.openTabs],
    tabCount: document.querySelectorAll("#tabs .tab").length
  }));
  if (result.openTabs[0] !== "orderMoney" || result.active !== "orderMoney") {
    throw new Error(`Clicking an existing tab should move it to the front, got ${JSON.stringify(result)}`);
  }
  const layering = await page.evaluate(() => {
    const tools = document.querySelector("#tabs .tab-tools");
    const backdrop = document.querySelector("#modalBackdrop");
    return {
      toolsZIndex: Number(getComputedStyle(tools).zIndex || 0),
      backdropZIndex: Number(getComputedStyle(backdrop).zIndex || 0)
    };
  });
  if (!(layering.backdropZIndex > layering.toolsZIndex)) {
    throw new Error(`Modal backdrop should render above tab tools, got ${JSON.stringify(layering)}`);
  }

  await page.locator("#tabs [data-tab-action='close-others']").click();
  result = await page.evaluate(() => ({
    active: state.activeModuleId,
    openTabs: [...state.openTabs],
    tabCount: document.querySelectorAll("#tabs .tab").length
  }));
  if (result.tabCount !== 1 || result.openTabs.length !== 1 || result.openTabs[0] !== result.active) {
    throw new Error(`Close other tabs should keep only active tab, got ${JSON.stringify(result)}`);
  }

  await clickMenu(page, "订单创建与收款");
  await clickMenu(page, "订单欠款");
  await clickMenu(page, "客户欠款");
  await page.waitForFunction(() => document.querySelectorAll("#tabs .tab").length >= 3, null, { timeout: 10000 });

  await page.locator("#tabs [data-tab-action='close-all']").click();
  result = await page.evaluate(() => ({
    active: state.activeModuleId,
    openTabs: [...state.openTabs],
    tabCount: document.querySelectorAll("#tabs .tab").length
  }));
  if (result.tabCount !== 1 || result.openTabs.length !== 1 || result.openTabs[0] !== result.active) {
    throw new Error(`Close all tabs should leave a single active fallback tab, got ${JSON.stringify(result)}`);
  }
}

async function saveModal(page) {
  await page.locator("#modalSave").click();
  await page.waitForFunction(() => {
    const modal = document.querySelector("#modalBackdrop");
    const dialog = document.querySelector("#appDialogBackdrop");
    return modal?.classList.contains("hidden") || (dialog && !dialog.classList.contains("hidden"));
  }, null, { timeout: 3000 }).catch(() => {});
  await page.evaluate(() => {
    const backdrop = document.querySelector("#appDialogBackdrop");
    if (backdrop && !backdrop.classList.contains("hidden")) {
      document.querySelector("#appDialogOk")?.click();
    }
  });
  try {
    await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
  } catch (error) {
    const debug = await page.evaluate(() => ({
      toast: document.querySelector("#toast")?.textContent || "",
      appDialog: document.querySelector("#appDialogBackdrop:not(.hidden)")?.textContent || "",
      modalTitle: document.querySelector("#modalTitle")?.textContent || "",
      modalText: document.querySelector("#modalBody")?.innerText?.slice(0, 1000) || "",
      saveDisabled: Boolean(document.querySelector("#modalSave")?.disabled)
    })).catch(() => ({}));
    throw new Error(`Modal did not close after save: ${JSON.stringify(debug)}`);
  }
}

async function setStatsDateRange(page, startDate, endDate) {
  const trigger = page.locator("#stats .date-range-trigger").first();
  await trigger.click();
  await page.locator(`.date-range-popover:not(.hidden) .calendar-day[data-date="${startDate}"]`).first().click();
  await page.locator(`.date-range-popover:not(.hidden) .calendar-day[data-date="${endDate}"]`).first().click();
  const value = (await trigger.innerText()).replace(/\s+/g, " ");
  if (!value.includes(startDate) || !value.includes(endDate)) {
    throw new Error(`Expected date range ${startDate} - ${endDate}, got ${value}`);
  }
}

async function confirmInventoryOwner(page, owner = "admin") {
  const dialog = page.locator(".inventory-owner-dialog");
  await dialog.waitFor({ timeout: 10000 });
  await dialog.locator(".inventory-owner-select").evaluate((control, preferred) => {
    const option = (control.__smartOptions || []).find((item) => item.value === preferred)
      || (control.__smartOptions || []).find((item) => item.value);
    control.value = option ? option.value : "";
    control.dispatchEvent(new Event("change", { bubbles: true }));
  }, owner);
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

async function chooseGoodsCategory(page, ...names) {
  const picker = page.locator("#modalBody .category-cascader-field .category-cascader").first();
  await picker.locator(".category-cascader-trigger").click();
  for (const name of names) {
    const option = picker.locator(".category-cascader-option").filter({ hasText: name }).first();
    await option.waitFor({ state: "attached", timeout: 10000 });
    await option.evaluate((button) => button.click());
  }
}

async function chooseInventoryGoods(row, ...names) {
  const picker = row.locator(".inventory-goods-cascader");
  await picker.locator(".category-cascader-trigger").click();
  for (const name of names) {
    const option = picker.locator(".category-cascader-option").filter({ hasText: name }).first();
    await option.waitFor({ state: "attached", timeout: 10000 });
    await option.evaluate((button) => button.click());
  }
}

async function smokeGoodsStock(page) {
  return page.evaluate(() => {
    const goods = state.data.goods.find((item) => String(item.name || "").includes("Smoke") && item.size === "28" && item.color === "NATURE");
    return Number(goods?.stock ?? -1);
  });
}

async function assertSmokeGoodsStock(page, expected, label) {
  const stock = await smokeGoodsStock(page);
  if (stock !== expected) {
    throw new Error(`${label}: expected smoke goods stock ${expected}, got ${stock}`);
  }
}

function trackPopups(page) {
  page.__popupPages = [];
  page.on("popup", (popup) => {
    page.__popupPages.push(popup);
    popup.setDefaultTimeout(10000);
  });
}

async function autoAcceptAppDialogs(page) {
  const install = () => {
    return page.evaluate(() => {
      if (window.__autoAcceptAppDialogsInstalled) return;
      window.__autoAcceptAppDialogsInstalled = true;
      for (const [legacyName, appName] of [["alert", "appAlert"], ["confirm", "appConfirm"], ["prompt", "appPrompt"]]) {
        Object.defineProperty(window, legacyName, {
          configurable: true,
          get: () => window[appName],
          set: (value) => { window[appName] = value; }
        });
      }
      const clickOk = () => {
        const backdrop = document.querySelector("#appDialogBackdrop:not(.hidden)");
        const ok = backdrop?.querySelector("#appDialogOk");
        if (ok && !ok.disabled) setTimeout(() => {
          if (ok.isConnected && !ok.disabled && document.querySelector("#appDialogBackdrop:not(.hidden)") === backdrop) ok.click();
        }, 0);
      };
      new MutationObserver(clickOk).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "disabled"] });
      clickOk();
    }).catch(() => {});
  };
  page.on("domcontentloaded", install);
  await install();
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

async function closeTrackedPopups(page) {
  for (const popup of page.__popupPages || []) {
    await closePrintPopup(popup);
  }
}

async function closePrintPreview(page) {
  const backdrop = page.locator("#printPreviewBackdrop:not(.hidden)");
  if (!(await backdrop.count().catch(() => 0))) return;
  await page.locator("#printPreviewCancel").click({ timeout: 3000 }).catch(() => {});
  await page.locator("#printPreviewBackdrop").waitFor({ state: "hidden", timeout: 10000 }).catch(() => {});
}

async function assertOrderCollectionSequence(page) {
  const rows = await page.locator("#tableBody tr").evaluateAll((trs) => trs.map((tr) => {
    const cells = [...tr.querySelectorAll("td")].map((td) => td.textContent.trim());
    return { sequence: cells[0], date: cells[1] };
  }));
  const visibleRows = rows.filter((row) => row.date && !row.date.includes("暂无"));
  visibleRows.forEach((row, index) => {
    if (row.sequence !== String(index + 1)) {
      throw new Error(`Order collection sequence should be ${index + 1}, got ${row.sequence}`);
    }
    if (index > 0 && row.date < visibleRows[index - 1].date) {
      throw new Error("Order collection rows should sort by order time ascending");
    }
  });
}

async function login(page) {
  await page.evaluate(() => window.desktopAPI?.logout?.()).catch(() => {});
  await page.evaluate(() => localStorage.removeItem("businessManagerCurrentUser"));
  await page.reload();
  await page.locator("#loginUsername").fill("admin");
  await page.locator("#loginPassword").fill("admin123");
  await page.locator("#loginForm button[type='submit']").click();
  await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 10000 });
}

async function assertCommissionStatusMarquee(page) {
  const initial = await page.evaluate(async () => {
    const host = document.createElement("div");
    host.id = "smokeCommissionStatusHost";
    host.style.cssText = "position:fixed;left:24px;top:140px;width:104px;z-index:99999;background:#fff;padding:6px";
    const settled = commissionStatusBadge({ settlementStatus: "已结算 2026-06-30 18:45:00" });
    settled.id = "smokeCommissionStatusSettled";
    const ready = commissionStatusBadge({ settlementStatus: "可结算" });
    ready.id = "smokeCommissionStatusReady";
    host.append(settled, ready);
    document.body.appendChild(host);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return {
      settledClass: settled.className,
      settledTitle: settled.title,
      settledAria: settled.getAttribute("aria-label"),
      settledAnimation: getComputedStyle(settled.querySelector(".commission-status-track")).animationName,
      settledWidth: settled.getBoundingClientRect().width,
      readyClass: ready.className,
      readyAnimation: getComputedStyle(ready.querySelector(".commission-status-track")).animationName
    };
  });
  if (!initial.settledClass.includes("is-overflowing") || initial.settledAnimation === "none" || initial.settledWidth > 93) {
    throw new Error(`Long settlement status should marquee inside the fixed badge width, got ${JSON.stringify(initial)}`);
  }
  if (initial.settledTitle !== initial.settledAria || !initial.settledTitle.includes("2026-06-30 18:45:00")) {
    throw new Error(`Long settlement status should expose the full hover/accessibility label, got ${JSON.stringify(initial)}`);
  }
  if (initial.readyClass.includes("is-overflowing") || initial.readyAnimation !== "none") {
    throw new Error(`Short settlement status should remain static, got ${JSON.stringify(initial)}`);
  }
  const settled = page.locator("#smokeCommissionStatusSettled");
  if (await settled.count() !== 1) throw new Error("Settlement status marquee fixture was not rendered uniquely.");
  await settled.hover();
  const hovered = await page.evaluate(() => {
    const badge = document.querySelector("#smokeCommissionStatusSettled");
    const track = badge.querySelector(".commission-status-track");
    const value = {
      width: badge.getBoundingClientRect().width,
      animation: getComputedStyle(track).animationName,
      text: badge.querySelector(".commission-status-text")?.textContent || ""
    };
    document.querySelector("#smokeCommissionStatusHost")?.remove();
    return value;
  });
  if (hovered.width <= initial.settledWidth || hovered.animation !== "none" || !hovered.text.includes("2026-06-30 18:45:00")) {
    throw new Error(`Hover should stop the marquee and reveal the full status, got ${JSON.stringify({ initial, hovered })}`);
  }
}

async function assertReportUiStabilityAndDateRange(page) {
  await page.evaluate(() => setActive("salesRepStats"));
  await page.locator(".table-wrap.sales-rep-table th").first().waitFor({ state: "visible", timeout: 10000 });
  const salesLayout = await page.evaluate(() => {
    const scroll = document.querySelector(".table-wrap.sales-rep-table .table-scroll");
    const headers = [...document.querySelectorAll(".table-wrap.sales-rep-table th")];
    const header = headers[0];
    return {
      fontSize: header ? getComputedStyle(header).fontSize : "",
      scrollWidth: scroll?.scrollWidth || 0,
      clientWidth: scroll?.clientWidth || 0,
      overflowX: scroll ? getComputedStyle(scroll).overflowX : "",
      amountWidths: headers.slice(4).map((cell) => Math.round(cell.getBoundingClientRect().width)),
      penultimateHeader: headers.at(-2)?.textContent?.trim() || "",
      lastHeader: headers.at(-1)?.textContent?.trim() || ""
    };
  });
  const salesFontSize = Number.parseFloat(salesLayout.fontSize) || 0;
  if (salesFontSize < 14 || salesFontSize > 18
    || salesLayout.scrollWidth < 1840
    || !["auto", "scroll"].includes(salesLayout.overflowX)
    || !salesLayout.amountWidths.length
    || Math.min(...salesLayout.amountWidths) < 130
    || salesLayout.penultimateHeader !== "提成总额"
    || salesLayout.lastHeader !== "合计工资") {
    throw new Error(`Sales commission table should stay readable, horizontally scrollable, and reserve safe amount widths: ${JSON.stringify(salesLayout)}`);
  }

  await page.evaluate(() => setActive("reportStats"));
  const cards = page.locator(".report-card");
  await cards.first().waitFor({ state: "visible", timeout: 15000 });
  await page.evaluate(() => {
    window.__smokeReportPanel = document.querySelector(".report-stats-panel");
    window.__smokeReportGrid = document.querySelector(".report-card-grid");
    window.__smokeReportCard = document.querySelector(".report-card");
  });
  const firstCheck = page.locator(".report-directory [data-report-select]").first();
  await firstCheck.check();
  const stableSelection = await page.evaluate(() => ({
    panelSame: window.__smokeReportPanel === document.querySelector(".report-stats-panel"),
    gridSame: window.__smokeReportGrid === document.querySelector(".report-card-grid"),
    cardSame: window.__smokeReportCard === document.querySelector(".report-card"),
    selectedText: document.querySelector("[data-report-selected-count]")?.textContent || "",
    nativeDateCount: document.querySelectorAll(".report-card input[type='date'], .report-card input[type='month']").length
  }));
  if (!stableSelection.panelSame || !stableSelection.gridSame || !stableSelection.cardSame
    || !stableSelection.selectedText.includes("已选 1 张") || stableSelection.nativeDateCount !== 0) {
    throw new Error(`Report selection should update in place and use custom date controls: ${JSON.stringify(stableSelection)}`);
  }

  const month = localDate().slice(0, 7);
  const startDate = `${month}-10`;
  const earlierDate = `${month}-09`;
  const endDate = `${month}-12`;
  const rangeTrigger = cards.first().locator(".report-date-range-picker .date-range-trigger");
  await rangeTrigger.click();
  const startButton = page.locator(`.date-range-popover:not(.hidden) [data-date='${startDate}']`);
  if (await startButton.count() !== 1) throw new Error(`Expected one start date button for ${startDate}`);
  await startButton.click();
  const earlierButton = page.locator(`.date-range-popover:not(.hidden) [data-date='${earlierDate}']`);
  if (!(await earlierButton.isDisabled())) throw new Error("Dates before the selected report start date must be disabled");
  await page.locator(`.date-range-popover:not(.hidden) [data-date='${endDate}']`).click();
  await page.waitForFunction(() => !document.querySelector(".report-card")?.hasAttribute("aria-busy"));
  const dateState = await page.evaluate(() => {
    const filters = state.reportExportDrafts.salesOrders?.filters || {};
    return { startDate: filters.startDate || "", endDate: filters.endDate || "", panelSame: window.__smokeReportPanel === document.querySelector(".report-stats-panel") };
  });
  if (dateState.startDate !== startDate || dateState.endDate !== endDate || !dateState.panelSame || dateState.endDate < dateState.startDate) {
    throw new Error(`Report end date should never precede start date: ${JSON.stringify(dateState)}`);
  }
  await page.evaluate(() => {
    state.reportExportSelectedIds.clear();
    updateReportSelectionControls();
    delete window.__smokeReportPanel;
    delete window.__smokeReportGrid;
    delete window.__smokeReportCard;
  });
}

async function assertAiCenterEntryLifecycle(page) {
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message || String(error)));

  await page.evaluate(() => setActive("reportStats"));
  await page.locator(".report-stats-panel").waitFor({ state: "visible", timeout: 15000 });
  const reportState = await page.evaluate(() => ({
    hiddenClass: document.querySelector(".table-wrap")?.classList.contains("data-management-hidden"),
    shortcutVisible: !document.querySelector("#aiAnalyzeHeaderBtn")?.hidden
  }));
  if (!reportState.hiddenClass || !reportState.shortcutVisible) {
    throw new Error(`Report page should provide the AI shortcut while its table area is hidden: ${JSON.stringify(reportState)}`);
  }

  await page.locator("#aiAnalyzeHeaderBtn").click();
  await page.locator("#aiCenterMount .ai-center-shell").waitFor({ state: "visible", timeout: 15000 });
  await page.waitForFunction(() => document.querySelector("#aiCenterMount #aiTabContent")?.childElementCount > 0);
  await page.waitForTimeout(250);
  const shortcutEntry = await page.evaluate(() => {
    const wrap = document.querySelector(".table-wrap");
    return {
      activeTab: document.querySelector("[data-tab-id].active")?.dataset.tabId || "",
      hiddenClass: wrap?.classList.contains("data-management-hidden"),
      display: wrap ? getComputedStyle(wrap).display : "",
      shellCount: document.querySelectorAll("#aiCenterMount .ai-center-shell").length,
      tabContentCount: document.querySelector("#aiCenterMount #aiTabContent")?.childElementCount || 0,
      staleReportCount: document.querySelectorAll(".report-stats-panel").length
    };
  });
  if (shortcutEntry.activeTab !== "aiAssistant" || shortcutEntry.hiddenClass || shortcutEntry.display === "none"
    || shortcutEntry.shellCount !== 1 || shortcutEntry.tabContentCount === 0 || shortcutEntry.staleReportCount !== 0) {
    throw new Error(`AI shortcut entry should show one current AI surface without stale report content: ${JSON.stringify(shortcutEntry)}`);
  }

  await page.evaluate(() => setActive("salesRepStats"));
  await page.locator(".table-wrap.sales-rep-table").waitFor({ state: "visible", timeout: 10000 });
  const aiWorkspaceTab = page.locator('[data-tab-id="aiAssistant"]');
  if (await aiWorkspaceTab.count() !== 1) throw new Error("AI workspace tab should be available exactly once");
  await aiWorkspaceTab.click();
  await page.locator("#aiCenterMount .ai-center-shell").waitFor({ state: "visible", timeout: 15000 });

  await page.evaluate(() => {
    for (let index = 0; index < 12; index += 1) {
      setActive(index % 2 ? "reportStats" : "salesRepStats");
      setActive("aiAssistant");
    }
  });
  await page.waitForFunction(() => document.querySelector("#aiCenterMount #aiTabContent")?.childElementCount > 0);
  await page.waitForTimeout(600);
  const stressState = await page.evaluate(() => {
    const wrap = document.querySelector(".table-wrap");
    return {
      activeTab: document.querySelector("[data-tab-id].active")?.dataset.tabId || "",
      hiddenClass: wrap?.classList.contains("data-management-hidden"),
      display: wrap ? getComputedStyle(wrap).display : "",
      mountCount: document.querySelectorAll("#aiCenterMount").length,
      shellCount: document.querySelectorAll("#aiCenterMount .ai-center-shell").length,
      tabContentCount: document.querySelector("#aiCenterMount #aiTabContent")?.childElementCount || 0,
      staleReportCount: document.querySelectorAll(".report-stats-panel").length
    };
  });
  if (stressState.activeTab !== "aiAssistant" || stressState.hiddenClass || stressState.display === "none"
    || stressState.mountCount !== 1 || stressState.shellCount !== 1 || stressState.tabContentCount === 0
    || stressState.staleReportCount !== 0 || pageErrors.length) {
    throw new Error(`AI center rapid navigation lifecycle regression: ${JSON.stringify({ stressState, pageErrors })}`);
  }
}

async function addCustomer(page) {
  await clickMenu(page, "客户基本信息");
  await page.locator(".customer-manage-summary .customer-manage-card").first().waitFor({ timeout: 10000 });
  if (!(await page.locator(".table-wrap.customer-manage-table .customer-manage-list-head").count())) {
    throw new Error("Customer manage page should render the new list header layout");
  }
  if (await page.getByRole("button", { name: "批量删除", exact: true }).count()) {
    throw new Error("Customer manage page should not show batch delete in the action bar");
  }
  await clickButton(page, "新增");
  if (await page.locator("#modalBody [data-key='returnBalance'], #modalBody [data-key='commissionBalance']").count()) {
    throw new Error("Customer create modal should not expose account balance inputs");
  }
  await fillModalValues(page, {
    name: "Smoke Customer",
    phone: "+234 900 000 0000",
    address: "Smoke Address",
    salesRep: "李多鱼"
  });
  await saveModal(page);
  await page.locator("#tableBody tr").filter({ hasText: "Smoke Customer" }).first().waitFor({ timeout: 10000 });
  const rowActions = page.locator("#tableBody tr").filter({ hasText: "Smoke Customer" }).first().locator(".row-actions button");
  const labels = await rowActions.evaluateAll((buttons) => buttons.map((button) => button.textContent.trim()));
  if (labels.join("|") !== "编辑|删除") {
    throw new Error(`Customer row actions should only be edit/delete, got ${labels.join(", ")}`);
  }
  if (await page.getByRole("button", { name: "重置密码", exact: true }).count()) {
    throw new Error("Customer manage page should not show reset password buttons");
  }
}

async function assertCustomerPagination(page) {
  await clickMenu(page, "客户基本信息");
  await page.evaluate(async () => {
    state.data.auditLog = (await window.__captureSmokeSnapshot({ data: state.data })).data.auditLog;
    const maxId = Math.max(0, ...state.data.customers.map((item) => Number(item.id) || 0));
    const salesRep = state.data.salesReps[0]?.name || "admin";
    for (let index = 1; index <= 35; index += 1) {
      state.data.customers.push({
        id: maxId + index,
        name: `Pager Customer ${String(index).padStart(2, "0")}`,
        phone: `+234 901 000 ${String(index).padStart(4, "0")}`,
        address: "Pagination Smoke",
        salesRep,
        returnBalance: 0,
        commissionBalance: 0
      });
    }
    state.pagination = {};
    return persist("test-fixture-import").then(() => render());
  });

  const persistedPage = await page.evaluate(() => Promise.all([
    window.desktopAPI.queryDatabaseList({ module: "customerManage", filters: {}, page: 1, pageSize: 50 }),
    Promise.resolve({ localCount: state.data.customers.length, fullDataLoaded: state.fullDataLoaded })
  ]));
  if (Number(persistedPage[0]?.total || 0) < 30) {
    throw new Error(`Customer fixture full-state save did not reach SQLite: ${JSON.stringify({ query: persistedPage[0], renderer: persistedPage[1] })}`);
  }

  const pagination = page.locator(".table-wrap.customer-manage-table .table-pagination");
  await pagination.waitFor({ timeout: 10000 });
  await page.waitForFunction(() => /^共 3[0-9] 条$/.test(
    (document.querySelector(".table-wrap.customer-manage-table .table-pagination .table-pagination-total")?.textContent || "").replace(/\s+/g, " ").trim()
  ), null, { timeout: 10000 });
  const totalText = (await pagination.locator(".table-pagination-total").innerText()).replace(/\s+/g, " ");
  if (!/^共 3[0-9] 条$/.test(totalText)) {
    throw new Error(`Customer pagination should show total rows, got ${totalText}`);
  }
  const pageSize = pagination.locator(".table-pagination-size");
  if ((await pageSize.evaluate((node) => node.value)) !== "30") {
    throw new Error("Customer pagination should default to 30 rows per page");
  }
  await pageSize.locator(".smart-select-trigger").click();
  await page.locator(".smart-select-panel:not(.hidden)").getByRole("option", { name: "10条/页", exact: true }).click();
  await page.waitForFunction(() => {
    const active = document.querySelector(".table-pagination button.active")?.textContent.trim();
    return active === "1" && document.querySelectorAll("#tableBody tr").length === 10;
  }, null, { timeout: 10000 });
  await pagination.getByRole("button", { name: "2", exact: true }).click();
  await page.waitForFunction(() => document.querySelector(".table-pagination button.active")?.textContent.trim() === "2", null, { timeout: 10000 });
  const firstSequence = (await page.locator("#tableBody tr").first().locator("td").first().innerText()).trim();
  if (firstSequence !== "11") {
    throw new Error(`Second pagination page should continue sequence at 11, got ${firstSequence}`);
  }

  await page.evaluate(async () => {
    state.data.customers = state.data.customers.filter((item) => !String(item.name || "").startsWith("Pager Customer "));
    state.data.auditLog = (await window.__captureSmokeSnapshot({ data: state.data })).data.auditLog;
    state.pagination = {};
    return persist("test-fixture-import").then(() => render());
  });
  await page.locator("#tableBody tr").filter({ hasText: "Smoke Customer" }).first().waitFor({ timeout: 10000 });
}

async function addCategory(page) {
  await clickMenu(page, "商品类别维护");
  await clickButton(page, "添加一级类型");
  await page.locator("#modalBody input[data-key='name']").fill("Smoke 类别");
  await page.locator("#modalBody input[data-key='priority']").fill("9");
  await page.locator("#modalBody textarea").fill("Smoke 一级分类备注");
  await saveModal(page);
  await page.getByText("Smoke 类别").first().waitFor({ timeout: 10000 });

  const rootRow = page.locator("#tableBody tr").filter({ hasText: "Smoke 类别" });
  await rootRow.getByText("添加子类型", { exact: true }).click();
  await page.locator("#modalBody input[data-key='name']").fill("Smoke 子类");
  await page.locator("#modalBody input[data-key='priority']").fill("1");
  await saveModal(page);
  await page.locator("#tableBody tr").filter({ hasText: "Smoke 子类" }).first().waitFor({ timeout: 10000 });
}

async function addGoods(page) {
  await clickMenu(page, "商品维护");
  await clickButton(page, "添加商品");
  if (await page.locator("#modalBody [data-key='imageUrl'], #modalBody input[type='file'], #modalBody .image-upload-control").count()) {
    throw new Error("Goods editor should not expose legacy product image fields or upload controls");
  }
  const modalDialog = page.locator("#modalBackdrop .modal");
  if ((await modalDialog.getAttribute("role")) !== "dialog" || (await modalDialog.getAttribute("aria-modal")) !== "true") {
    throw new Error("Generic editor modal should expose dialog accessibility semantics");
  }
  await chooseGoodsCategory(page, "Smoke 类别", "Smoke 子类");
  await selectContaining(page.locator("#modalBody select[data-key='color']"), "NATURE");
  const sizeInput = page.locator("#modalBody input.smart-select-input[data-key='size']");
  const sizeControl = await sizeInput.evaluate((input) => {
    const root = input.closest(".smart-select");
    return {
      role: input.getAttribute("role"),
      hasMaximumPreset: root?.__smartOptions?.some((option) => option.value === "100") === true,
      allowsCustomValue: root?.__smartAllowCustom === true
    };
  });
  if (sizeControl.role !== "combobox" || !sizeControl.hasMaximumPreset || !sizeControl.allowsCustomValue) {
    throw new Error(`Goods size control should be an editable 1-100 combobox: ${JSON.stringify(sizeControl)}`);
  }
  await sizeInput.fill("28");
  await sizeInput.press("Tab");
  await page.locator("#modalBody input[data-key='warn']").fill("3");
  await page.locator("#modalBody input[data-key='price']").fill("15000");
  await page.locator("#modalBody input[data-key='discount']").fill("1");
  await page.locator("#modalBody input[data-key='customerCommissionPercent']").fill("5");
  await page.locator("#modalBody input[data-key='promoted']").check();
  await saveModal(page);
  await page.getByText("Smoke 类别 Smoke 子类", { exact: true }).first().waitFor({ timeout: 10000 });
}

async function addOrderAndCollect(page) {
  await clickMenu(page, "订单创建与收款");
  await clickButton(page, "添加订单");
  const modal = page.locator("#modalBody");
  const inputs = modal.locator("input");
  const selects = modal.locator("select");
  const generatedOrderNo = await modal.locator("input[data-key='orderNo']").inputValue();
  if (!generatedOrderNo) throw new Error("Order number should be generated by the system");
  collectedSmokeOrderNo = generatedOrderNo;
  const customerInput = modal.locator("input[data-key='customer']");
  const customerComboboxA11y = await customerInput.evaluate((input) => {
    const panel = input.closest(".smart-select")?.__smartPanel;
    return {
      role: input.getAttribute("role"),
      expanded: input.getAttribute("aria-expanded"),
      panelRole: panel?.getAttribute("role") || ""
    };
  });
  if (customerComboboxA11y.role !== "combobox" || customerComboboxA11y.expanded !== "false" || customerComboboxA11y.panelRole !== "listbox") {
    throw new Error(`Smart customer selector must expose combobox/listbox semantics: ${JSON.stringify(customerComboboxA11y)}`);
  }
  const hasCustomerSuggestion = await customerInput.evaluate((input) => {
    const root = input.closest(".smart-select");
    return Array.isArray(root?.__smartOptions)
      && root.__smartOptions.some((option) => option.value === "Smoke Customer" || option.label === "Smoke Customer");
  });
  if (!hasCustomerSuggestion) {
    const debug = await customerInput.evaluate(async (input) => {
      const root = input.closest(".smart-select");
      const db = await window.desktopAPI?.queryDatabaseList?.({
        module: "customerManage",
        suggest: true,
        suggestionFields: ["customer", "name"],
        keyword: "",
        page: 1,
        pageSize: 80,
        filters: {}
      }).catch((error) => ({ error: error.message }));
      return {
        options: Array.isArray(root?.__smartOptions) ? root.__smartOptions.map((option) => `${option.value}|${option.label}`) : null,
        localCustomers: (state.data.customers || []).map((row) => `${row.id}:${row.name}`).slice(0, 20),
        dbSuggestions: db?.suggestions || db
      };
    });
    throw new Error(`Order customer field should provide customer name suggestions, got ${JSON.stringify(debug)}`);
  }
  await customerInput.fill("Smoke Customer");
  await customerInput.dispatchEvent("input");
  if ((await selects.nth(0).inputValue()) !== "李多鱼" || !(await selects.nth(0).isDisabled())) {
    throw new Error("Order sales rep should auto-lock to the selected customer's sales rep");
  }
  await selects.nth(0).selectOption({ label: "李多鱼" }).catch(() => {});
  const line = modal.locator(".line-editor tbody tr").first();
  if (await line.locator(".order-goods-cell select").count()) {
    throw new Error("Order goods picker should use the new cascader, not a native select");
  }
  await chooseInventoryGoods(line, "Smoke 类别", "Smoke 子类");
  const orderPrice = line.locator("input[data-role='price']");
  if (!(await orderPrice.isDisabled())) {
    throw new Error("Order line price should be locked to the goods master price");
  }
  await line.locator("input[data-role='quantity']").fill("999");
  await page.waitForFunction(() => document.querySelector("#modalBody .line-editor tbody tr input[data-role='quantity']")?.value === "5", null, { timeout: 10000 });
  await line.locator("input[data-role='quantity']").fill("2");
  await modal.getByRole("button", { name: "添加商品行", exact: true }).click();
  const duplicateLine = modal.locator(".line-editor tbody tr").nth(1);
  await chooseInventoryGoods(duplicateLine, "Smoke 类别", "Smoke 子类");
  if ((await modal.locator(".line-editor tbody tr").count()) > 1) {
    await selectContaining(duplicateLine.locator("select[data-role='size']"), "28");
    await selectContaining(duplicateLine.locator("select[data-role='color']"), "NATURE");
  }
  await page.waitForFunction(() => document.querySelectorAll("#modalBody .line-editor tbody tr").length === 1, null, { timeout: 10000 });
  const mergedQuantity = Number(await line.locator("input[data-role='quantity']").inputValue());
  if (mergedQuantity !== 3) {
    throw new Error(`Duplicate order lines should merge quantities, got ${mergedQuantity}`);
  }
  await line.locator("input[data-role='quantity']").fill("2");
  await saveModal(page);
  await waitForAsyncPagePredicate(page, async (orderNo) => {
    const result = await window.desktopAPI?.queryDatabaseList?.({
      module: "orderMoney",
      page: 1,
      pageSize: 20,
      filters: { orderNo }
    }).catch(() => null);
    return Boolean(result?.rows?.some((row) => row.orderNo === orderNo));
  }, generatedOrderNo, { timeout: 15000 });
  await page.locator("#pageTitle", { hasText: "订单创建与收款" }).waitFor({ timeout: 10000 });
  await assertSmokeGoodsStock(page, 3, "Order creation should deduct stock");
  await page.locator("#tableBody").getByText("Smoke Customer", { exact: true }).first().waitFor({ timeout: 10000 });

  if (await page.locator(".menu-item", { hasText: "创建订单" }).count()) {
    throw new Error("Create order menu should be hidden after merging into collection page");
  }
  if (!(await page.locator("#stats").getByRole("button", { name: "添加订单", exact: true }).count())) {
    throw new Error("Merged order collection toolbar should expose add order");
  }
  if (await page.locator("#filters").locator("input, select, button").count()) {
    throw new Error("Merged order collection page should not show the old query filter row");
  }
  if (await page.locator("#tableBody").getByRole("button", { name: "打印", exact: true }).count()) {
    throw new Error("Paid orders should not expose direct print on collection list");
  }
  const quickSearch = page.locator("#stats .order-money-search");
  await quickSearch.fill("Smoke Customer");
  await page.locator(".order-money-search-apply").click();
  await page.locator("#tableBody").getByText("Smoke Customer", { exact: true }).first().waitFor({ timeout: 10000 });
  await quickSearch.fill("missing-smoke-order");
  await page.locator(".order-money-search-apply").click();
  await page.locator("#tableBody", { hasText: "暂无数据" }).waitFor({ timeout: 10000 });
  await quickSearch.fill("");
  await page.locator(".order-money-search-apply").click();
  await page.locator("#tableBody").getByText("Smoke Customer", { exact: true }).first().waitFor({ timeout: 10000 });
  await assertOrderCollectionSequence(page);
  await page.locator("#tableBody tr").filter({ hasText: "Smoke Customer" }).first().getByRole("button", { name: "收款", exact: true }).click();
  await page.locator("#modalTitle", { hasText: "订单收款" }).waitFor({ timeout: 10000 });
  const collectionInput = page.locator("#modalBody input[data-key='amount']");
  await collectionInput.fill("999999");
  await page.waitForFunction((selector) => document.querySelector(selector).value === "30000", "input[data-key='amount']", { timeout: 10000 });
  await collectionInput.fill("20000");
  const collectionTenders = page.locator("#modalBody [data-role='collection-payment-tenders']");
  await collectionTenders.waitFor({ timeout: 10000 });
  const defaultTender = await collectionTenders.evaluate((node) => node.__paymentTenders?.values?.() || []);
  if (defaultTender.length !== 1 || defaultTender[0].method !== "转账" || Number(defaultTender[0].amount) !== 20000) {
    throw new Error(`Collection should default to one transfer tender for the customer amount: ${JSON.stringify(defaultTender)}`);
  }
  await page.locator("#collectionRemaining", { hasText: "10,000" }).waitFor({ timeout: 10000 });
  const popupCountBeforePrintPreview = page.__popupPages.length;
  await page.locator("#previewPrintOrder").click();
  await page.locator("#printPreviewBackdrop:not(.hidden)").waitFor({ timeout: 10000 });
  await page.locator("#printPreviewTitle", { hasText: generatedOrderNo }).waitFor({ timeout: 10000 });
  await page.locator(".print-pdf-page-card canvas").first().waitFor({ timeout: 20000 });
  const previousPrintToken = await page.evaluate(() => activePrintPreview?.printToken || "");
  await page.locator("#printPaperSelect .smart-select-trigger").click();
  await page.locator(".smart-select-panel:not(.hidden) .smart-select-option", { hasText: "A4" }).click();
  await page.waitForFunction((token) => Boolean(activePrintPreview?.printToken && activePrintPreview.printToken !== token), previousPrintToken, { timeout: 20000 });
  await page.locator(".print-pdf-page-card canvas").first().waitFor({ timeout: 20000 });
  const selectedPaper = await page.locator("#printPaperSelect").evaluate((node) => node.value);
  if (selectedPaper !== "a4") {
    throw new Error(`Print preview should allow switching paper size, got ${selectedPaper}`);
  }
  const printPreviewText = await page.evaluate(() => {
    const template = document.createElement("template");
    template.innerHTML = activePrintPreview?.sheetHtml || "";
    return template.content.textContent || "";
  });
  const requiredPrintPatterns = [
    ["Sales Order / 销售订单", /Sales Order\s*\/\s*销售订单/],
    ["Invoice No. / 单号", /Invoice No\.\s*\/\s*单号/],
    ["Grand Total / 合计", /Grand Total\s*\/\s*合计/],
    ["Amount Payable / 应付金额", /Amount Payable\s*\/\s*应付金额/],
    ["Paid / 已付", /Paid\s*\/\s*已付/],
    ["Balance / 欠款", /Balance\s*\/\s*欠款/],
    ["Sales Rep / 销售代表", /Sales Rep\s*\/\s*销售代表/]
  ];
  for (const [label, pattern] of requiredPrintPatterns) {
    if (!pattern.test(printPreviewText)) {
      throw new Error(`Print preview should include bilingual print text: ${label}`);
    }
  }
  if (printPreviewText.includes("Customer signature") || printPreviewText.includes("客户签名")) {
    throw new Error("Sales order print preview should not show customer signature fields");
  }
  if (printPreviewText.includes("Prepared by") || printPreviewText.includes("制单人")) {
    throw new Error("Print preview should not show prepared-by fields");
  }
  if (printPreviewText.includes("Sales Rep Phone") || printPreviewText.includes("销售代表电话")) {
    throw new Error("Sales representative phone should be merged into the representative value instead of using a separate row");
  }
  const hasCompanyPhone = await page.evaluate(() => companyProfile().phones.length > 0);
  if (hasCompanyPhone && !printPreviewText.includes("TEL:")) {
    throw new Error("Print preview should label configured company phone numbers with TEL");
  }
  for (const hiddenText of ["公司名称未设置", "联系电话：未设置", "暂未配置"]) {
    if (printPreviewText.includes(hiddenText)) {
      throw new Error(`Print preview should not show unset company placeholder text: ${hiddenText}`);
    }
  }
  if (page.__popupPages.length !== popupCountBeforePrintPreview) {
    throw new Error("Print preview should render in the app instead of opening a separate window");
  }
  await page.waitForFunction(() => document.querySelector("#printPreviewSavePdf")?.disabled === false, null, { timeout: 20000 });
  if (!(await page.locator("#printPreviewSavePdf").isEnabled())) {
    throw new Error("A successfully rendered print preview should allow saving the exact PDF");
  }
  await page.locator("#printPreviewCancel").click();
  await page.locator("#printPreviewBackdrop").waitFor({ state: "hidden", timeout: 10000 });
  await page.locator("#confirmCollection").click();
  await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
  await closePrintPreview(page);
  if (await page.locator("#tableBody").getByText("Smoke Customer", { exact: true }).count()) {
    throw new Error("Orders should leave collection page after any payment is submitted");
  }
  await clickMenu(page, "订单欠款");
  const debtRow = page.locator("#tableBody tr").filter({ hasText: "Smoke Customer" }).first();
  await debtRow.waitFor({ timeout: 10000 });
  await debtRow.getByText("₦ 10,000", { exact: true }).first().waitFor({ timeout: 10000 });
  await clickMenu(page, "销售订单明细");
  await clickButton(page, "重置");
  const today = localDate();
  await setStatsDateRange(page, today, today);
  await page.locator("#stats input[placeholder='客户名称']").fill("Smoke Customer");
  await clickButton(page, "查询");
  await page.locator("th", { hasText: "支付方式" }).waitFor({ timeout: 10000 });
  const statsRow = page.locator("#tableBody tr").filter({ hasText: "Smoke Customer" }).first();
  await statsRow.waitFor({ timeout: 10000 });
  await statsRow.getByText("₦ 30,000", { exact: true }).first().waitFor({ timeout: 10000 });
  await statsRow.getByText("₦ 10,000", { exact: true }).first().waitFor({ timeout: 10000 });
  await statsRow.getByText("转账", { exact: true }).first().waitFor({ timeout: 10000 });
}

async function assertSalesOrderTrashUiLifecycle(page) {
  if (!collectedSmokeOrderNo) throw new Error("Financial order number is unavailable for the sales-detail trash test.");
  const originalViewport = page.viewportSize();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await clickMenu(page, "销售订单明细");
    await clickButton(page, "重置");
    await setStatsDateRange(page, localDate(), localDate());
    await page.locator("#stats input[placeholder='订单编号']").fill(collectedSmokeOrderNo);
    await clickButton(page, "查询");
    let row = page.locator("#tableBody tr").filter({ hasText: collectedSmokeOrderNo }).first();
    await row.waitFor({ timeout: 10000 });
    const fullWidthActions = await row.locator(".row-actions > button").allTextContents();
    if (fullWidthActions.join("|") !== "明细|打印|删除") {
      throw new Error(`Sales order detail should expose detail, print and delete in order at normal desktop width: ${JSON.stringify(fullWidthActions)}`);
    }

    await page.setViewportSize({ width: 960, height: 720 });
    await page.waitForFunction((orderNo) => {
      const target = [...document.querySelectorAll("#tableBody tr")].find((item) => item.textContent.includes(orderNo));
      return Boolean(target?.querySelector(".row-action-overflow"));
    }, collectedSmokeOrderNo, { timeout: 10000 });
    row = page.locator("#tableBody tr").filter({ hasText: collectedSmokeOrderNo }).first();
    const compactDirectActions = await row.locator(".row-actions > button").allTextContents();
    if (compactDirectActions.join("|") !== "明细") {
      throw new Error(`Compact sales order detail should retain only the primary detail action: ${JSON.stringify(compactDirectActions)}`);
    }
    const overflow = row.locator(".row-action-overflow");
    const overflowActions = await overflow.locator(".row-action-menu > button").allTextContents();
    if (overflowActions.join("|") !== "打印|删除") {
      throw new Error(`Compact sales order overflow should contain print and delete: ${JSON.stringify(overflowActions)}`);
    }
    await overflow.locator("summary").click();
    await overflow.getByRole("button", { name: "删除", exact: true }).click();
    await page.locator("#modalTitle", { hasText: "删除订单" }).waitFor({ timeout: 10000 });
    await page.locator("#modalBody input[data-key='value']").fill("销售明细误单撤销测试");
    await page.locator("#modalSave").click();
    await waitForAsyncPagePredicate(page, async (orderNo) => {
      const result = await window.desktopAPI?.queryDatabaseList?.({ module: "orderTrash", page: 1, pageSize: 20, filters: { orderNo } }).catch(() => null);
      return Boolean(result?.rows?.some((item) => item.orderNo === orderNo && item.deleteReason === "销售明细误单撤销测试"));
    }, collectedSmokeOrderNo, { timeout: 15000 });

    await clickMenu(page, "订单垃圾桶");
    const trashRow = page.locator("#tableBody tr").filter({ hasText: collectedSmokeOrderNo }).first();
    await trashRow.waitFor({ timeout: 10000 });
    await trashRow.getByText("销售明细误单撤销测试", { exact: true }).waitFor({ timeout: 10000 });
    await trashRow.getByRole("button", { name: "恢复", exact: true }).click();
    await page.locator("#modalTitle", { hasText: "恢复订单" }).waitFor({ timeout: 10000 });
    await page.locator("#modalBody input[data-key='value']").fill("销售明细删除闭环恢复测试");
    await page.locator("#modalSave").click();
    await waitForAsyncPagePredicate(page, async (orderNo) => {
      const trash = await window.desktopAPI?.queryDatabaseList?.({ module: "orderTrash", page: 1, pageSize: 20, filters: { orderNo } }).catch(() => null);
      const active = await window.desktopAPI?.queryDatabaseList?.({ module: "orderManage", page: 1, pageSize: 20, filters: { orderNo } }).catch(() => null);
      return !trash?.rows?.some((item) => item.orderNo === orderNo)
        && Boolean(active?.rows?.some((item) => item.orderNo === orderNo));
    }, collectedSmokeOrderNo, { timeout: 15000 });
  } finally {
    if (originalViewport) await page.setViewportSize(originalViewport);
  }
}

async function createAndDeleteOrderRestoresStock(page) {
  await assertSmokeGoodsStock(page, 5, "Restock setup should add inventory");
  await clickMenu(page, "订单创建与收款");
  await clickButton(page, "添加订单");
  const modal = page.locator("#modalBody");
  const inputs = modal.locator("input");
  const selects = modal.locator("select");
  const orderNo = await modal.locator("input[data-key='orderNo']").inputValue();
  if (!orderNo) throw new Error("Order number should be generated by the system");
  await modal.locator("input[data-key='customer']").fill("Smoke Customer");
  await modal.locator("input[data-key='customer']").dispatchEvent("input");
  await selects.nth(0).selectOption({ label: "李多鱼" }).catch(() => {});
  const line = modal.locator(".line-editor tbody tr").first();
  await chooseInventoryGoods(line, "Smoke 类别", "Smoke 子类");
  await selectContaining(line.locator("select[data-role='size']"), "28");
  await selectContaining(line.locator("select[data-role='color']"), "NATURE");
  await line.locator("input[data-role='quantity']").fill("1");
  await saveModal(page);
  await page.locator("#pageTitle", { hasText: "订单创建与收款" }).waitFor({ timeout: 10000 });
  await assertSmokeGoodsStock(page, 4, "Temporary order should deduct stock");
  const row = page.locator("#tableBody tr").filter({ hasText: orderNo }).first();
  await row.getByRole("button", { name: "删除", exact: true }).click();
  await page.locator("#modalBackdrop:not(.hidden)").waitFor({ timeout: 3000 });
  const reasonInput = page.locator("#modalBody input[data-key='value']");
  await reasonInput.fill("Smoke test order deletion");
  await page.locator("#modalSave").click();
  await page.locator("#appDialogBackdrop:not(.hidden)").waitFor({ timeout: 3000 }).catch(() => {});
  await page.locator("#appDialogOk").click({ timeout: 3000 }).catch(() => {});
  try {
    await page.waitForFunction((needle) => !document.querySelector("#tableBody")?.innerText.includes(needle), orderNo, { timeout: 10000 });
  } catch (error) {
    const diagnostics = await page.evaluate(async (needle) => ({
      rowStillVisible: document.querySelector("#tableBody")?.innerText.includes(needle),
      dialogVisible: !document.querySelector("#appDialogBackdrop")?.classList.contains("hidden"),
      dialogText: document.querySelector("#appDialogMessage")?.textContent || "",
      toastText: document.querySelector("#appDialogMessage")?.textContent || document.querySelector(".toast")?.textContent || "",
      detail: await window.desktopAPI?.queryDatabaseDetail?.({ module: "orders", businessNo: needle, orderNo: needle }).catch((detailError) => ({ error: detailError.message }))
    }), orderNo);
    throw new Error(`Order trash UI did not remove the active row: ${JSON.stringify(diagnostics)}`);
  }
  await assertSmokeGoodsStock(page, 5, "Deleting stock-deducted order should restore stock");
  await clickMenu(page, "订单垃圾桶");
  const trashDateRange = page.locator("#filters .order-trash-date-range .date-range-trigger");
  await trashDateRange.waitFor({ timeout: 10000 });
  if (await page.locator("#filters input[type='date']").count()) {
    throw new Error("Order trash should use the shared date-range picker instead of native date inputs");
  }
  await trashDateRange.click();
  const trashCalendar = page.locator("#filters .order-trash-date-range .date-range-popover:not(.hidden)");
  await trashCalendar.waitFor({ timeout: 3000 });
  if (await trashCalendar.locator(".calendar-month").count() !== 2) {
    throw new Error("Order trash date-range picker should render the shared two-month calendar");
  }
  await trashDateRange.click();
  if (await page.locator("#stats").locator(":scope > *").count()) {
    throw new Error("Order trash should not render redundant summary cards");
  }
  await clickMenu(page, "历史退货关联确认");
  if (await page.locator("#stats").locator(":scope > *").count()) {
    throw new Error("Return association workbench should not render redundant summary cards");
  }
}

async function addReturn(page) {
  if (!collectedSmokeOrderNo) throw new Error("Financial order number is unavailable for the return commission test.");
  const restoredOrderEvidence = await page.evaluate(async (orderNo) => {
    const detail = await window.desktopAPI.queryDatabaseDetail({ module: "orders", businessNo: orderNo });
    const sourceLine = detail?.row?.items?.[0];
    if (!sourceLine?.lineId) return { preview: { error: "missing restored source order line" }, order: detail?.row || null };
    const preview = await window.desktopAPI.queryDatabaseList({
      module: "commissionReturnPreview",
      sourceOrderNo: orderNo,
      items: [{
        goodsId: sourceLine.goodsId,
        sourceOrderLineId: sourceLine.lineId,
        quantity: 1
      }]
    });
    return { preview, order: detail.row };
  }, collectedSmokeOrderNo);
  const restoredOrderCommissionPreview = restoredOrderEvidence.preview;
  if (Number(restoredOrderCommissionPreview.grossReturnAmount || 0) !== 15000
      || Number(restoredOrderCommissionPreview.returnedEligibleBase || 0) !== 5000
      || Number(restoredOrderCommissionPreview.commissionAmount || 0) !== 300) {
    throw new Error(`Returning one of two NGN 15,000 units after NGN 20,000 was collected should release NGN 5,000 of the original paid commission basis, got ${JSON.stringify({preview:restoredOrderCommissionPreview,order:restoredOrderEvidence.order})}`);
  }
  await clickMenu(page, "退货服务");
  await clickButton(page, "退货登记");
  await page.locator('#modalBackdrop:not(.hidden) .modal.return-modal').waitFor({ state: 'visible', timeout: 10000 });
  const returnModalSize = await page.locator(".modal").evaluate((node) => ({
    isReturnModal: node.classList.contains("return-modal"),
    width: node.getBoundingClientRect().width
  }));
  if (!returnModalSize.isReturnModal || returnModalSize.width < 1000) {
    throw new Error(`Return editor should use the large modal layout, got width ${returnModalSize.width}`);
  }
  const returnHeaderLayout = await page.evaluate(() => {
    const salesRep = document.querySelector("#modalBody [data-key='salesRep']")?.closest(".smart-select");
    const reason = document.querySelector("#modalBody textarea[data-key='priceOverrideReason']");
    const mirror = document.querySelector("#modalBody select.smart-select-native-mirror[data-key='salesRep']");
    const rect = (node) => {
      if (!node) return null;
      const value = node.getBoundingClientRect();
      return { x: value.x, y: value.y, width: value.width, height: value.height };
    };
    const mirrorStyle = mirror ? getComputedStyle(mirror) : null;
    return {
      salesRep: rect(salesRep),
      reason: rect(reason),
      mirror: mirror ? {
        opacity: mirrorStyle.opacity,
        minHeight: mirrorStyle.minHeight,
        backgroundColor: mirrorStyle.backgroundColor
      } : null
    };
  });
  if (!returnHeaderLayout.salesRep || !returnHeaderLayout.reason || Math.abs(returnHeaderLayout.salesRep.y - returnHeaderLayout.reason.y) > 1) {
    throw new Error(`Return price override reason should align with the sales representative control, got ${JSON.stringify(returnHeaderLayout)}`);
  }
  if (!returnHeaderLayout.mirror || returnHeaderLayout.mirror.opacity !== "0" || parseFloat(returnHeaderLayout.mirror.minHeight) !== 0) {
    throw new Error(`Disabled smart-select mirror should remain invisible without a protruding line, got ${JSON.stringify(returnHeaderLayout.mirror)}`);
  }
  const modal = page.locator("#modalBody");
  const selects = modal.locator("select");
  const generatedReturnNo = await modal.locator("input[data-key='returnNo']").inputValue();
  const generatedReturnDate = await modal.locator("input[data-key='date']").inputValue();
  if (!generatedReturnNo || !generatedReturnDate) throw new Error("Return number and date should be generated by the system");
  const returnCustomerInput = modal.locator("input[data-key='customer']");
  const hasReturnCustomerSuggestion = await returnCustomerInput.evaluate((input) => {
    const root = input.closest(".smart-select");
    return Array.isArray(root?.__smartOptions)
      && root.__smartOptions.some((option) => option.value === "Smoke Customer" || option.label === "Smoke Customer");
  });
  if (!hasReturnCustomerSuggestion) {
    throw new Error("Return customer field should provide customer name suggestions");
  }
  await returnCustomerInput.fill("Smoke Customer");
  await returnCustomerInput.dispatchEvent("input");
  const salesRepSelect = modal.locator("select[data-key='salesRep']");
  if ((await salesRepSelect.inputValue()) !== "李多鱼" || !(await salesRepSelect.isDisabled())) {
    throw new Error("Return sales rep should auto-lock to the selected customer's sales rep");
  }
  const sourceOrderInput = modal.locator("input[data-key='sourceOrderNo']");
  const sourceOrderMeta = await sourceOrderInput.evaluate((input) => {
    const field = input.closest(".field") || input.closest("label") || input.parentElement;
    return {
      labelText: field?.textContent || "",
      placeholder: input.getAttribute("placeholder") || ""
    };
  });
  if (!sourceOrderMeta.labelText.includes("原订单") || sourceOrderMeta.labelText.includes("原订。") || sourceOrderMeta.placeholder !== "请输入原订单号") {
    throw new Error(`Return source order field should use the corrected Chinese label and placeholder, got ${JSON.stringify(sourceOrderMeta)}`);
  }
  await page.waitForFunction(orderNo => {
    const input = document.querySelector("#modalBody input[data-key='sourceOrderNo']");
    const customer = document.querySelector("#modalBody input[data-key='customer']");
    return customer?.value === "Smoke Customer"
      && input?.closest(".smart-select")?.__smartOptions?.some(option => option.value === orderNo);
  }, collectedSmokeOrderNo, { timeout: 10000 });
  const sourceOrders = await sourceOrderInput.evaluate((input) => {
    const root = input.closest(".smart-select");
    return (root?.__smartOptions || []).map((option) => option.label || option.value).filter(Boolean);
  });
  if (!sourceOrders.length) {
    throw new Error(`Return source orders should be filtered by customer, got ${sourceOrders.join(", ")}`);
  }
  const sourceOrderValue = await sourceOrderInput.evaluate((input, expectedOrderNo) => {
    const root = input.closest(".smart-select");
    return (root?.__smartOptions || []).find((option) => option.value === expectedOrderNo)?.value || "";
  }, collectedSmokeOrderNo);
  if (!sourceOrderValue) throw new Error(`Return source order should include the collected order ${collectedSmokeOrderNo}`);
  await sourceOrderInput.fill(sourceOrderValue);
  await sourceOrderInput.dispatchEvent("input");
  await sourceOrderInput.dispatchEvent("change");
  try {
    await page.waitForFunction((expectedOrderNo) => {
      const sourceOrder = document.querySelector("#modalBody input[data-key='sourceOrderNo']");
      const previewText = document.querySelector(".return-commission-preview")?.textContent || "";
      return sourceOrder?.value === expectedOrderNo
        && !previewText.includes("正在准备退货佣金预览")
        && !previewText.includes("未关联原订单");
    }, sourceOrderValue, { timeout: 30000 });
  } catch (error) {
    const sourceLoadState = await page.locator(".return-commission-preview").evaluate((preview) => ({
      text: preview.textContent,
      sourceOrderNo: document.querySelector("#modalBody input[data-key='sourceOrderNo']")?.value || ""
    })).catch(() => null);
    throw new Error(`Return source order detail did not finish loading: ${JSON.stringify(sourceLoadState)}. ${error.message}`);
  }
  await salesRepSelect.selectOption({ label: "李多鱼" }).catch(() => {});
  const line = modal.locator(".line-editor tbody tr").first();
  if (await line.locator(".order-goods-cell select").count()) {
    throw new Error("Return goods picker should use the new cascader, not a native select");
  }
  await chooseInventoryGoods(line, "Smoke 类别", "Smoke 子类");
  await line.locator("input[data-role='quantity']").fill("1");
  try {
    await page.waitForFunction(() => {
      const preview = document.querySelector(".return-commission-preview");
      return Boolean(preview
        && !preview.classList.contains("disabled")
        && preview.textContent.includes("佣金冲销")
        && preview.textContent.includes("300"));
    }, null, { timeout: 30000 });
  } catch (error) {
    const previewState = await page.locator(".return-commission-preview").evaluate((preview) => ({
      className: preview.className,
      text: preview.textContent,
      sourceOrderNo: document.querySelector("#modalBody input[data-key='sourceOrderNo']")?.value || ""
    })).catch(() => null);
    throw new Error(`Return commission preview did not reach the expected ₦300 reversal: ${JSON.stringify(previewState)}. ${error.message}`);
  }
  await saveModal(page);
  await page.getByText("Smoke Customer", { exact: true }).first().waitFor({ timeout: 10000 });
  await assertSmokeGoodsStock(page, 4, "Return should add goods back to inventory");
  const commissionRow = await page.evaluate(async () => {
    const result = await window.desktopAPI.queryDatabaseStats({
      module: "commissionStats",
      filters: { period: commissionBusinessDate().slice(0, 7) },
      page: 1,
      pageSize: 200
    });
    return (result.rows || []).find((row) => row.name === "Smoke Customer");
  });
  if (!commissionRow
      || Number(commissionRow.commissionBase || 0) !== 15000
      || Number(commissionRow.earnedAmount || 0) !== 700
      || Number(commissionRow.reversalAmount || 0) !== 1300
      || Number(commissionRow.ledgerCount || 0) !== 4) {
    throw new Error(`Return should append an immutable reversal and reduce the net customer commission base, got ${JSON.stringify(commissionRow)}`);
  }
  const salesRowFromDb = await page.evaluate(async (expectedName) => {
    const result = await window.desktopAPI.queryDatabaseStats({
      module: "salesRepStats",
      filters: { period: nowDateTime().slice(0, 7) },
      page: 1,
      pageSize: 200
    });
    const rows = result.rows || [];
    return rows.find((row) => row.name === expectedName);
  }, "李多鱼");
  const earnedSalesBaseAfterReturn = 20000 - (15000 - 10000);
  if (!salesRowFromDb || salesRowFromDb.name !== "李多鱼" || Number(salesRowFromDb.returnsAmount || 0) !== 15000
      || Number(salesRowFromDb.performanceAmount || 0) !== earnedSalesBaseAfterReturn
      || Number(salesRowFromDb.commissionAmount || 0) !== earnedSalesBaseAfterReturn * 0.08) {
    throw new Error(`Return should reduce sales rep commission base, got ${JSON.stringify(salesRowFromDb)}`);
  }
}

async function assertCommissionMonthlySettlementRule(page) {
  await clickMenu(page, "客户佣金统计");
  const currentRow = page.locator("#tableBody tr").filter({ hasText: "Smoke Customer" }).first();
  await currentRow.waitFor({ timeout: 10000 });
  const rowText = await currentRow.innerText();
  if (!rowText.includes("Smoke Customer") || !rowText.includes("待结算") || !rowText.includes("₦ 700")) {
    throw new Error(`Commission statistics should expose the customer business summary and monthly-payable lifecycle state, got ${rowText}`);
  }
  const actionLabels = await currentRow.locator("button").evaluateAll((buttons) => buttons.map((button) => button.textContent.trim()));
  if (!actionLabels.includes("结算") || !actionLabels.includes("详情") || actionLabels.includes("账本") || actionLabels.includes("管理")) {
    throw new Error(`Commission statistics must expose settlement and business detail actions, got ${actionLabels.join(", ")}`);
  }
  await currentRow.getByRole("button", { name: "详情", exact: true }).click();
  await page.locator(".modal.commission-detail-modal").waitFor({ timeout: 10000 });
  const detailText = await page.locator(".commission-detail-modal").innerText();
  if (!detailText.includes("币种：NGN") || !detailText.includes("月末待付") || !detailText.includes("计佣基数")) {
    throw new Error(`Commission detail must preserve currency and ledger-specific metrics, got ${detailText}`);
  }
  await page.locator(".commission-detail-ledger th", { hasText: "计佣基数" }).waitFor({ timeout: 10000 });
  if (!detailText.includes("本期佣金事件")) {
    throw new Error(`Commission detail must expose the ledger section, got ${detailText}`);
  }
  await page.locator("#modalCancel").click();
  await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
}

async function assertPaginatedFooterLayout(page) {
  await clickMenu(page, "佣金统计");
  const layout = await page.evaluate(() => {
    const pageNode = document.querySelector(".page");
    const tableWrap = document.querySelector(".table-wrap");
    const pagination = document.querySelector(".table-pagination");
    if (!pageNode || !tableWrap || !pagination) return null;
    const pageRect = pageNode.getBoundingClientRect();
    const tableRect = tableWrap.getBoundingClientRect();
    const paginationRect = pagination.getBoundingClientRect();
    return {
      tableBottomGap: Math.round(pageRect.bottom - tableRect.bottom),
      paginationBottomGap: Math.round(tableRect.bottom - paginationRect.bottom),
      paginatedClass: tableWrap.classList.contains("paginated-table")
    };
  });
  if (!layout?.paginatedClass || layout.tableBottomGap > 2 || layout.paginationBottomGap > 2) {
    throw new Error(`Paginated table footer should sit at the page bottom, got ${JSON.stringify(layout)}`);
  }
}

async function assertCommissionOrderDetailBack(page) {
  await clickMenu(page, "佣金统计");
  await page.evaluate(() => {
    state.filters.commissionStats = {};
    state.filterDrafts.commissionStats = {};
    render();
  });
  const row = page.locator("#tableBody tr").filter({ hasText: "Smoke Customer" }).first();
  await row.waitFor({ timeout: 10000 });
  await row.getByRole("button", { name: "详情", exact: true }).click();
  await page.locator(".modal.commission-detail-modal").waitFor({ timeout: 10000 });
  await page.getByRole("button", { name: "查看完整账本", exact: true }).click();
  await page.locator(".modal.account-flow-modal").waitFor({ timeout: 10000 });
  await page.locator("#modalTitle", { hasText: "佣金账本" }).waitFor({ timeout: 10000 });
  await page.locator(".commission-ledger-source-btn", { hasText: collectedSmokeOrderNo }).first().click();
  await page.locator(".modal.order-detail-modal").waitFor({ timeout: 10000 });
  await page.getByRole("button", { name: "返回", exact: true }).click();
  await page.locator(".modal.account-flow-modal").waitFor({ timeout: 10000 });
  if (!(await page.locator("#modalTitle", { hasText: "佣金账本" }).count())) {
    throw new Error("Order detail back button should return to the immutable commission ledger");
  }
  await page.locator("#modalClose").click();
  await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
}

async function assertAccountDetails(page) {
  await clickMenu(page, "账户信息");
  await page.locator(".account-details-panel").waitFor({ timeout: 10000 });
  if ((await page.locator(".account-details-card").count()) !== 2) {
    throw new Error("Account details page should show return and commission summary cards");
  }
  const row = page.locator("#tableBody tr").filter({ hasText: "Smoke Customer" }).first();
  await row.waitFor({ timeout: 10000 });
  const labels = await row.locator(".account-details-actions button").evaluateAll((buttons) => buttons.map((button) => button.textContent.trim()));
  if (labels.join("|") !== "退货详情|佣金账户流水") {
    throw new Error(`Account details actions should be return/commission detail, got ${labels.join(", ")}`);
  }

  await row.getByRole("button", { name: "退货详情", exact: true }).click();
  await page.locator(".modal.account-flow-modal").waitFor({ timeout: 10000 });
  await page.locator(".account-flow-table th", { hasText: "上次余额" }).waitFor({ timeout: 10000 });
  await page.locator(".account-flow-table td", { hasText: "Smoke Customer" }).first().waitFor({ timeout: 10000 });
  await page.locator(".account-flow-table td", { hasText: "退货" }).first().waitFor({ timeout: 10000 });
  await page.locator(".account-flow-table td", { hasText: "5,000" }).first().waitFor({ timeout: 10000 });
  await page.locator("#modalCancel").click();
  await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });

  await row.getByRole("button", { name: "佣金账户流水", exact: true }).click();
  await page.locator(".modal.account-flow-modal").waitFor({ timeout: 10000 });
  await page.locator(".account-flow-table th", { hasText: "事件" }).waitFor({ timeout: 10000 });
  await page.locator(".account-flow-table td", { hasText: "Smoke Customer" }).first().waitFor({ timeout: 10000 });
  await page.locator(".account-flow-table td", { hasText: "退货冲销" }).first().waitFor({ timeout: 10000 });
  await page.locator("#modalCancel").click();
  await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
}

async function assertPaymentDeductionAndStatsRules(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination
    });
    try {
      const testColor = goodsColorOptions().includes("1B") ? "1B" : goodsColorOptions()[0] || "1B";
      state.data.customers = [{
        id: 1,
        name: "Deduct Customer",
        phone: "",
        address: "",
        salesRep: "Deduct Rep",
        returnBalance: 500,
        commissionBalance: 999
      }];
      state.data.salesReps = [{ id: 1, name: "Deduct Rep", commissionRate: 0.003 }];
      state.data.goodsCategories = [{ id: 1, parentId: 0, name: "Deduct Category", code: "DED", priority: 1, hide: false, discount: 1, stockWarn: 1, remarks: "" }];
      state.data.goods = [{ id: 1, categoryId: 1, name: "Deduct Goods", size: "2", color: testColor, price: 500, discount: 1, stock: 8, warn: 1, promoted: 0, status: "启用" }];
      state.data.orders = [{
        id: 1,
        orderNo: "DED-ORDER",
        date: "2026-05-01 08:00:00",
        customer: "Deduct Customer",
        salesRep: "Deduct Rep",
        quantity: 2,
        orderAmount: 1000,
        payableAmount: 1000,
        paidAmount: 0,
        arrearsAmount: 1000,
        status: "待付款",
        paymentRecords: [],
        stockDeducted: true,
        items: [{ goodsId: 1, itemName: "Deduct Goods", size: "2", color: testColor, unitPrice: 500, quantity: 2, amount: 1000 }]
      }];
      state.data.returns = [];
      state.filters = {
        commissionStats: { "统计周期": "2026-06" },
        customerAccounts: { "统计方式": "按月", "统计周期": "2026-06" },
        salesRepStats: { "统计周期": "2026-06" }
      };
      state.filterDrafts = JSON.parse(JSON.stringify(state.filters));
      state.pagination = {};

      const order = state.data.orders[0];
      const validation = applyOrderPayment(order, { cashAmount: 200, returnDeduction: 100, commissionDeduction: 300 }, "转账", "订单还款");
      if (validation) return { error: validation };
      order.paymentRecords[order.paymentRecords.length - 1].time = "2026-06-10 09:00:00";

      state.data.returns = [{
        id: 1,
        returnNo: "DED-RETURN-1",
        sourceOrderNo: "DED-ORDER",
        date: "2026-06-11",
        customer: "Deduct Customer",
        salesRep: "Deduct Rep",
        quantity: 1,
        deductionAmount: 500,
        items: [{ goodsId: 1, itemName: "Deduct Goods", size: "2", color: testColor, unitPrice: 500, quantity: 1, amount: 500 }]
      }];
      await persist("test-fixture-import");
      const deleteMessages = [];
      const originalAlert = window.alert;
      const originalConfirm = window.confirm;
      const originalPrompt = window.prompt;
      try {
        window.alert = (message) => deleteMessages.push(String(message));
        window.confirm = () => true;
        await deleteRow({ id: "returnService", entity: "returns" }, state.data.returns[0]);
      } finally {
        window.alert = originalAlert;
        window.confirm = originalConfirm;
      }

      const customerRenameMessages = [];
      try {
        window.alert = (message) => customerRenameMessages.push(String(message));
        await openEditor({ id: "customerManage", entity: "customers" }, state.data.customers[0]);
        await state.modal.onSave({ ...state.data.customers[0], name: "Renamed Deduct Customer" });
        closeModal();
      } finally {
        window.alert = originalAlert;
      }

      const goodsDeleteMessages = [];
      try {
        window.alert = (message) => goodsDeleteMessages.push(String(message));
        window.confirm = () => true;
        await deleteRow({ id: "goodsManage", entity: "goods" }, state.data.goods[0]);
      } finally {
        window.alert = originalAlert;
        window.confirm = originalConfirm;
      }

      const goodsIdentityMessages = [];
      try {
        window.alert = (message) => goodsIdentityMessages.push(String(message));
        await saveGoodsMaintainRow(state.data.goods[0], {
          color: { value: testColor },
          size: { value: "4" },
          warn: { value: 3 },
          price: { value: 700 },
          discount: { value: 1 },
          promoted: { value: "否" },
          priority: { value: 0 },
          promotedPriority: { value: 0 }
        }, false);
      } finally {
        window.alert = originalAlert;
      }
      const goodsAfterIdentitySaveAttempt = { ...state.data.goods[0] };

      const goodsNonIdentityMessages = [];
      try {
        window.alert = (message) => goodsNonIdentityMessages.push(String(message));
        await saveGoodsMaintainRow(state.data.goods[0], {
          color: { value: testColor },
          size: { value: "2" },
          warn: { value: 3 },
          price: { value: 700 },
          discount: { value: 1 },
          promoted: { value: "否" },
          priority: { value: 0 },
          promotedPriority: { value: 0 }
        }, false);
      } finally {
        window.alert = originalAlert;
      }
      const goodsAfterNonIdentitySave = { ...state.data.goods[0] };

      const beforeOrderDelete = {
        customer: { ...state.data.customers[0] },
        order: { paidAmount: order.paidAmount, arrearsAmount: order.arrearsAmount, paymentMethod: order.paymentMethod, record: { ...order.paymentRecords[0] } },
        dailyRow: dailySalesRows().find((row) => row.date === "2026-06-10"),
        accountRow: customerAccountRows().find((row) => row.name === "Deduct Customer"),
        salesRow: salesRepSummary().find((row) => row.name === "Deduct Rep"),
        paymentRow: paymentRowsForOrder(order)[0],
        orderEditError: validateOrderPaymentTotal({ paidAmount: 700, payableAmount: 600 }),
        missingSourceError: validateReturnAgainstSource({ customer: "Deduct Customer", items: [] }),
        overReturnError: validateReturnAgainstSource({
          sourceOrderNo: "DED-ORDER",
          customer: "Deduct Customer",
          items: [{ goodsId: 1, itemName: "Deduct Goods", size: "2", color: testColor, unitPrice: 500, quantity: 2, amount: 1000 }]
        }),
        paidCustomerChangeError: validateOrderEditLocks(order, { ...order, customer: "Other Customer" }),
        linkedReturnItemEditError: validateOrderEditLocks(order, {
          ...order,
          items: [{ goodsId: 1, itemName: "Deduct Goods", size: "2", color: testColor, unitPrice: 500, quantity: 1, amount: 500 }]
        }),
        customerRenameMessage: customerRenameMessages.join(" | "),
        customerNameAfterRenameAttempt: state.data.customers[0].name,
        goodsDeleteMessage: goodsDeleteMessages.join(" | "),
        goodsStillExistsAfterDeleteAttempt: state.data.goods.some((item) => item.id === 1),
        stockAfterGoodsDeleteAttempt: state.data.goods[0].stock,
        goodsIdentityChangeMessage: goodsIdentityMessages.join(" | "),
        goodsAfterIdentitySaveAttempt,
        goodsNonIdentityMessage: goodsNonIdentityMessages.join(" | "),
        goodsAfterNonIdentitySave,
        protectedReturnDeleteMessage: deleteMessages.join(" | "),
        protectedReturnStillExists: state.data.returns.some((item) => item.id === 1),
        returnBalanceAfterDeleteAttempt: state.data.customers[0].returnBalance
      };

      const sourceOrderDeleteMessages = [];
      try {
        window.alert = (message) => sourceOrderDeleteMessages.push(String(message));
        window.confirm = () => true;
        await deleteRow({ id: "orderMoney", entity: "orders" }, order);
      } finally {
        window.alert = originalAlert;
        window.confirm = originalConfirm;
      }
      const sourceOrderDelete = {
        messages: sourceOrderDeleteMessages.join(" | "),
        orderStillExists: state.data.orders.some((item) => item.id === 1),
        returnStillExists: state.data.returns.some((item) => item.id === 1),
        returnBalance: state.data.customers[0].returnBalance,
        commissionBalance: state.data.customers[0].commissionBalance,
        stock: state.data.goods[0].stock
      };

      state.data.returns = [];
      await persist("test-fixture-import");
      const orderDeleteMessages = [];
      try {
        window.alert = (message) => orderDeleteMessages.push(String(message));
        window.confirm = () => true;
        window.prompt = () => "Smoke test void reason";
        await deleteRow({ id: "orderMoney", entity: "orders" }, order);
      } finally {
        window.alert = originalAlert;
        window.confirm = originalConfirm;
        window.prompt = originalPrompt;
      }
      const trashPage = await window.desktopAPI?.queryDatabaseList?.({ module: "orderTrash", filters: { search: "DED-ORDER" }, page: 1, pageSize: 20 });
      const deletedOrder = (trashPage?.rows || []).find((item) => item.id === 1 || item.orderNo === "DED-ORDER") || null;
      const orderDelete = {
        messages: orderDeleteMessages.join(" | "),
        orderStillExists: Boolean(deletedOrder),
        deletedAt: deletedOrder?.deletedAt || "",
        deleteReason: deletedOrder?.deleteReason || "",
        returnBalance: state.data.customers[0].returnBalance,
        commissionBalance: state.data.customers[0].commissionBalance,
        stock: state.data.goods[0].stock,
        audit: (state.data.auditLog || []).find((record) => record.entityId === 1 && record.detail?.adjustment) || null
      };

      state.data.customers[0].returnBalance = 800;
      state.data.returns = [
        {
          id: 1,
          returnNo: "DED-RETURN-1",
          sourceOrderNo: "DED-ORDER",
          date: "2026-06-11",
          customer: "Deduct Customer",
          salesRep: "Deduct Rep",
          quantity: 1,
          deductionAmount: 500,
          items: [{ goodsId: 1, itemName: "Deduct Goods", size: "2", color: testColor, unitPrice: 500, quantity: 1, amount: 500 }]
        },
        {
          id: 2,
          returnNo: "DED-RETURN-2",
          sourceOrderNo: "DED-ORDER",
          date: "2026-06-12",
          customer: "Deduct Customer",
          salesRep: "Deduct Rep",
          quantity: 1,
          deductionAmount: 500,
          items: [{ goodsId: 1, itemName: "Deduct Goods", size: "2", color: testColor, unitPrice: 500, quantity: 1, amount: 500 }]
        }
      ];
      await persist("test-fixture-import");
      const batchDeleteMessages = [];
      try {
        window.alert = (message) => batchDeleteMessages.push(String(message));
        window.confirm = () => true;
        state.tableVisibleModuleId = "returnService";
        state.tableVisibleRows = [...state.data.returns];
        await batchDeleteCurrentRows({ id: "returnService", entity: "returns" });
      } finally {
        window.alert = originalAlert;
        window.confirm = originalConfirm;
      }

      return {
        ...beforeOrderDelete,
        sourceOrderDelete,
        orderDelete,
        batchReturnDelete: {
          message: batchDeleteMessages.join(" | "),
          count: state.data.returns.length,
          returnBalance: state.data.customers[0].returnBalance
        }
      };
    } finally {
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      render();
    }
  });

  if (result.error) throw new Error(`Deduction payment should save, got ${result.error}`);
  if (Number(result.customer.returnBalance) !== 400 || Number(result.customer.commissionBalance) !== 699) {
    throw new Error(`Payment deductions should reduce account balances, got ${JSON.stringify(result.customer)}`);
  }
  if (Number(result.order.paidAmount) !== 600 || Number(result.order.arrearsAmount) !== 400) {
    throw new Error(`Payment deductions should reduce order arrears, got ${JSON.stringify(result.order)}`);
  }
  if (!String(result.order.paymentMethod || "").includes(result.order.record.method)) {
    throw new Error(`Payment method summary should update immediately after payment, got ${JSON.stringify(result.order)}`);
  }
  if (!result.dailyRow || Number(result.dailyRow.paidAmount || 0) + Number(result.dailyRow.pastPayment || 0) !== 200 || Number(result.dailyRow.totalReceived) !== 200) {
    throw new Error(`Daily sales should count past repayments by payment date and cash amount, got ${JSON.stringify(result.dailyRow)}`);
  }
  if (!result.accountRow || Number(result.accountRow.paidAmount || 0) + Number(result.accountRow.pastPayment || 0) !== 200 || Number(result.accountRow.commissionBalance) !== 300 || Number(result.accountRow.returnBalance) !== 100) {
    throw new Error(`Customer account stats should use payment record deductions, got ${JSON.stringify(result.accountRow)}`);
  }
  if (!result.salesRow || Number(result.salesRow.paidAmount || 0) + Number(result.salesRow.pastPayment || 0) !== 200 || Number(result.salesRow.commissionBalance) !== 300 || Number(result.salesRow.returnBalance) !== 100 || Number(result.salesRow.performanceAmount) !== 0) {
    throw new Error(`Sales rep stats should use payment record deductions and return offset, got ${JSON.stringify(result.salesRow)}`);
  }
  if (!Array.isArray(result.paymentRow) || result.paymentRow.slice(1, 5).join("|") !== "₦ 600|₦ 200|₦ 100|₦ 300") {
    throw new Error(`Order payment detail should split cash/return/commission amounts, got ${JSON.stringify(result.paymentRow)}`);
  }
  if (!result.orderEditError || result.missingSourceError || !result.overReturnError) {
    throw new Error(`Order edit/over-return validation should reject invalid data while unlinked returns remain allowed, got ${JSON.stringify(result)}`);
  }
  if (!result.paidCustomerChangeError || !result.linkedReturnItemEditError) {
    throw new Error(`Order edit locks should reject paid customer changes and linked return item changes, got ${JSON.stringify(result)}`);
  }
  if (!result.customerRenameMessage.includes("不能修改客户名称") || result.customerNameAfterRenameAttempt !== "Deduct Customer") {
    throw new Error(`Customer rename with linked business data should be blocked, got ${JSON.stringify(result)}`);
  }
  if (!result.goodsDeleteMessage.includes("不能删除") || !result.goodsStillExistsAfterDeleteAttempt || Number(result.stockAfterGoodsDeleteAttempt) !== 8) {
    throw new Error(`Deleting goods with linked business data should be blocked, got ${JSON.stringify(result)}`);
  }
  if (!result.goodsIdentityChangeMessage.includes("不能修改尺寸") || result.goodsAfterIdentitySaveAttempt.size !== "2" || Number(result.goodsAfterIdentitySaveAttempt.price) !== 500) {
    throw new Error(`Editing identity fields for linked goods should be blocked without changing goods, got ${JSON.stringify(result)}`);
  }
  if (result.goodsNonIdentityMessage || result.goodsAfterNonIdentitySave.size !== "2" || Number(result.goodsAfterNonIdentitySave.price) !== 700 || Number(result.goodsAfterNonIdentitySave.warn) !== 3) {
    throw new Error(`Editing non-identity fields for linked goods should remain allowed, got ${JSON.stringify(result)}`);
  }
  if (!result.protectedReturnDeleteMessage.includes("不能删除") || !result.protectedReturnStillExists || Number(result.returnBalanceAfterDeleteAttempt) !== 400) {
    throw new Error(`Deleting a return with used credit should be blocked without changing balance, got ${JSON.stringify(result)}`);
  }
  if (!result.sourceOrderDelete.messages.includes("不能删除") || !result.sourceOrderDelete.orderStillExists || !result.sourceOrderDelete.returnStillExists || Number(result.sourceOrderDelete.returnBalance) !== 400 || Number(result.sourceOrderDelete.commissionBalance) !== 699 || Number(result.sourceOrderDelete.stock) !== 8) {
    throw new Error(`Deleting a source order with linked returns should be blocked without side effects, got ${JSON.stringify(result.sourceOrderDelete)}`);
  }
  if (!result.orderDelete.orderStillExists || !result.orderDelete.deletedAt || result.orderDelete.deleteReason !== "Smoke test void reason" || Number(result.orderDelete.returnBalance) !== 500 || Number(result.orderDelete.commissionBalance) !== 1000 || Number(result.orderDelete.stock) !== 10) {
    throw new Error(`Deleting a financial order should retain it in trash and restore stock/account deductions, got ${JSON.stringify(result.orderDelete)}`);
  }
  if (!result.orderDelete.audit || Number(result.orderDelete.audit.detail?.restoredReturnDeduction || 0) !== 100 || Number(result.orderDelete.audit.detail?.restoredCommissionDeduction || 0) !== 300 || Number(result.orderDelete.audit.detail?.adjustment?.orderAmount || 0) >= 0) {
    throw new Error(`Order trash audit should include restored deductions and negative adjustment detail, got ${JSON.stringify(result.orderDelete.audit)}`);
  }
  if (!result.batchReturnDelete.message.includes("批量删除已取消") || Number(result.batchReturnDelete.count) !== 2 || Number(result.batchReturnDelete.returnBalance) !== 800) {
    throw new Error(`Batch deleting returns should block when aggregate credit was used, got ${JSON.stringify(result.batchReturnDelete)}`);
  }
}

async function assertDuplicateCustomerAccountBalances(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination
    });
    try {
      state.data.customers = [
        { id: 1, name: "Duplicate Account", phone: "", address: "", salesRep: "Duplicate Rep", returnBalance: 100, commissionBalance: 0 },
        { id: 2, name: "duplicate account", phone: "", address: "", salesRep: "Duplicate Rep", returnBalance: 400, commissionBalance: 300 }
      ];
      state.data.salesReps = [{ id: 1, name: "Duplicate Rep", commissionRate: 0.01 }];
      state.data.orders = [{
        id: 1,
        orderNo: "DUP-ACCOUNT-ORDER",
        date: "2026-06-01 10:00:00",
        customer: "Duplicate Account",
        salesRep: "Duplicate Rep",
        quantity: 1,
        orderAmount: 800,
        payableAmount: 800,
        paidAmount: 0,
        arrearsAmount: 800,
        status: "待付款",
        items: []
      }];
      state.data.returns = [];
      state.data.auditLog = [];
      const order = state.data.orders[0];
      const beforeReturn = customerAccountBalance(order.customer, "returnBalance");
      const beforeCommission = customerAccountBalance(order.customer, "commissionBalance");
      const validation = applyOrderPayment(order, { cashAmount: 0, returnDeduction: 500, commissionDeduction: 300 }, "转账", "订单还款");
      const summary = customerSummary().find((row) => sameCustomerName(row.name, order.customer));
      return {
        validation,
        beforeReturn,
        beforeCommission,
        balances: state.data.customers.map((customer) => ({
          name: customer.name,
          returnBalance: customer.returnBalance,
          commissionBalance: customer.commissionBalance
        })),
        aggregateReturn: customerAccountBalance(order.customer, "returnBalance"),
        aggregateCommission: customerAccountBalance(order.customer, "commissionBalance"),
        paidAmount: order.paidAmount,
        arrearsAmount: order.arrearsAmount,
        paymentRecord: order.paymentRecords?.[0],
        summaryReturn: summary?.returnBalance,
        summaryCommission: summary?.commissionBalance
      };
    } finally {
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });
  if (result.validation || Number(result.beforeReturn) !== 500 || Number(result.beforeCommission) !== 300) {
    throw new Error(`Duplicate customer balances should be available before deduction, got ${JSON.stringify(result)}`);
  }
  if (Number(result.aggregateReturn) !== 0 || Number(result.aggregateCommission) !== 0 || Number(result.paidAmount) !== 800 || Number(result.arrearsAmount) !== 0) {
    throw new Error(`Duplicate customer balances should be consumed across matching records, got ${JSON.stringify(result)}`);
  }
  if (Number(result.paymentRecord?.returnDeduction || 0) !== 500 || Number(result.paymentRecord?.commissionDeduction || 0) !== 300 || Number(result.summaryReturn || 0) !== 0 || Number(result.summaryCommission || 0) !== 0) {
    throw new Error(`Duplicate customer account summaries should match consumed deductions, got ${JSON.stringify(result)}`);
  }
}

async function assertModalSavePreventsDuplicatePayment(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination
    });
    const originalAlert = window.alert;
    const alerts = [];
    try {
      window.alert = (message) => alerts.push(String(message));
      state.data.customers = [{ id: 1, name: "Double Pay Customer", phone: "", address: "", salesRep: "Double Pay Rep", returnBalance: 0, commissionBalance: 0 }];
      state.data.salesReps = [{ id: 1, name: "Double Pay Rep", commissionRate: 0.01 }];
      state.data.goodsCategories = [{ id: 1, parentId: 0, name: "Double Pay Category", code: "DOUBLE-PAY", priority: 1, hide: false, discount: 1, stockWarn: 1, remarks: "" }];
      state.data.goods = [{ id: 1, categoryId: 1, name: "Double Pay Goods", size: "2", color: "NATURE", price: 100, discount: 1, stock: 10, warn: 1, status: "启用" }];
      state.data.orders = [{
        id: 1,
        orderNo: "SO-DOUBLE-PAY",
        date: "2026-06-01 10:00:00",
        customer: "Double Pay Customer",
        salesRep: "Double Pay Rep",
        quantity: 10,
        orderAmount: 1000,
        payableAmount: 1000,
        paidAmount: 0,
        arrearsAmount: 1000,
        status: "待付款",
        items: [{ goodsId: 1, itemName: "Double Pay Goods", size: "2", color: "NATURE", unitPrice: 100, quantity: 10, amount: 1000 }]
      }];
      state.data.returns = [];
      state.data.auditLog = [];
      await persist("test-fixture-import");

      openPaymentDialog({ id: "legacyPaymentDoubleSubmit", title: "订单", entity: "orders" }, state.data.orders[0], "登记还款");
      const amount = dom.modalBody.querySelector("input[data-key='amount']");
      amount.value = "100";
      amount.dispatchEvent(new Event("input", { bubbles: true }));
      amount.dispatchEvent(new Event("change", { bubbles: true }));
      const save = document.querySelector("#modalSave");
      const first = save.onclick();
      const second = save.onclick();
      await Promise.allSettled([first, second]);
      await new Promise((resolve) => {
        const deadline = performance.now() + 1000;
        const waitForCloseMotion = () => {
          if (dom.modalBackdrop.classList.contains("hidden") || performance.now() >= deadline) return resolve();
          requestAnimationFrame(waitForCloseMotion);
        };
        waitForCloseMotion();
      });

      const order = state.data.orders[0];
      return {
        paidAmount: order.paidAmount,
        arrearsAmount: order.arrearsAmount,
        paymentRecordCount: order.paymentRecords?.length || 0,
        auditCount: state.data.auditLog.filter((record) => record.action === "订单还款").length,
        alerts,
        modalOpen: !dom.modalBackdrop.classList.contains("hidden")
      };
    } finally {
      closeModal();
      window.alert = originalAlert;
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });
  if (Number(result.paidAmount) !== 100 || Number(result.arrearsAmount) !== 900 || result.paymentRecordCount !== 1 || result.auditCount !== 1 || result.modalOpen) {
    throw new Error(`Double-clicking modal save should not duplicate partial payments, got ${JSON.stringify(result)}`);
  }
}

async function assertModalRequiredFieldsGuard(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination
    });
    const originalAlert = window.alert;
    const alerts = [];
    try {
      window.alert = (message) => alerts.push(String(message));
      state.data.users = [{ id: 1, nickname: "Admin", username: "admin", password: "admin123", role: "管理员", status: "启用" }];
      state.data.roles = [{ id: 1, name: "管理员", code: "admin", scope: "全部", permissions: state.modules.map((mod) => mod.id) }];
      state.data.auditLog = [];

      openUserEditor({ id: "userManage", entity: "users" });
      await document.querySelector("#modalSave").onclick();

      return {
        alerts,
        userCount: state.data.users.length,
        auditCount: state.data.auditLog.length,
        modalOpen: !dom.modalBackdrop.classList.contains("hidden"),
        saveDisabled: document.querySelector("#modalSave").disabled
      };
    } finally {
      closeModal();
      window.alert = originalAlert;
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });
  if (!result.alerts.some((message) => message.includes("请填写昵称")) || result.userCount !== 1 || result.auditCount !== 0 || !result.modalOpen || result.saveDisabled) {
    throw new Error(`Required modal fields should block empty saves without side effects, got ${JSON.stringify(result)}`);
  }
}

async function assertCurrentUserCannotDisableSelf(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination,
      currentUser: state.currentUser
    });
    const originalAlert = window.alert;
    const alerts = [];
    try {
      window.alert = (message) => alerts.push(String(message));
      const admin = { id: 1, nickname: "Admin", username: "admin", password: "admin123", role: "管理员", status: "启用" };
      state.currentUser = admin;
      state.data.users = [admin];
      state.data.roles = [{ id: 1, name: "管理员", code: "admin", scope: "全部", permissions: state.modules.map((mod) => mod.id) }];
      state.data.auditLog = [];

      openUserEditor({ id: "userManage", entity: "users" }, state.data.users[0]);
      const status = dom.modalBody.querySelector("select[data-key='status']");
      status.value = "禁用";
      status.dispatchEvent(new Event("change", { bubbles: true }));
      await document.querySelector("#modalSave").onclick();

      return {
        alerts,
        userStatus: state.data.users[0].status,
        currentUser: state.currentUser?.username || "",
        currentStatus: state.currentUser?.status || "",
        auditCount: state.data.auditLog.length,
        modalOpen: !dom.modalBackdrop.classList.contains("hidden")
      };
    } finally {
      closeModal();
      window.alert = originalAlert;
      state.currentUser = snapshot.currentUser;
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });
  if (!result.alerts.some((message) => message.includes("当前登录用户不能禁用")) || result.userStatus !== "启用" || result.currentUser !== "admin" || result.currentStatus !== "启用" || result.auditCount !== 0 || !result.modalOpen) {
    throw new Error(`Current user should not be able to disable itself, got ${JSON.stringify(result)}`);
  }
}

async function assertAdminUserIdentityProtected(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination,
      currentUser: state.currentUser,
      storedUser: localStorage.getItem("businessManagerCurrentUser") || ""
    });
    const originalAlert = window.alert;
    const alerts = [];
    try {
      window.alert = (message) => alerts.push(String(message));
      const permissions = state.modules.map((mod) => mod.id);
      state.data.roles = [
        { id: 1, name: "管理员", code: "admin", scope: "全部", permissions },
        { id: 2, name: "Limited", code: "limited", scope: "指定销售代表", dataScopeSalesReps: [], permissions: ["createOrder"] }
      ];
      state.data.users = [
        { id: 1, nickname: "Admin", username: "admin", password: "admin123", roleId: 1, role: "管理员", status: "启用" },
        { id: 2, nickname: "Manager", username: "manager", password: "manager123", roleId: 1, role: "管理员", status: "启用" }
      ];
      state.data.settings.systemAdminRoleId = 1;
      state.currentUser = state.data.users[1];
      localStorage.setItem("businessManagerCurrentUser", "manager");
      state.data.auditLog = [];
      await persist("test-fixture-import");

      openUserEditor({ id: "userManage", entity: "users" }, state.data.users[0]);
      const username = dom.modalBody.querySelector("input[data-key='username']");
      const role = dom.modalBody.querySelector("select[data-key='role']");
      username.value = "root";
      username.dispatchEvent(new Event("input", { bubbles: true }));
      role.value = "Limited";
      role.dispatchEvent(new Event("change", { bubbles: true }));
      await document.querySelector("#modalSave").onclick();
      await new Promise((resolve) => {
        const deadline = performance.now() + 1000;
        const waitForCloseMotion = () => {
          if (dom.modalBackdrop.classList.contains("hidden") || performance.now() >= deadline) return resolve();
          requestAnimationFrame(waitForCloseMotion);
        };
        waitForCloseMotion();
      });

      return {
        alerts,
        adminUser: state.data.users.find((user) => user.id === 1),
        currentUser: state.currentUser?.username || "",
        storedUser: localStorage.getItem("businessManagerCurrentUser") || "",
        auditCount: state.data.auditLog.length,
        modalOpen: !dom.modalBackdrop.classList.contains("hidden")
      };
    } finally {
      closeModal();
      window.alert = originalAlert;
      state.currentUser = snapshot.currentUser;
      if (snapshot.storedUser) localStorage.setItem("businessManagerCurrentUser", snapshot.storedUser);
      else localStorage.removeItem("businessManagerCurrentUser");
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });
  if (result.alerts.length || result.adminUser.username !== "root" || result.adminUser.role !== "Limited" || Number(result.adminUser.roleId) !== 2 || result.currentUser !== "manager" || result.storedUser !== "manager" || result.auditCount < 1 || result.modalOpen) {
    throw new Error(`Username admin should not be treated as the protected administrator identity, got ${JSON.stringify(result)}`);
  }
}

async function assertCurrentUserRoleAndSessionGuards(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination,
      currentUser: state.currentUser,
      storedUser: localStorage.getItem("businessManagerCurrentUser") || ""
    });
    const originalAlert = window.alert;
    const alerts = [];
    try {
      window.alert = (message) => alerts.push(String(message));
      const permissions = state.modules.map((mod) => mod.id);
      state.data.roles = [
        { id: 1, name: "管理员", code: "admin", scope: "全部", permissions },
        { id: 2, name: "Limited", code: "limited", scope: "指定销售代表", dataScopeSalesReps: [], permissions: ["createOrder"] }
      ];
      state.data.users = [
        { id: 10, nickname: "Self", username: "self_old", password: "self123", role: "管理员", status: "启用" },
        { id: 1, nickname: "Admin", username: "admin", password: "admin123", role: "管理员", status: "启用" }
      ];
      state.currentUser = state.data.users[0];
      localStorage.setItem("businessManagerCurrentUser", "self_old");
      state.data.auditLog = [];
      await persist("test-fixture-import");

      // Importing credentials invalidates the old trusted session. Exercise
      // self-service rules with a real login instead of only changing renderer state.
      await window.desktopAPI.logout();
      const selfSession = await window.desktopAPI.login({ username: "self_old", password: "self123" });
      if (!selfSession?.authenticated) throw new Error("The self-service fixture must authenticate as its actual user.");
      await load();
      const selfUser = () => state.data.users.find(item => Number(item.id) === 10);
      state.currentUser = selfSession.user;
      localStorage.setItem("businessManagerCurrentUser", "self_old");
      state.data.auditLog = [];

      openUserEditor({ id: "userManage", entity: "users" }, selfUser());
      const role = dom.modalBody.querySelector("select[data-key='role']");
      role.value = "Limited";
      role.dispatchEvent(new Event("change", { bubbles: true }));
      await document.querySelector("#modalSave").onclick();
      const blocked = {
        alerts: [...alerts],
        user: { ...selfUser() },
        currentUser: state.currentUser?.username || "",
        storedUser: localStorage.getItem("businessManagerCurrentUser") || "",
        auditCount: state.data.auditLog.length,
        modalOpen: !dom.modalBackdrop.classList.contains("hidden")
      };
      closeModal();

      alerts.length = 0;
      openUserEditor({ id: "userManage", entity: "users" }, selfUser());
      const username = dom.modalBody.querySelector("input[data-key='username']");
      username.value = "self_new";
      username.dispatchEvent(new Event("input", { bubbles: true }));
      await document.querySelector("#modalSave").onclick();
      await new Promise((resolve) => {
        const deadline = performance.now() + 1000;
        const waitForCloseMotion = () => {
          if (dom.modalBackdrop.classList.contains("hidden") || performance.now() >= deadline) return resolve();
          requestAnimationFrame(waitForCloseMotion);
        };
        waitForCloseMotion();
      });

      return {
        blocked,
        user: state.data.users.find((item) => item.id === 10) || null,
        currentUser: state.currentUser?.username || "",
        storedUser: localStorage.getItem("businessManagerCurrentUser") || "",
        auditCount: state.data.auditLog.filter((record) => record.action === "用户编辑").length,
        modalOpen: !dom.modalBackdrop.classList.contains("hidden")
      };
    } finally {
      closeModal();
      window.alert = originalAlert;
      await window.desktopAPI.logout();
      const cleanupSession = await window.desktopAPI.login({ username: "admin", password: "admin123" });
      if (!cleanupSession?.authenticated) throw new Error("The administrator must authenticate before restoring the self-service fixture.");
      state.currentUser = snapshot.currentUser;
      if (snapshot.storedUser) localStorage.setItem("businessManagerCurrentUser", snapshot.storedUser);
      else localStorage.removeItem("businessManagerCurrentUser");
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      await window.desktopAPI.logout();
      const restoredSession = await window.desktopAPI.login({ username: "admin", password: "admin123" });
      if (!restoredSession?.authenticated) throw new Error("The restored fixture must retain the administrator login.");
      state.currentUser = restoredSession.user;
      render();
    }
  });
  if (!result.blocked.alerts.some((message) => message.includes("当前登录用户不能修改自己的角色")) || result.blocked.user.role !== "管理员" || result.blocked.currentUser !== "self_old" || result.blocked.storedUser !== "self_old" || result.blocked.auditCount !== 0 || !result.blocked.modalOpen) {
    throw new Error(`Current user role changes should be blocked, got ${JSON.stringify(result.blocked)}`);
  }
  if (result.user.username !== "self_new" || result.currentUser !== "self_new" || result.auditCount !== 1 || result.modalOpen) {
    throw new Error(`Current user rename should update the active session, got ${JSON.stringify(result)}`);
  }
}

async function assertAdminRoleIdentityProtected(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination,
      currentUser: state.currentUser
    });
    const originalAlert = window.alert;
    const alerts = [];
    try {
      window.alert = (message) => alerts.push(String(message));
      const permissions = state.modules.map((mod) => mod.id);
      state.currentUser = { id: 1, nickname: "Admin", username: "admin", password: "admin123", role: "管理员", status: "启用" };
      state.data.users = [state.currentUser];
      state.data.roles = [{ id: 1, name: "管理员", code: "admin", scope: "全部", permissions }];
      state.data.auditLog = [];

      openRoleEditor({ id: "roleManage", entity: "roles" }, state.data.roles[0]);
      const nameInput = dom.modalBody.querySelector("input[data-key='name']");
      nameInput.value = "Not Admin";
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      await document.querySelector("#modalSave").onclick();
      const blocked = {
        alerts: [...alerts],
        role: { ...state.data.roles[0] },
        auditCount: state.data.auditLog.length,
        modalOpen: !dom.modalBackdrop.classList.contains("hidden")
      };
      closeModal();

      alerts.length = 0;
      openRoleEditor({ id: "roleManage", entity: "roles" }, state.data.roles[0]);
      dom.modalBody.querySelectorAll(".permission-box input").forEach((input) => {
        input.checked = false;
      });
      await document.querySelector("#modalSave").onclick();
      const audit = state.data.auditLog.find((record) => record.action === "角色编辑");
      await new Promise((resolve) => {
        const deadline = performance.now() + 1000;
        const waitForCloseMotion = () => {
          if (dom.modalBackdrop.classList.contains("hidden") || performance.now() >= deadline) return resolve();
          requestAnimationFrame(waitForCloseMotion);
        };
        waitForCloseMotion();
      });
      return {
        blocked,
        role: state.data.roles[0],
        allowedIds: allowedModules().map((mod) => mod.id),
        moduleCount: state.modules.length,
        rendererPermissionCount: allRendererPermissionIds().length,
        visibleModuleCount: state.modules.filter((mod) => !mod.hidden).length,
        auditDetail: audit?.detail || null,
        finalModalOpen: !dom.modalBackdrop.classList.contains("hidden")
      };
    } finally {
      closeModal();
      window.alert = originalAlert;
      state.currentUser = snapshot.currentUser;
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });
  if (!result.blocked.alerts.some((message) => message.includes("管理员角色不能修改名称或编码")) || result.blocked.role.name !== "管理员" || result.blocked.role.code !== "admin" || result.blocked.auditCount !== 0 || !result.blocked.modalOpen) {
    throw new Error(`Admin role identity changes should be blocked, got ${JSON.stringify(result.blocked)}`);
  }
  if ((result.role.permissions || []).length !== result.rendererPermissionCount
    || (result.allowedIds || []).includes("createOrder")
    || (result.allowedIds || []).length !== result.visibleModuleCount - 1
    || Number(result.auditDetail?.permissionCount || 0) !== result.rendererPermissionCount
    || result.finalModalOpen) {
    throw new Error(`Admin role should keep all permissions after save, got ${JSON.stringify(result)}`);
  }
}

async function assertCurrentRoleKeepsRoleManage(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination,
      currentUser: state.currentUser
    });
    const originalAlert = window.alert;
    const alerts = [];
    try {
      window.alert = (message) => alerts.push(String(message));
      state.data.settings.systemAdminRoleId = 1;
      state.data.roles = [
        { id: 1, name: "Protected Admin", code: "protected_admin", scope: "全部", permissions: state.modules.map((mod) => mod.id) },
        { id: 2, name: "Self Manager", code: "self_manager", scope: "全部", permissions: ["roleManage", "createOrder"] }
      ];
      state.data.users = [{ id: 2, nickname: "Self Manager", username: "self_manager", password: "self123", roleId: 2, role: "Self Manager", status: "启用" }];
      state.currentUser = state.data.users[0];
      state.data.auditLog = [];

      openRoleEditor({ id: "roleManage", entity: "roles" }, state.data.roles[1]);
      dom.modalBody.querySelectorAll(".permission-box input").forEach((input) => {
        input.checked = false;
      });
      await document.querySelector("#modalSave").onclick();

      return {
        alerts,
        permissions: state.data.roles[1].permissions,
        allowed: allowedModules().map((mod) => mod.id),
        auditCount: state.data.auditLog.length,
        modalOpen: !dom.modalBackdrop.classList.contains("hidden")
      };
    } finally {
      closeModal();
      window.alert = originalAlert;
      state.currentUser = snapshot.currentUser;
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });
  if (!result.alerts.some((message) => message.includes("必须保留角色管理权限")) || !result.permissions.includes("roleManage") || !result.allowed.includes("roleManage") || result.auditCount !== 0 || !result.modalOpen) {
    throw new Error(`Current user's role should keep role management permission, got ${JSON.stringify(result)}`);
  }
}

async function assertLegacyDisabledUserStatus(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination,
      currentUser: state.currentUser
    });
    const originalStoredUser = localStorage.getItem("businessManagerCurrentUser");
    try {
      const legacyUser = { id: 1, nickname: "Legacy Disabled", username: "legacy_disabled", password: "legacy123", role: "管理员", status: "绂佺敤" };
      state.data.users = [legacyUser];
      state.data.roles = [{ id: 1, name: "管理员", code: "admin", scope: "全部", permissions: state.modules.map((mod) => mod.id) }];
      state.currentUser = null;
      const usableBeforeNormalize = backupHasUsableLogin(state.data);
      const currentUsableBeforeNormalize = currentUserIsUsableInData(state.data, legacyUser);
      const ownerOptionsBeforeNormalize = inventoryOwnerOptions();
      normalizeData();
      const normalizedStatus = state.data.users[0].status;
      const usableAfterNormalize = backupHasUsableLogin(state.data);
      localStorage.setItem("businessManagerCurrentUser", "legacy_disabled");
      return {
        usableBeforeNormalize,
        currentUsableBeforeNormalize,
        ownerOptionsBeforeNormalize,
        normalizedStatus,
        usableAfterNormalize,
        restoredCurrentUser: currentUserIsUsableInData(state.data, legacyUser) ? legacyUser.username : "",
        restoredStoredUser: currentUserIsUsableInData(state.data, legacyUser) ? (localStorage.getItem("businessManagerCurrentUser") || "") : ""
      };
    } finally {
      state.currentUser = snapshot.currentUser;
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      if (originalStoredUser) localStorage.setItem("businessManagerCurrentUser", originalStoredUser);
      else localStorage.removeItem("businessManagerCurrentUser");
      await persist("test-fixture-import");
      render();
    }
  });
  if (result.usableBeforeNormalize || result.currentUsableBeforeNormalize || result.ownerOptionsBeforeNormalize.includes("legacy_disabled") || result.normalizedStatus !== "禁用" || result.usableAfterNormalize || result.restoredCurrentUser || result.restoredStoredUser) {
    throw new Error(`Legacy disabled user status should not be treated as usable, got ${JSON.stringify(result)}`);
  }
}

async function assertLegacyDisabledGoodsStatus(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination
    });
    try {
      state.data.goodsCategories = [{ id: 1, parentId: 0, name: "Legacy Goods Category", code: "LEGACY-GOODS", priority: 1, hide: false, discount: 1, stockWarn: 1, remarks: "" }];
      state.data.goods = [{ id: 1, categoryId: 1, name: "Legacy Disabled Goods", size: "2", color: "NATURE", price: 100, discount: 1, stock: 5, warn: 1, status: "绂佺敤" }];
      const activeBeforeNormalize = goodsStatusActive(state.data.goods[0]);
      const labelBeforeNormalize = goodsStatusLabel(state.data.goods[0]);
      normalizeData();
      return {
        activeBeforeNormalize,
        labelBeforeNormalize,
        normalizedStatus: state.data.goods[0].status,
        activeAfterNormalize: goodsStatusActive(state.data.goods[0]),
        labelAfterNormalize: goodsStatusLabel(state.data.goods[0])
      };
    } finally {
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });
  if (result.activeBeforeNormalize || result.labelBeforeNormalize !== "下架" || result.normalizedStatus !== "禁用" || result.activeAfterNormalize || result.labelAfterNormalize !== "下架") {
    throw new Error(`Legacy disabled goods status should be normalized as offline, got ${JSON.stringify(result)}`);
  }
}

async function assertBackupRejectsDuplicateIdentities(page) {
  const result = await page.evaluate(() => {
    const base = clone(state.data);
    const requiredKeys = ["customers", "salesReps", "goodsCategories", "goods", "orders", "returns", "inventoryMoves", "devices", "configs"];
    for (const key of requiredKeys) base[key] ||= [];
    function validationMessage(data) {
      try {
        validateBackupData(data);
        return "";
      } catch (error) {
        return error.message;
      }
    }
    const duplicateUsers = {
      ...clone(base),
      users: [
        { id: 1, username: "dup_user", password: "1", role: "管理员", status: "启用" },
        { id: 2, username: "DUP_USER", password: "2", role: "管理员", status: "启用" }
      ],
      roles: [{ id: 1, name: "管理员", code: "admin", permissions: state.modules.map((mod) => mod.id) }]
    };
    const duplicateRoleName = {
      ...clone(base),
      users: [{ id: 1, username: "backup_user", password: "1", role: "管理员", status: "启用" }],
      roles: [
        { id: 1, name: "管理员", code: "admin", permissions: state.modules.map((mod) => mod.id) },
        { id: 2, name: "管理员", code: "manager", permissions: ["orderMoney"] }
      ]
    };
    const duplicateRoleCodeAcrossName = {
      ...clone(base),
      users: [{ id: 1, username: "backup_user", password: "1", role: "operator", status: "启用" }],
      roles: [
        { id: 1, name: "operator", code: "sales", permissions: ["orderMoney"] },
        { id: 2, name: "Sales", code: "auditor", permissions: ["auditLog"] }
      ]
    };
    const selfMatchingRoleNameCode = {
      ...clone(base),
      users: [{ id: 1, username: "self_role_user", password: "1", role: "operator", status: "启用" }],
      roles: [{ id: 1, name: "operator", code: "operator", permissions: ["orderMoney"] }]
    };
    const validUsers = [{ id: 1, username: "backup_user", password: "1", role: "管理员", status: "启用" }];
    const validRoles = [{ id: 1, name: "管理员", code: "admin", permissions: state.modules.map((mod) => mod.id) }];
    const duplicateOrderNo = {
      ...clone(base),
      users: validUsers,
      roles: validRoles,
      orders: [
        { id: 1, orderNo: "DUP-BIZ-NO", customer: "A", date: "2026-06-01", items: [] },
        { id: 2, orderNo: " dup-biz-no ", customer: "B", date: "2026-06-02", items: [] }
      ]
    };
    const duplicateReturnNo = {
      ...clone(base),
      users: validUsers,
      roles: validRoles,
      returns: [
        { id: 1, returnNo: "DUP-RETURN-NO", sourceOrderNo: "SO-1", customer: "A", items: [] },
        { id: 2, returnNo: "dup-return-no", sourceOrderNo: "SO-2", customer: "B", items: [] }
      ]
    };
    const duplicateInventoryNo = {
      ...clone(base),
      users: validUsers,
      roles: validRoles,
      inventoryMoves: [
        { id: 1, orderNo: "DUP-INV-NO", status: "草稿", items: [] },
        { id: 2, orderNo: "dup-inv-no", status: "草稿", items: [] }
      ]
    };
    const duplicateConfigCode = {
      ...clone(base),
      users: validUsers,
      roles: validRoles,
      configs: [
        { id: 1, name: "Config A", code: "dup_config", value: "a" },
        { id: 2, name: "Config B", code: "DUP_CONFIG", value: "b" }
      ]
    };
    const duplicateDictionaryCode = {
      ...clone(base),
      users: validUsers,
      roles: validRoles,
      dictionaries: [
        { id: 1, name: "Dict A", code: "dup_dict", items: [] },
        { id: 2, name: "Dict B", code: "DUP_DICT", items: [] }
      ]
    };
    const duplicateDeviceId = {
      ...clone(base),
      users: validUsers,
      roles: validRoles,
      devices: [
        { id: 1, name: "Device A", deviceId: "dup_device" },
        { id: 2, name: "Device B", deviceId: "DUP_DEVICE" }
      ]
    };
    return {
      duplicateUsers: validationMessage(duplicateUsers),
      duplicateRoleName: validationMessage(duplicateRoleName),
      duplicateRoleCodeAcrossName: validationMessage(duplicateRoleCodeAcrossName),
      selfMatchingRoleNameCode: validationMessage(selfMatchingRoleNameCode),
      duplicateOrderNo: validationMessage(duplicateOrderNo),
      duplicateReturnNo: validationMessage(duplicateReturnNo),
      duplicateInventoryNo: validationMessage(duplicateInventoryNo),
      duplicateConfigCode: validationMessage(duplicateConfigCode),
      duplicateDictionaryCode: validationMessage(duplicateDictionaryCode),
      duplicateDeviceId: validationMessage(duplicateDeviceId)
    };
  });
  if (!result.duplicateUsers.includes("用户名") || !result.duplicateRoleName.includes("角色") || !result.duplicateRoleCodeAcrossName.includes("角色") || result.selfMatchingRoleNameCode || !result.duplicateOrderNo.includes("订单编号") || !result.duplicateReturnNo.includes("退货单编号") || !result.duplicateInventoryNo.includes("库存记录编号") || !result.duplicateConfigCode.includes("配置编码") || !result.duplicateDictionaryCode.includes("颜色配置编码") || !result.duplicateDeviceId.includes("设备ID")) {
    throw new Error(`Backup import should reject duplicate identities and business numbers, got ${JSON.stringify(result)}`);
  }
}

async function assertDisabledGoodsCannotBeNewOrderItems(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination
    });
    const originalAlert = window.alert;
    const alerts = [];
    try {
      window.alert = (message) => alerts.push(String(message));
      state.data.customers = [{ id: 1, name: "Disabled Goods Customer", phone: "", address: "", salesRep: "Disabled Goods Rep", returnBalance: 0, commissionBalance: 0 }];
      state.data.salesReps = [{ id: 1, name: "Disabled Goods Rep", commissionRate: 0.01 }];
      state.data.goodsCategories = [{ id: 1, parentId: 0, name: "Disabled Goods Category", code: "DISABLED-GOODS", priority: 1, hide: false, discount: 1, stockWarn: 1, remarks: "" }];
      state.data.goods = [{ id: 1, categoryId: 1, name: "Disabled Goods", size: "2", color: "NATURE", price: 100, discount: 1, stock: 5, warn: 1, status: "禁用" }];
      state.data.orders = [{
        id: 1,
        orderNo: "DISABLED-HISTORICAL",
        date: "2026-06-01 10:00:00",
        customer: "Disabled Goods Customer",
        salesRep: "Disabled Goods Rep",
        quantity: 1,
        orderAmount: 100,
        payableAmount: 100,
        paidAmount: 0,
        arrearsAmount: 100,
        status: "待付款",
        stockDeducted: true,
        items: [{ goodsId: 1, itemName: "Disabled Goods", size: "2", color: "NATURE", unitPrice: 100, quantity: 1, amount: 100 }]
      }];
      const createValidation = validateOrderGoodsStatus([{ goodsId: 1, itemName: "Disabled Goods", size: "2", color: "NATURE", quantity: 1 }], null);
      const unchangedEditValidation = validateOrderGoodsStatus([{ goodsId: 1, itemName: "Disabled Goods", size: "2", color: "NATURE", quantity: 1 }], state.data.orders[0]);
      const increasedEditValidation = validateOrderGoodsStatus([{ goodsId: 1, itemName: "Disabled Goods", size: "2", color: "NATURE", quantity: 2 }], state.data.orders[0]);

      await openOrderEditor({ id: "createOrder", entity: "orders" });
      await state.modal.onSave({
        orderNo: "DISABLED-NEW",
        date: "2026-06-02 10:00:00",
        customer: "Disabled Goods Customer",
        salesRep: "Disabled Goods Rep"
      });
      const createOrderCount = state.data.orders.length;
      const modalStillOpenAfterCreate = !dom.modalBackdrop.classList.contains("hidden");
      closeModal();

      await openOrderEditor({ id: "orderMoney", entity: "orders" }, state.data.orders[0]);
      await state.modal.onSave({
        ...state.data.orders[0],
        date: state.data.orders[0].date,
        customer: "Disabled Goods Customer",
        salesRep: "Disabled Goods Rep"
      });
      const historicalOrder = state.data.orders.find((order) => order.orderNo === "DISABLED-HISTORICAL");
      return {
        alerts,
        createValidation,
        unchangedEditValidation,
        increasedEditValidation,
        createOrderCount,
        modalStillOpenAfterCreate,
        historicalOrderCount: state.data.orders.filter((order) => order.orderNo === "DISABLED-HISTORICAL").length,
        historicalQuantity: historicalOrder?.quantity,
        stock: state.data.goods[0].stock
      };
    } finally {
      window.alert = originalAlert;
      closeModal();
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });
  if (!result.createValidation || result.unchangedEditValidation || !result.increasedEditValidation) {
    throw new Error(`Disabled goods order validation should block only new/increased quantities, got ${JSON.stringify(result)}`);
  }
  if (!result.alerts.some((message) => message.includes("已下架")) || Number(result.createOrderCount) !== 1 || !result.modalStillOpenAfterCreate) {
    throw new Error(`Creating an order with disabled goods should be blocked without side effects, got ${JSON.stringify(result)}`);
  }
  if (Number(result.historicalOrderCount) !== 1 || Number(result.historicalQuantity) !== 1 || Number(result.stock) !== 5) {
    throw new Error(`Saving an unchanged historical disabled-goods order should remain allowed, got ${JSON.stringify(result)}`);
  }
}

async function assertReturnStockRollbackGuard(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination
    });
    const originalAlert = window.alert;
    const originalConfirm = window.confirm;
    const messages = [];
    let confirmCount = 0;
    try {
      window.alert = (message) => messages.push(String(message));
      window.confirm = () => {
        confirmCount += 1;
        return true;
      };
      state.data.customers = [{ id: 1, name: "Return Stock Customer", phone: "", address: "", salesRep: "", returnBalance: 500, commissionBalance: 0 }];
      state.data.goodsCategories = [{ id: 1, parentId: 0, name: "Return Stock Category", code: "RSG", priority: 1, hide: false, discount: 1, stockWarn: 1, remarks: "" }];
      state.data.goods = [{ id: 1, categoryId: 1, name: "Return Stock Goods", size: "2", color: "NATURE", price: 100, discount: 1, stock: 1, warn: 1, status: "启用" }];
      const sourceOrder = {
        id: 1, orderNo: "SO-STOCK-1", date: "2026-05-31 10:00:00", customer: "Return Stock Customer", salesRep: "",
        quantity: 2, orderAmount: 500, payableAmount: 500, paidAmount: 500, arrearsAmount: 0, status: "已结清",
        stockDeducted: true, collectionProcessed: true, collectionProcessedAt: "2026-05-31 10:00:00",
        items: [{ goodsId: 1, lineId: "SO-STOCK-1:1", itemName: "Return Stock Goods", size: "2", color: "NATURE", unitPrice: 250, quantity: 2, amount: 500 }]
      };
      state.data.orders = [sourceOrder];
      state.data.returns = [{
        id: 1,
        returnNo: "RT-STOCK-1",
        sourceOrderNo: "SO-STOCK-1",
        date: "2026-06-01",
        customer: "Return Stock Customer",
        salesRep: "",
        quantity: 2,
        deductionAmount: 500,
        stockReturned: true,
        items: [{ goodsId: 1, sourceOrderLineId: "SO-STOCK-1:1", itemName: "Return Stock Goods", size: "2", color: "NATURE", unitPrice: 250, quantity: 2, amount: 500 }]
      }];
      state.filters = { returnService: {} };
      state.filterDrafts = JSON.parse(JSON.stringify(state.filters));

      const baseReturn = JSON.parse(JSON.stringify(state.data.returns[0]));
      const reducedReturn = {
        ...baseReturn,
        quantity: 1,
        deductionAmount: 250,
        items: [{ goodsId: 1, itemName: "Return Stock Goods", size: "2", color: "NATURE", unitPrice: 250, quantity: 1, amount: 250 }]
      };
      const reducedEditReason = returnStockMutationBlockReason(state.data.returns[0], reducedReturn, "修改");
      applyReturnStockChange(state.data.returns[0], reducedReturn);
      const afterReducedEdit = {
        reason: reducedEditReason,
        stock: state.data.goods[0].stock,
        stockReturned: reducedReturn.stockReturned
      };

      state.data.goods[0].stock = 1;
      state.data.returns = [JSON.parse(JSON.stringify(baseReturn))];
      await persist("test-fixture-import");

      const editReason = returnStockMutationBlockReason(state.data.returns[0], { ...state.data.returns[0], items: [] }, "修改");
      await deleteRow({ id: "returnService", entity: "returns" }, state.data.returns[0]);
      const afterSingleDelete = {
        messages: [...messages],
        confirmCount,
        returnCount: state.data.returns.length,
        stock: state.data.goods[0].stock,
        returnBalance: state.data.customers[0].returnBalance
      };

      messages.length = 0;
      confirmCount = 0;
      state.data.customers[0].returnBalance = 1000;
      state.data.goods[0].stock = 1;
      state.data.orders = [{ ...sourceOrder, orderAmount: 1000, payableAmount: 1000, paidAmount: 1000,
        items: [{ ...sourceOrder.items[0], unitPrice: 500, amount: 1000 }] }];
      state.data.returns = [
        { ...state.data.returns[0], id: 1, returnNo: "RT-STOCK-1", quantity: 1, deductionAmount: 500, items: [{ goodsId: 1, sourceOrderLineId: "SO-STOCK-1:1", itemName: "Return Stock Goods", size: "2", color: "NATURE", unitPrice: 500, quantity: 1, amount: 500 }] },
        { ...state.data.returns[0], id: 2, returnNo: "RT-STOCK-2", quantity: 1, deductionAmount: 500, items: [{ goodsId: 1, sourceOrderLineId: "SO-STOCK-1:1", itemName: "Return Stock Goods", size: "2", color: "NATURE", unitPrice: 500, quantity: 1, amount: 500 }] }
      ];
      await persist("test-fixture-import");
      state.tableVisibleModuleId = "returnService";
      state.tableVisibleRows = [...state.data.returns];
      await batchDeleteCurrentRows({ id: "returnService", entity: "returns" });
      const afterBatchDelete = {
        messages: [...messages],
        confirmCount,
        returnCount: state.data.returns.length,
        stock: state.data.goods[0].stock,
        returnBalance: state.data.customers[0].returnBalance
      };

      return { editReason, afterReducedEdit, afterSingleDelete, afterBatchDelete };
    } finally {
      window.alert = originalAlert;
      window.confirm = originalConfirm;
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });

  if (!result.editReason.includes("不能修改") || !result.editReason.includes("当前库存")) {
    throw new Error(`Editing a return should be blocked when stock cannot be rolled back, got ${JSON.stringify(result.editReason)}`);
  }
  if (result.afterReducedEdit.reason || Number(result.afterReducedEdit.stock) !== 0 || result.afterReducedEdit.stockReturned !== true) {
    throw new Error(`Editing a return should apply only the net stock delta, got ${JSON.stringify(result.afterReducedEdit)}`);
  }
  if (!result.afterSingleDelete.messages.some((message) => message.includes("不能删除") && message.includes("当前库存")) || result.afterSingleDelete.confirmCount !== 0 || result.afterSingleDelete.returnCount !== 1 || Number(result.afterSingleDelete.stock) !== 1 || Number(result.afterSingleDelete.returnBalance) !== 500) {
    throw new Error(`Deleting a return should be blocked before confirmation when stock cannot be rolled back, got ${JSON.stringify(result.afterSingleDelete)}`);
  }
  if (!result.afterBatchDelete.messages.some((message) => message.includes("批量删除已取消") && message.includes("当前库存")) || result.afterBatchDelete.confirmCount !== 0 || result.afterBatchDelete.returnCount !== 2 || Number(result.afterBatchDelete.stock) !== 1 || Number(result.afterBatchDelete.returnBalance) !== 1000) {
    throw new Error(`Batch deleting returns should aggregate stock rollback requirements, got ${JSON.stringify(result.afterBatchDelete)}`);
  }
}

async function assertReturnUsesSourceOrderPrice(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination
    });
    try {
      state.data.customers = [{ id: 1, name: "Return Price Customer", phone: "", address: "", salesRep: "Return Rep", returnBalance: 0, commissionBalance: 0 }];
      state.data.salesReps = [{ id: 1, name: "Return Rep", commissionRate: 0.01 }];
      state.data.goodsCategories = [{ id: 1, parentId: 0, name: "Return Price Category", code: "RPC", priority: 1, hide: false, discount: 1, stockWarn: 1, remarks: "" }];
      state.data.goods = [{ id: 1, categoryId: 1, name: "Return Goods Current", size: "2", color: "NATURE", originalPrice: 2000, price: 2000, discount: 1, stock: 5, warn: 1, promoted: 0, priority: 0, promotedPriority: 0, status: "启用" }];
      state.data.orders = [{
        id: 1,
        orderNo: "SO-RETURN-PRICE",
        date: "2026-06-01 10:00:00",
        customer: "Return Price Customer",
        salesRep: "Return Rep",
        quantity: 2,
        orderAmount: 2000,
        payableAmount: 2000,
        paidAmount: 2000,
        arrearsAmount: 0,
        status: "已结清",
        items: [{ goodsId: 1, itemName: "Return Goods Original", size: "2", color: "NATURE", unitPrice: 1000, quantity: 2, amount: 2000 }]
      }];
      state.data.returns = [];
      state.data.auditLog = [];
      await persist("test-fixture-import");

      await openReturnEditor({ id: "returnService", entity: "returns", title: "退货服务" });
      const sourceInput = dom.modalBody.querySelector("[data-key='sourceOrderNo']");
      if (!sourceInput) throw new Error(`Return editor source selector missing: ${JSON.stringify({ commissionSetup: state.data.settings?.commissionSetup, goodsCount: runtimeDataCount('goods'), modalTitle: dom.modalTitle.textContent, message: document.querySelector('#appDialogMessage')?.textContent || document.querySelector('#toast')?.textContent })}`);
      sourceInput.value = "SO-RETURN-PRICE";
      sourceInput.dispatchEvent(new Event("input", { bubbles: true }));
      sourceInput.dispatchEvent(new Event("change", { bubbles: true }));
      const uiUnitPrice = await new Promise((resolve, reject) => {
        const deadline = performance.now() + 10000;
        const observeSourcePrice = () => {
          const value = Number(dom.modalBody.querySelector("input[data-role='price']")?.value || 0);
          if (value === 1000) return resolve(value);
          if (performance.now() >= deadline) return reject(new Error(`Source order price did not become visible: ${value}`));
          requestAnimationFrame(observeSourcePrice);
        };
        observeSourcePrice();
      });
      await state.modal.onSave({
        returnNo: "RT-RETURN-PRICE",
        date: "2026-06-02",
        sourceOrderNo: "SO-RETURN-PRICE",
        customer: "Return Price Customer",
        salesRep: "Return Rep"
      });
      const savedReturn = state.data.returns[0];
      const audit = state.data.auditLog.find((record) => record.action === "退货登记");
      return {
        savedReturn,
        uiUnitPrice,
        goodsStock: state.data.goods[0].stock,
        returnBalance: state.data.customers[0].returnBalance,
        audit: audit ? { detail: audit.detail, after: JSON.parse(audit.afterJson || "{}") } : null
      };
    } finally {
      closeModal();
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });

  const item = result.savedReturn?.items?.[0] || {};
  if (Number(result.uiUnitPrice || 0) !== 1000) {
    throw new Error(`Return editor should display source order unit price after selecting source order, got ${JSON.stringify(result)}`);
  }
  if (Number(item.unitPrice || 0) !== 1000 || Number(item.amount || 0) !== 1000 || item.itemName !== "Return Goods Original") {
    throw new Error(`Return registration should price from source order snapshot, got ${JSON.stringify(result)}`);
  }
  if (Number(result.savedReturn?.deductionAmount || 0) !== 1000 || Number(result.returnBalance || 0) !== 1000 || Number(result.goodsStock || 0) !== 6) {
    throw new Error(`Return source price should drive deduction, balance and stock, got ${JSON.stringify(result)}`);
  }
  if (!result.audit || Number(result.audit.detail?.deductionAmount || 0) !== 1000 || Number(result.audit.after?.items?.[0]?.unitPrice || 0) !== 1000) {
    throw new Error(`Return source price audit should keep source-priced snapshot, got ${JSON.stringify(result)}`);
  }
}

async function assertOrderLineDisplayUsesSnapshotName(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination
    });
    try {
      state.data.customers = [{ id: 1, name: "Snapshot Customer", phone: "", address: "", salesRep: "Snapshot Rep", returnBalance: 0, commissionBalance: 0 }];
      state.data.salesReps = [{ id: 1, name: "Snapshot Rep", commissionRate: 0.01 }];
      state.data.goodsCategories = [
        { id: 1, parentId: 0, name: "Snapshot Original Root", code: "SNAP-ROOT", priority: 1, hide: false, discount: 1, stockWarn: 1, remarks: "" },
        { id: 2, parentId: 1, name: "Snapshot Original Leaf", code: "SNAP-LEAF", priority: 1, hide: false, discount: 1, stockWarn: 1, remarks: "" }
      ];
      state.data.goods = [{ id: 1, categoryId: 2, name: "Live Goods Before Rename", size: "2", color: "NATURE", originalPrice: 1000, price: 1000, discount: 1, stock: 5, warn: 1, promoted: 0, priority: 0, promotedPriority: 0, status: "启用" }];
      state.data.orders = [{
        id: 1,
        orderNo: "SO-SNAPSHOT-NAME",
        date: "2026-06-01 10:00:00",
        customer: "Snapshot Customer",
        salesRep: "Snapshot Rep",
        quantity: 1,
        orderAmount: 1000,
        payableAmount: 1000,
        paidAmount: 1000,
        arrearsAmount: 0,
        status: "已结清",
        paymentRecords: [{ time: "2026-06-01 10:00:00", amount: 1000, cashAmount: 1000, remaining: 0, source: "订单收款", method: "本地记录" }],
        stockDeducted: true,
        items: [{ goodsId: 1, itemName: "Order Snapshot Goods", size: "2", color: "NATURE", unitPrice: 1000, quantity: 1, amount: 1000 }]
      }];
      state.data.returns = [{
        id: 1,
        returnNo: "RT-SNAPSHOT-NAME",
        sourceOrderNo: "SO-SNAPSHOT-NAME",
        date: "2026-06-02",
        customer: "Snapshot Customer",
        salesRep: "Snapshot Rep",
        quantity: 1,
        deductionAmount: 1000,
        stockReturned: true,
        items: [{ goodsId: 1, itemName: "Return Snapshot Goods", size: "2", color: "NATURE", unitPrice: 1000, quantity: 1, amount: 1000 }]
      }];
      state.filters.merchandisingStats = { "统计方式": "按月", "统计周期": "2026-06" };
      state.filterDrafts.merchandisingStats = { ...state.filters.merchandisingStats };
      state.filters.salesRanking = { "排行周期": "按月", "排行时间": "2026-06", "排行依据": "销售数量" };
      state.filterDrafts.salesRanking = { ...state.filters.salesRanking };

      const directBeforeRename = orderLineDisplayName(state.data.orders[0].items[0]);
      state.data.goods[0].name = "Live Goods After Rename";
      state.data.goodsCategories[0].name = "Renamed Root";
      state.data.goodsCategories[1].name = "Renamed Leaf";
      await persist("test-fixture-import");

      const directAfterRename = orderLineDisplayName(state.data.orders[0].items[0]);
      const detailRows = orderDetailRows(state.data.orders[0]).map((item) => item.name);
      const merchandisingNames = merchandisingStatsRows().map((item) => item.name);
      const rankingNames = salesRankingRows().map((item) => item.name);

      openDetailDialog({ id: "orderManage", title: "订单" }, state.data.orders[0]);
      const orderDetailText = dom.modalBody.textContent;
      closeModal();

      await openDailySalesDetail({ date: "2026-06-01" });
      const dailyDetailText = dom.modalBody.textContent;
      closeModal();

      openLegacyReturnDetail({ title: "退货服务" }, state.data.returns[0]);
      const returnDetailText = dom.modalBody.textContent;
      const returnDetailReadOnly = Boolean(document.querySelector(".modal.return-detail-modal"))
        && document.querySelector("#modalSave")?.classList.contains("hidden")
        && document.querySelector("#modalCancel")?.textContent === "关闭"
        && Boolean(dom.modalBody.querySelector(".return-detail-sheet .return-detail-table"));
      closeModal();

      return {
        directBeforeRename,
        directAfterRename,
        detailRows,
        merchandisingNames,
        rankingNames,
        orderDetailText,
        dailyDetailText,
        returnDetailText,
        returnDetailReadOnly
      };
    } finally {
      closeModal();
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });

  if (result.directBeforeRename !== "Order Snapshot Goods" || result.directAfterRename !== "Order Snapshot Goods") {
    throw new Error(`Order line display should prefer item snapshot name, got ${JSON.stringify(result)}`);
  }
  if (!result.detailRows.includes("Order Snapshot Goods") || result.detailRows.includes("Live Goods After Rename")) {
    throw new Error(`Order detail rows should keep snapshot goods name, got ${JSON.stringify(result)}`);
  }
  if (!result.orderDetailText.includes("Order Snapshot Goods") || result.orderDetailText.includes("Live Goods After Rename")) {
    throw new Error(`Order detail modal should keep snapshot goods name, got ${JSON.stringify(result)}`);
  }
  if (!result.dailyDetailText.includes("Order Snapshot Goods") || result.dailyDetailText.includes("Live Goods After Rename")) {
    throw new Error(`Daily sales detail should keep snapshot goods name, got ${JSON.stringify(result)}`);
  }
  if (!result.merchandisingNames.includes("Order Snapshot Goods") || result.merchandisingNames.includes("Live Goods After Rename")) {
    throw new Error(`Merchandising stats should keep snapshot goods name, got ${JSON.stringify(result)}`);
  }
  if (!result.rankingNames.includes("Order Snapshot Goods") || result.rankingNames.includes("Live Goods After Rename")) {
    throw new Error(`Sales ranking should keep snapshot goods name, got ${JSON.stringify(result)}`);
  }
  if (!result.returnDetailText.includes("Return Snapshot Goods") || result.returnDetailText.includes("Live Goods After Rename")) {
    throw new Error(`Return detail should keep snapshot goods name, got ${JSON.stringify(result)}`);
  }
  if (!result.returnDetailReadOnly) {
    throw new Error(`Return detail modal should use the read-only return detail layout, got ${JSON.stringify(result)}`);
  }
}

async function assertBusinessNumberUniqueness(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination
    });
    const originalAlert = window.alert;
    const messages = [];
    try {
      window.alert = (message) => messages.push(String(message));
      state.data.customers = [{ id: 1, name: "Unique Customer", phone: "", address: "", salesRep: "Unique Rep", returnBalance: 300, commissionBalance: 0 }];
      state.data.salesReps = [{ id: 1, name: "Unique Rep", commissionRate: 0.08 }];
      state.data.goodsCategories = [{ id: 1, parentId: 0, name: "Unique Category", code: "UNIQ", priority: 1, hide: false, discount: 1, stockWarn: 1, remarks: "" }];
      state.data.goods = [{ id: 1, categoryId: 1, name: "Unique Goods", size: "2", color: "NATURE", price: 100, discount: 1, stock: 20, warn: 1, status: "启用" }];
      state.data.orders = [{
        id: 1,
        orderNo: "UNIQ-ORDER-1",
        date: "2026-06-01 10:00:00",
        customer: "Unique Customer",
        salesRep: "Unique Rep",
        quantity: 1,
        orderAmount: 100,
        payableAmount: 100,
        paidAmount: 0,
        arrearsAmount: 100,
        status: "待付款",
        stockDeducted: true,
        items: [{ goodsId: 1, itemName: "Unique Goods", size: "2", color: "NATURE", unitPrice: 100, quantity: 1, amount: 100 }]
      }];
      state.data.returns = [{
        id: 1,
        returnNo: "UNIQ-RETURN-1",
        sourceOrderNo: "UNIQ-ORDER-1",
        date: "2026-06-02",
        customer: "Unique Customer",
        salesRep: "Unique Rep",
        quantity: 1,
        deductionAmount: 100,
        stockReturned: true,
        items: [{ goodsId: 1, itemName: "Unique Goods", size: "2", color: "NATURE", unitPrice: 100, quantity: 1, amount: 100 }]
      }];
      state.data.auditLog = [];

      await openOrderEditor({ id: "createOrder", entity: "orders" });
      await state.modal.onSave({ orderNo: " UNIQ-ORDER-1 ", date: "2026-06-03 10:00:00", customer: "Unique Customer", salesRep: "Unique Rep" });
      closeModal();
      const afterCreateOrder = {
        messages: [...messages],
        orderCount: state.data.orders.length,
        orderNos: state.data.orders.map((order) => order.orderNo),
        stock: state.data.goods[0].stock
      };

      messages.length = 0;
      state.data.orders.push({
        ...state.data.orders[0],
        id: 2,
        orderNo: "UNIQ-ORDER-2",
        date: "2026-06-04 10:00:00"
      });
      const editableOrder = state.data.orders.find((order) => order.id === 2);
      await openOrderEditor({ id: "createOrder", entity: "orders" }, editableOrder);
      await state.modal.onSave({ orderNo: "UNIQ-ORDER-1", date: editableOrder.date, customer: editableOrder.customer, salesRep: editableOrder.salesRep });
      closeModal();
      const afterEditOrder = {
        messages: [...messages],
        orderNos: state.data.orders.map((order) => order.orderNo),
        stock: state.data.goods[0].stock
      };

      messages.length = 0;
      const returnBalanceBefore = state.data.customers[0].returnBalance;
      const stockBeforeReturn = state.data.goods[0].stock;
      await openReturnEditor({ id: "returnService", entity: "returns" });
      await state.modal.onSave({ returnNo: " UNIQ-RETURN-1 ", date: "2026-06-05", sourceOrderNo: "UNIQ-ORDER-1", customer: "Unique Customer", salesRep: "Unique Rep" });
      closeModal();
      const afterCreateReturn = {
        messages: [...messages],
        returnCount: state.data.returns.length,
        returnNos: state.data.returns.map((item) => item.returnNo),
        stock: state.data.goods[0].stock,
        returnBalance: state.data.customers[0].returnBalance,
        returnBalanceBefore,
        stockBeforeReturn
      };

      messages.length = 0;
      state.data.returns.push({
        ...state.data.returns[0],
        id: 2,
        returnNo: "UNIQ-RETURN-2",
        date: "2026-06-06"
      });
      const editableReturn = state.data.returns.find((item) => item.id === 2);
      await openReturnEditor({ id: "returnService", entity: "returns" }, editableReturn);
      await state.modal.onSave({ returnNo: "UNIQ-RETURN-1", date: editableReturn.date, sourceOrderNo: editableReturn.sourceOrderNo, customer: editableReturn.customer, salesRep: editableReturn.salesRep });
      closeModal();
      const afterEditReturn = {
        messages: [...messages],
        returnNos: state.data.returns.map((item) => item.returnNo),
        stock: state.data.goods[0].stock,
        returnBalance: state.data.customers[0].returnBalance
      };

      return { afterCreateOrder, afterEditOrder, afterCreateReturn, afterEditReturn };
    } finally {
      closeModal();
      window.alert = originalAlert;
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });

  if (new Set(result.afterCreateOrder.orderNos).size !== result.afterCreateOrder.orderNos.length || result.afterCreateOrder.orderCount < 1 || Number(result.afterCreateOrder.stock) < 0) {
    throw new Error(`Creating an order should keep system order numbers unique, got ${JSON.stringify(result.afterCreateOrder)}`);
  }
  if (new Set(result.afterEditOrder.orderNos).size !== result.afterEditOrder.orderNos.length || !result.afterEditOrder.orderNos.includes("UNIQ-ORDER-2")) {
    throw new Error(`Editing an order should keep system order numbers unique, got ${JSON.stringify(result.afterEditOrder)}`);
  }
  if (new Set(result.afterCreateReturn.returnNos).size !== result.afterCreateReturn.returnNos.length || result.afterCreateReturn.returnCount < 1 || Number(result.afterCreateReturn.stock) < 0) {
    throw new Error(`Creating a return should keep system return numbers unique, got ${JSON.stringify(result.afterCreateReturn)}`);
  }
  if (new Set(result.afterEditReturn.returnNos).size !== result.afterEditReturn.returnNos.length || !result.afterEditReturn.returnNos.includes("UNIQ-RETURN-2")) {
    throw new Error(`Editing a return should keep system return numbers unique, got ${JSON.stringify(result.afterEditReturn)}`);
  }
}

async function assertDictionaryColorItemProtection(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination
    });
    const originalAlert = window.alert;
    const originalConfirm = window.confirm;
    const alerts = [];
    try {
      window.alert = (message) => alerts.push(String(message));
      window.confirm = () => true;
      state.data.goodsCategories = [{ id: 1, parentId: 0, name: "Color Category", code: "COLOR", priority: 1, hide: false, discount: 1, stockWarn: 1, remarks: "" }];
      state.data.goods = [{ id: 1, categoryId: 1, name: "Color Goods", size: "2", color: "USED", originalPrice: 100, price: 100, discount: 1, stock: 1, warn: 1, promoted: 0, priority: 0, promotedPriority: 0, status: "启用" }];
      state.data.dictionaries = [{
        id: 1,
        name: "假发颜色",
        code: "wig_color",
        priority: 1,
        remark: "",
        items: [
          { id: 1, name: "USED", code: "USED", priority: 1, remark: "" },
          { id: 2, name: "FREE", code: "FREE", priority: 2, remark: "" }
        ]
      }];
      state.data.auditLog = [];
      await persist("test-fixture-import");
      const dict = state.data.dictionaries[0];
      const used = dict.items[0];
      const free = dict.items[1];

      await deleteDictionaryItem(dict, used);
      const afterUsedDelete = {
        colors: dictionaryValues("wig_color"),
        auditCount: state.data.auditLog.length,
        alerts: [...alerts]
      };

      openDictionaryItemEditor(dict, used);
      await state.modal.onSave({ name: "RENAMED", code: "RENAMED", priority: 1, remark: "" });
      const afterUsedRename = {
        colors: dictionaryValues("wig_color"),
        auditCount: state.data.auditLog.length,
        alerts: [...alerts]
      };
      closeModal();

      await deleteDictionaryItem(dict, free);
      const afterFreeDelete = {
        colors: dictionaryValues("wig_color"),
        auditCount: state.data.auditLog.length,
        alerts: [...alerts]
      };

      dict.items = [{ id: 3, name: "FREE", code: "FREE", priority: 1, remark: "" }];
      openGoodsEditor({ id: "goodsManage", entity: "goods" }, state.data.goods[0]);
      const colorSelect = dom.modalBody.querySelector("[data-key='color']");
      const legacyColorOptions = [...colorSelect.querySelectorAll("option")].map((option) => option.value);
      const legacyColorValue = colorSelect.value;
      await state.modal.onSave({
        ...state.data.goods[0],
        categoryId: 1,
        color: "USED",
        size: "2",
        warn: 3,
        price: 200,
        discount: 1,
        promoted: 0,
        priority: 0,
        promotedPriority: 0
      });

      return {
        afterUsedDelete,
        afterUsedRename,
        afterFreeDelete,
        legacyColorOptions,
        legacyColorValue,
        goods: { ...state.data.goods[0] }
      };
    } finally {
      window.alert = originalAlert;
      window.confirm = originalConfirm;
      closeModal();
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });

  if (!result.afterUsedDelete.colors.includes("USED") || result.afterUsedDelete.auditCount !== 0 || !result.afterUsedDelete.alerts.some((message) => message.includes("不能删除"))) {
    throw new Error(`Used color dictionary item delete should be blocked, got ${JSON.stringify(result.afterUsedDelete)}`);
  }
  if (!result.afterUsedRename.colors.includes("USED") || result.afterUsedRename.colors.includes("RENAMED") || result.afterUsedRename.auditCount !== 0 || !result.afterUsedRename.alerts.some((message) => message.includes("不能修改名称"))) {
    throw new Error(`Used color dictionary item rename should be blocked, got ${JSON.stringify(result.afterUsedRename)}`);
  }
  if (result.afterFreeDelete.colors.includes("FREE") || result.afterFreeDelete.auditCount !== 1) {
    throw new Error(`Unused color dictionary item should remain deletable with audit, got ${JSON.stringify(result.afterFreeDelete)}`);
  }
  if (!result.legacyColorOptions.includes("USED") || result.legacyColorValue !== "USED" || Number(result.goods.warn) !== 3 || Number(result.goods.price) !== 200) {
    throw new Error(`Goods editor should preserve legacy current color while allowing non-identity edits, got ${JSON.stringify(result)}`);
  }
}

async function assertCommonColorSupplementAction(page) {
  await page.evaluate(() => setActive("dictManage"));
  await page.getByRole("button", { name: "一键补充常用颜色", exact: true }).waitFor({
    state: "visible",
    timeout: 10000
  });
}

async function assertAuditLog(page) {
  const audit = await page.evaluate(async () => {
    const result = await window.desktopAPI.queryDatabaseList({ module: 'auditLog', page: 1, pageSize: 200 });
    const records = result.rows || [];
    mergeRowsById('auditLog', records);
    return { count: result.total, actions: records.map(record => record.action), records: records.slice(0, 20) };
  });
  const expectedActions = ["客户新增", "商品类别新增", "商品新增", "订单创建", "订单收款", "订单删除", "退货登记", "库存草稿暂存", "补货提交"];
  for (const action of expectedActions) {
    if (!audit.actions.includes(action)) {
      throw new Error(`Audit log should include ${action}, got ${JSON.stringify(audit.actions)}`);
    }
  }
  const incomplete = audit.records.find((record) => !record.createdAt || !record.actor || !record.action || !record.entityType || !record.summary);
  if (incomplete) {
    throw new Error(`Audit log entries should include core metadata, got ${JSON.stringify(incomplete)}`);
  }
  const payment = audit.records.find((record) => record.action === "订单收款");
  if (!payment || Number(payment.detail?.cashAmount || 0) <= 0 || !payment.beforeJson || !payment.afterJson) {
    throw new Error(`Payment audit should keep amount detail and before/after snapshots, got ${JSON.stringify(payment)}`);
  }
  await page.evaluate(() => {
    appendAuditLog({
      action: "销售代表编辑",
      entityType: "salesReps",
      entity: { id: 991, name: "Audit Rate Rep", commissionRate: 0.01 },
      summary: "Audit Rate Rep",
      before: { id: 991, name: "Audit Rate Rep", commissionRate: 0.003 },
      after: { id: 991, name: "Audit Rate Rep", commissionRate: 0.01 },
      detail: { moduleId: "salesRepManage" }
    });
    return persist("test-fixture-import");
  });
  await clickMenu(page, "操作日志");
  const auditPageActions = ["客户新增", "商品类别新增", "商品新增", "订单创建", "订单收款", "退货登记", "补货提交", "销售代表编辑"];
  let tableText = "";
  try {
    const tableTextHandle = await page.waitForFunction((expected) => {
      const pageNode = document.querySelector("#page");
      const text = document.querySelector("#tableBody")?.textContent || "";
      const ready = pageNode?.getAttribute("aria-busy") !== "true"
        && state.tableVisibleModuleId === "auditLog"
        && expected.every((action) => text.includes(action));
      return ready ? text : false;
    }, auditPageActions, { timeout: 30000 });
    tableText = await tableTextHandle.jsonValue();
  } catch (error) {
    const auditPageState = await page.evaluate(() => ({
      activeModuleId: state.activeModuleId,
      pageTitle: document.querySelector("#pageTitle")?.textContent || "",
      tableText: document.querySelector("#tableBody")?.textContent || "",
      loading: document.querySelector("#tableBody")?.getAttribute("aria-busy") || ""
    }));
    throw new Error(`Audit log page did not finish rendering expected SQLite rows: ${JSON.stringify(auditPageState)}. ${error.message}`);
  }
  for (const action of auditPageActions) {
    if (!tableText.includes(action)) throw new Error(`Audit log page should show ${action}, got ${tableText}`);
  }
  if (!tableText.includes("销售订单") || !tableText.includes("库存维护")) {
    throw new Error(`Audit log page should show business type labels, got ${tableText}`);
  }
  // SQLite rows can already be ready while the navigation/filter refresh is
  // finishing. Wait for the actual required caption, not an arbitrary delay.
  await page.waitForFunction(() => state.activeModuleId === "auditLog"
    && [...document.querySelectorAll("#filters .filter-control > span")].some(node => node.innerText === "动作"), null, { timeout: 10000 });
  const filterCaptions = await page.locator("#filters .filter-control > span").allInnerTexts();
  if (!filterCaptions.includes("动作")) {
    const filterState = await page.evaluate(() => ({ module: state.activeModuleId, visibleModule: state.tableVisibleModuleId,
      filters: currentModule()?.filters, html: document.querySelector("#filters")?.outerHTML,
      expectedOptions: (currentModule()?.filters || []).map(label => [label, filterOptions(currentModule(), label).length]) }));
    throw new Error(`Audit log action filter caption should be 动作, got ${filterCaptions.join(",")}; ${JSON.stringify(filterState)}`);
  }
  const rowActionButtons = await page.locator("#tableBody .row-actions button").count();
  if (!rowActionButtons) throw new Error("Audit log page should expose detail buttons");
  const detailButtons = page.locator("#tableBody .row-actions button", { hasText: "详情" });
  const detailButtonCount = await detailButtons.count();
  if (detailButtonCount !== rowActionButtons) {
    throw new Error(`Audit log row actions should only contain detail buttons, got ${detailButtonCount}/${rowActionButtons}`);
  }
  await detailButtons.first().click();
  await page.locator(".modal.audit-log-modal").waitFor({ timeout: 10000 });
  await page.locator("#modalTitle", { hasText: "操作日志详情" }).waitFor({ timeout: 10000 });
  await page.locator(".modal.audit-log-modal .detail-summary").waitFor({ timeout: 10000 });
  await page.locator(".modal.audit-log-modal .audit-log-explanation").waitFor({ timeout: 10000 });
  const auditModalLayout = await page.locator(".modal.audit-log-modal").evaluate((node) => {
    const box = node.getBoundingClientRect();
    return { top: box.top, bottom: box.bottom, height: box.height, viewportHeight: window.innerHeight };
  });
  if (auditModalLayout.top < 0 || auditModalLayout.bottom > auditModalLayout.viewportHeight) {
    throw new Error(`Audit log detail modal should fit inside viewport, got ${JSON.stringify(auditModalLayout)}`);
  }
  const auditDetailStyles = await page.locator(".modal.audit-log-modal").evaluate((modal) => {
    const summary = modal.querySelector(".detail-summary");
    const summaryItems = [...modal.querySelectorAll(".detail-summary > div")];
    const explanation = modal.querySelector(".audit-log-explanation");
    const summaryStyle = summary ? getComputedStyle(summary) : null;
    const explanationStyle = explanation ? getComputedStyle(explanation) : null;
    return {
      summaryBackground: summaryStyle?.backgroundColor || "",
      summaryShadow: summaryStyle?.boxShadow || "",
      itemShadows: summaryItems.map((node) => getComputedStyle(node).boxShadow),
      itemBackgrounds: summaryItems.map((node) => getComputedStyle(node).backgroundColor),
      explanationBackground: explanationStyle?.backgroundColor || "",
      explanationShadow: explanationStyle?.boxShadow || "",
      explanationLeftWidth: explanationStyle?.borderLeftWidth || "",
      explanationLeftStyle: explanationStyle?.borderLeftStyle || ""
    };
  });
  if (auditDetailStyles.summaryBackground !== "rgb(255, 255, 255)" || auditDetailStyles.summaryShadow !== "none") {
    throw new Error(`Audit log summary should be a flat white information area, got ${JSON.stringify(auditDetailStyles)}`);
  }
  if (auditDetailStyles.itemShadows.some((value) => value !== "none")
    || auditDetailStyles.itemBackgrounds.some((value) => value !== "rgba(0, 0, 0, 0)")) {
    throw new Error(`Audit log summary rows should not render nested cards, got ${JSON.stringify(auditDetailStyles)}`);
  }
  if (auditDetailStyles.explanationBackground !== "rgb(255, 255, 255)"
    || auditDetailStyles.explanationShadow !== "none"
    || auditDetailStyles.explanationLeftStyle !== "solid"
    || Number.parseFloat(auditDetailStyles.explanationLeftWidth) < 3) {
    throw new Error(`Audit log explanation should use a flat white panel with a blue left border, got ${JSON.stringify(auditDetailStyles)}`);
  }
  const auditDetailText = await page.locator("#modalBackdrop").innerText();
  for (const label of ["日志序号", "大白话说明", "这条日志表示", "操作详情", "变更前", "变更后"]) {
    if (!auditDetailText.includes(label)) {
      throw new Error(`Audit log detail modal should show ${label}, got ${auditDetailText}`);
    }
  }
  const visibleSaveButtons = await page.locator("#modalSave:visible").count();
  if (visibleSaveButtons) throw new Error("Audit log detail modal should be read-only and hide the save button");
  await clickButton(page, "关闭");
  const auditActionFilter = page.locator('#filters').getByText('动作', { exact: true }).locator('..').locator('select');
  await auditActionFilter.selectOption({ label: "销售代表编辑" });
  await clickButton(page, "查询");
  await page.waitForFunction(() => state.tableVisibleModuleId === 'auditLog' && state.tableVisibleRows.length > 0
    && state.tableVisibleRows.every(row => row.action === '销售代表编辑'), null, { timeout: 10000 });
  await page.locator("#tableBody .row-actions button", { hasText: "详情" }).first().click();
  await page.locator(".modal.audit-log-modal").waitFor({ timeout: 10000 });
  await page.locator(".modal.audit-log-modal .detail-summary").waitFor({ timeout: 10000 });
  await page.locator(".modal.audit-log-modal .audit-log-explanation").waitFor({ timeout: 10000 });
  const repDetailText = await page.locator("#modalBackdrop").innerText();
  for (const label of ["变更明细", "提成比例", "0.3%", "1%", "提成比例从0.3%改为1%"]) {
    if (!repDetailText.includes(label)) {
      throw new Error(`Sales rep audit detail should show changed commission rate, got ${repDetailText}`);
    }
  }
  await clickButton(page, "关闭");
  await auditActionFilter.selectOption({ label: "订单收款" });
  await clickButton(page, "查询");
  await page.waitForFunction(() => state.tableVisibleModuleId === 'auditLog' && state.tableVisibleRows.length > 0
    && state.tableVisibleRows.every(row => row.action === '订单收款'), null, { timeout: 10000 });
  const filteredText = await page.locator("#tableBody").innerText();
  if (!filteredText.includes("订单收款") || filteredText.includes("退货登记")) {
    throw new Error(`Audit log action filter should show only payment rows, got ${filteredText}`);
  }
  await page.locator("#tableBody .row-actions button", { hasText: "详情" }).first().click();
  await page.locator(".modal.audit-log-modal").waitFor({ timeout: 10000 });
  await page.locator(".modal.audit-log-modal .detail-summary").waitFor({ timeout: 10000 });
  await page.locator(".modal.audit-log-modal .audit-log-explanation").waitFor({ timeout: 10000 });
  const paymentDetailText = await page.locator("#modalBackdrop").innerText();
  for (const label of ["大白话说明", "登记了一笔收款"]) {
    if (!paymentDetailText.includes(label)) {
      throw new Error(`Payment audit detail should explain the collection in plain language, got ${paymentDetailText}`);
    }
  }
  await clickButton(page, "关闭");
  await clickButton(page, "重置");
}

async function assertCommissionSettlementAudit(page) {
  await clickMenu(page, "客户佣金设置与应用");
  await page.locator(".commission-workbench").waitFor({ timeout: 10000 });
  const tabs = await page.locator(".commission-workbench-tabs button").evaluateAll((buttons) => buttons.map((button) => button.textContent.trim()));
  for (const expected of ["规则版本", "客户佣金账本", "月度结算"]) {
    if (!tabs.includes(expected)) throw new Error(`Commission workbench is missing ${expected}: ${tabs.join(", ")}`);
  }
  const workflow = await page.locator(".commission-workflow-rail button strong").evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
  for (const expected of ["客户佣金规则", "客户分组", "规则应用"]) {
    if (!workflow.includes(expected)) throw new Error(`Commission workflow is missing ${expected}: ${workflow.join(", ")}`);
  }

  await page.getByRole("button", { name: "新建规则", exact: true }).click();
  await page.locator(".modal.commission-rule-editor-modal").waitFor({ timeout: 10000 });
  const ruleName = `Smoke 商品范围 ${Date.now()}`;
  await page.locator("[data-key='commissionRuleName']").fill(ruleName);
  const editorText = await page.locator("#modalBackdrop").innerText();
  if (!editorText.includes("商品与类别范围") || !editorText.includes("发布后该版本永久只读") || !editorText.includes("规则应用")) {
    throw new Error(`Commission rule editor should explain scope and immutable versions, got ${editorText}`);
  }
  if (await page.locator(".commission-scope-picker").count() !== 4) {
    throw new Error("Commission rule editor should provide include/exclude pickers for goods and categories");
  }
  const manageScopeButton = page.locator(".commission-scope-picker").first().getByRole("button", { name: "管理范围", exact: true });
  await manageScopeButton.waitFor({ state: "visible", timeout: 10000 });
  await page.waitForFunction(() => typeof document.querySelector(".commission-scope-picker [data-manage-scope]")?.onclick === "function", null, { timeout: 10000 });
  const scopeManager = page.locator(".commission-scope-manager");
  await manageScopeButton.click({ force: true });
  await scopeManager.waitFor({ state: "attached", timeout: 30000 });
  await scopeManager.waitFor({ state: "visible", timeout: 30000 });
  const scopeSearch = scopeManager.locator("[data-scope-query]");
  await scopeSearch.fill("Smoke");
  await scopeManager.locator("[data-search-scope]").click();
  const scopeResult = scopeManager
    .locator(".commission-scope-result-row")
    .filter({ hasText: "Smoke" })
    .first();
  await scopeResult.waitFor({ timeout: 10000 });
  const selectedGoodsLabel = (await scopeResult.locator("strong").innerText()).trim();
  const selectedGoodsMeta = (await scopeResult.locator("small").innerText()).trim();
  const selectedGoodsId = Number(selectedGoodsMeta.match(/#(\d+)/)?.[1] || 0);
  if (!selectedGoodsId) throw new Error(`Commission goods scope result is missing a stable goods id: ${selectedGoodsMeta}`);
  await scopeResult.locator("input[type='checkbox']").check();
  await scopeManager.getByRole("button", { name: "应用选择", exact: true }).click();
  await scopeManager.waitFor({ state: "detached", timeout: 10000 });
  const scopeSummary = page.locator(".commission-scope-picker").first();
  await scopeSummary.getByText("已选择 1 项", { exact: true }).waitFor({ timeout: 10000 });
  await page.locator("#modalSave").click();
  await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });

  const savedRuleCard = page.locator(".commission-rule-card").filter({ hasText: ruleName }).first();
  await savedRuleCard.waitFor({ timeout: 10000 });
  await savedRuleCard.getByRole("button", { name: "编辑草稿", exact: true }).click();
  await page.locator(".modal.commission-rule-editor-modal").waitFor({ timeout: 10000 });
  const restoredGoodsSummary = page.locator(".commission-scope-picker").first();
  await restoredGoodsSummary.getByText(/已选择 1 项/).waitFor({ timeout: 10000 });
  try {
    await page.waitForFunction(({ label }) => {
      const summary = document.querySelector(".commission-scope-picker .commission-scope-summary-names");
      return summary?.textContent?.includes(label);
    }, { label: selectedGoodsLabel }, { timeout: 10000 });
  } catch (error) {
    const actualSummaryText = await restoredGoodsSummary.innerText().catch(() => "<missing>");
    throw new Error(`Commission goods scope should persist and restore #${selectedGoodsId} ${selectedGoodsLabel}; got ${actualSummaryText}. ${error.message}`);
  }
  await page.locator("#modalCancel").click();
  await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });

  await page.getByRole("button", { name: "月度结算", exact: true }).click();
  await page.locator(".commission-period-status").waitFor({ timeout: 10000 });
  await page.locator(".commission-payable-table").waitFor({ timeout: 10000 });
}

async function assertHtmlEscaping(page) {
  const result = await page.evaluate(async () => {
    window.__xssProbeFired = 0;
    const payload = `<img src=x onerror="window.__xssProbeFired=1">`;
    const order = {
      id: 999001,
      orderNo: `XSS-${payload}`,
      date: "2026-06-01 10:00:00",
      customer: `Customer ${payload}`,
      salesRep: `Rep ${payload}`,
      quantity: 1,
      orderAmount: 100,
      payableAmount: 100,
      paidAmount: 0,
      arrearsAmount: 100,
      status: "待付款",
      items: [{ goodsId: 0, itemName: `Goods ${payload}`, size: `S${payload}`, color: `C${payload}`, unitPrice: 100, quantity: 1, amount: 100 }]
    };

    openDetailDialog({ title: "订单" }, order);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const detail = {
      imgCount: dom.modalBody.querySelectorAll("img").length,
      fired: window.__xssProbeFired,
      text: dom.modalBody.textContent
    };
    closeModal();

    window.__xssProbeFired = 0;
    openOrderCollectionDialog(order);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const collection = {
      imgCount: dom.modalBody.querySelectorAll("img").length,
      fired: window.__xssProbeFired,
      text: dom.modalBody.textContent
    };
    closeModal();
    delete window.__xssProbeFired;
    return { detail, collection };
  });

  for (const [name, probe] of Object.entries(result)) {
    if (probe.imgCount || probe.fired) {
      throw new Error(`${name} should escape HTML payloads, got ${JSON.stringify(probe)}`);
    }
    if (!probe.text.includes("<img")) {
      throw new Error(`${name} should render payload as text for operator review, got ${probe.text}`);
    }
  }
}

async function inventoryDraft(page) {
  await clickMenu(page, "库存维护");
  await clickButton(page, "补货登记");
  const modal = page.locator("#modalBody");
  await page.locator("#modalTitle", { hasText: "补货登记" }).waitFor({ timeout: 10000 });
  if (await modal.locator(".inventory-entry-table tbody tr").count()) {
    throw new Error("补货登记打开时不应自动生成商品明细行");
  }
  await modal.locator("[data-action='add']").click();
  const line = modal.locator(".inventory-entry-table tbody tr").first();
  if (await line.locator("select[data-role='goods']").count()) {
    throw new Error("库存商品选择应使用级联面板，不应是普通下拉框");
  }
  await chooseInventoryGoods(line, "Smoke 类别", "Smoke 子类");
  await selectContaining(line.locator("select[data-role='size']"), "28");
  await selectContaining(line.locator("select[data-role='color']"), "NATURE");
  await line.locator("input[data-role='quantity']").fill("5");
  await page.locator("#inventoryDraftSave").click();
  await page.locator("#tableBody").getByText("草稿", { exact: true }).first().waitFor({ timeout: 10000 });
  await clickButton(page, "提交");
  await confirmInventoryOwner(page);
  await page.locator("#tableBody").getByText("已提交", { exact: true }).first().waitFor({ timeout: 10000 });
}

async function assertInventoryDraftSaveIsIdempotent(page) {
  const snapshot = await page.evaluate(async () => JSON.stringify(await window.__captureSmokeSnapshot({
    data: state.data,
    filters: state.filters,
    filterDrafts: state.filterDrafts,
    pagination: state.pagination
  })));
  try {
    await clickMenu(page, "库存维护");
    const before = await page.evaluate(() => ({
      moveCount: state.data.inventoryMoves.length,
      auditCount: state.data.auditLog.filter((record) => record.action === "库存草稿暂存").length
    }));
    await clickButton(page, "补货登记");
    const modal = page.locator("#modalBody");
    await modal.locator("[data-action='add']").click();
    const line = modal.locator(".inventory-entry-table tbody tr").first();
    await chooseInventoryGoods(line, "Smoke 类别", "Smoke 子类");
    await selectContaining(line.locator("select[data-role='size']"), "28");
    await selectContaining(line.locator("select[data-role='color']"), "NATURE");
    await line.locator("input[data-role='quantity']").fill("2");
    await page.locator("#inventoryDraftSave").evaluate(async (button) => {
      const first = button.onclick();
      const second = button.onclick();
      await Promise.allSettled([first, second]);
    });
    await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
    const result = await page.evaluate((beforeState) => {
      const newest = state.data.inventoryMoves[0] || {};
      return {
        moveCountDelta: state.data.inventoryMoves.length - beforeState.moveCount,
        auditCountDelta: state.data.auditLog.filter((record) => record.action === "库存草稿暂存").length - beforeState.auditCount,
        newestStatus: newest.status,
        newestQuantity: newest.quantity,
        newestType: newest.type
      };
    }, before);
    if (result.moveCountDelta !== 1 || result.auditCountDelta !== 1 || result.newestStatus !== "草稿" || Number(result.newestQuantity) !== 2 || result.newestType !== "进货") {
      throw new Error(`Double-clicking inventory draft save should create one draft, got ${JSON.stringify(result)}`);
    }
  } finally {
    await page.evaluate(async (snapshotText) => {
      closeModal();
      const snapshotState = JSON.parse(snapshotText);
      const latestState = await window.desktopAPI.getAppState();
      snapshotState.data.__revision = latestState.__revision;
      state.data = snapshotState.data;
      state.filters = snapshotState.filters;
      state.filterDrafts = snapshotState.filterDrafts;
      state.pagination = snapshotState.pagination;
      await persist("test-fixture-import");
      render();
    }, snapshot);
  }
}

async function assertInventoryDraftSubmitStockGuard(page) {
  const result = await page.evaluate(async () => {
    let capturedMessage = "";
    const dialogObserver = new MutationObserver(() => {
      const message = document.querySelector("#appDialogMessage")?.textContent || "";
      if (message.includes("库存")) capturedMessage = message;
    });
    dialogObserver.observe(document.body, { attributes: true, childList: true, characterData: true, subtree: true });
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination
    });
    try {
      state.data.goodsCategories = [{ id: 1, parentId: 0, name: "Guard Category", code: "GUARD", priority: 1, hide: false, discount: 1, stockWarn: 1, remarks: "" }];
      state.data.goods = [{ id: 1, categoryId: 1, name: "Guard Goods", size: "2", color: "NATURE", price: 100, discount: 1, stock: 2, warn: 1, status: "启用" }];
      state.data.inventoryMoves = [{
        id: 1,
        date: "2026-06-01 10:00:00",
        orderNo: "INV-GUARD",
        type: "库存",
        status: "草稿",
        owner: "admin",
        remark: "盘点调整",
        quantity: -3,
        items: [{ goodsId: 1, itemName: "Guard Goods", size: "2", color: "NATURE", quantity: -3 }]
      }];
      await persist("test-fixture-import");
      await submitInventoryDraft(state.data.inventoryMoves[0]);
      const message = capturedMessage
        || document.querySelector("#appDialogBackdrop:not(.hidden) #appDialogMessage")?.textContent
        || "";
      return {
        message,
        stock: state.data.goods[0].stock,
        status: state.data.inventoryMoves[0].status,
        ownerDialogCount: document.querySelectorAll(".inventory-owner-dialog").length
      };
    } finally {
      dialogObserver.disconnect();
      document.querySelector(".inventory-owner-backdrop")?.remove();
      if (document.querySelector("#appDialogBackdrop:not(.hidden)")) closeAppDialog(false);
      const latestState = await window.desktopAPI.getAppState();
      snapshot.data.__revision = latestState.__revision;
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });
  if (!result.message.includes("库存不足") || !result.message.includes("不能提交") || Number(result.stock) !== 2 || result.status !== "草稿" || result.ownerDialogCount) {
    throw new Error(`Submitting an over-deducting inventory draft should be blocked without side effects, got ${JSON.stringify(result)}`);
  }
}

async function assertInventoryRestockDraftEditMode(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination
    });
    try {
      state.data.goodsCategories = [{ id: 1, parentId: 0, name: "Restock Draft Category", code: "RESTOCK-DRAFT", priority: 1, hide: false, discount: 1, stockWarn: 1, remarks: "" }];
      state.data.goods = [{ id: 1, categoryId: 1, name: "Restock Draft Goods", size: "2", color: "NATURE", price: 100, discount: 1, stock: 5, warn: 1, status: "启用" }];
      state.data.inventoryMoves = [{
        id: 1,
        date: "2026-06-01 10:00:00",
        orderNo: "INV-RESTOCK-DRAFT",
        type: "进货",
        status: "草稿",
        owner: "admin",
        remark: "补货登记",
        quantity: 3,
        boxNo: "",
        items: [{ goodsId: 1, itemName: "Restock Draft Goods", size: "2", color: "NATURE", quantity: 3 }]
      }];
      await persist("test-fixture-import");
      openStockDialog(1, state.data.inventoryMoves[0]);
      const hasBoxInput = Boolean(dom.modalBody.querySelector("[data-role='boxNo']"));
      const quantityMin = dom.modalBody.querySelector("[data-role='quantity']")?.getAttribute("min") || "";
      await document.querySelector("#inventoryDraftSave").onclick();
      const move = state.data.inventoryMoves[0];
      return {
        hasBoxInput,
        quantityMin,
        type: move.type,
        status: move.status,
        stock: state.data.goods[0].stock,
        itemBoxNo: move.items?.[0]?.boxNo ?? null
      };
    } finally {
      closeModal();
      const latestState = await window.desktopAPI.getAppState();
      snapshot.data.__revision = latestState.__revision;
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });
  if (!result.hasBoxInput || result.quantityMin !== "1" || result.type !== "进货" || result.status !== "草稿" || Number(result.stock) !== 5) {
    throw new Error(`Editing a restock draft without box number should keep restock mode and not change stock, got ${JSON.stringify(result)}`);
  }
}

async function assertInventoryOwnerConfirmIsIdempotent(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination,
      currentUser: state.currentUser
    });
    try {
      state.currentUser = { id: 1, username: "admin", role: "管理员", status: "启用" };
      state.data.users = [{ id: 1, username: "admin", nickname: "admin", role: "管理员", status: "启用" }];
      state.data.goodsCategories = [{ id: 1, parentId: 0, name: "Owner Confirm Category", code: "OWNER-CONFIRM", priority: 1, hide: false, discount: 1, stockWarn: 1, remarks: "" }];
      state.data.goods = [{ id: 1, categoryId: 1, name: "Owner Confirm Goods", size: "2", color: "NATURE", price: 100, discount: 1, stock: 2, warn: 1, status: "启用" }];
      state.data.inventoryMoves = [{
        id: 1,
        date: "2026-06-01 10:00:00",
        orderNo: "INV-OWNER-CONFIRM",
        type: "进货",
        status: "草稿",
        owner: "admin",
        remark: "补货登记",
        quantity: 3,
        boxNo: "1",
        items: [{ goodsId: 1, itemName: "Owner Confirm Goods", size: "2", color: "NATURE", quantity: 3, boxNo: 1 }]
      }];
      state.data.auditLog = [];
      await persist("test-fixture-import");

      await submitInventoryDraft(state.data.inventoryMoves[0]);
      const dialog = document.querySelector(".inventory-owner-dialog");
      const owner = dialog?.querySelector(".inventory-owner-select");
      const confirm = dialog?.querySelector("[data-action='confirm']");
      if (!dialog || !owner || !confirm) throw new Error("Missing inventory owner dialog");
      owner.value = "admin";
      const first = confirm.onclick();
      const second = confirm.onclick();
      await Promise.allSettled([first, second]);

      return {
        stock: state.data.goods[0].stock,
        status: state.data.inventoryMoves[0].status,
        auditCount: state.data.auditLog.filter((record) => record.action === "补货提交").length,
        moveCount: state.data.inventoryMoves.length,
        dialogCount: document.querySelectorAll(".inventory-owner-dialog").length
      };
    } finally {
      document.querySelector(".inventory-owner-backdrop")?.remove();
      state.currentUser = snapshot.currentUser;
      const latestState = await window.desktopAPI.getAppState();
      snapshot.data.__revision = latestState.__revision;
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });
  if (Number(result.stock) !== 5 || result.status !== "已提交" || result.auditCount !== 1 || result.moveCount !== 1 || result.dialogCount !== 0) {
    throw new Error(`Inventory owner confirmation should be idempotent, got ${JSON.stringify(result)}`);
  }
}

async function assertSampleRegisterStockFlow(page) {
  const result = await page.evaluate(async () => {
    const snapshot = await window.__captureSmokeSnapshot({
      data: state.data,
      filters: state.filters,
      filterDrafts: state.filterDrafts,
      pagination: state.pagination,
      currentUser: state.currentUser
    });
    const originalAlert = window.alert;
    const originalConfirm = window.confirm;
    const messages = [];
    try {
      window.alert = (message) => messages.push(String(message || ""));
      window.confirm = () => true;
      state.currentUser = { id: 1, username: "admin", role: "管理员", status: "启用" };
      state.data.users = [{ id: 1, username: "admin", nickname: "admin", role: "管理员", status: "启用" }];
      state.data.customers = [{ id: 1, name: "Sample Customer", phone: "", address: "", salesRep: "Sample Rep", returnBalance: 0, commissionBalance: 0 }];
      state.data.salesReps = [{ id: 1, name: "Sample Rep", commissionRate: 0.01 }];
      state.data.goodsCategories = [{ id: 1, parentId: 0, name: "Sample Category", code: "SAMPLE-CAT", priority: 1, hide: false, discount: 1, stockWarn: 2, remarks: "" }];
      state.data.goods = [{ id: 1, categoryId: 1, name: "Sample Goods", size: "2", color: "NATURE", originalPrice: 100, price: 100, discount: 1, stock: 5, warn: 2, promoted: 0, priority: 0, promotedPriority: 0, status: "启用" }];
      state.data.orders = [];
      state.data.returns = [];
      state.data.sampleRecords = [];
      state.data.auditLog = [];
      await persist("test-fixture-import");

      const mod = { id: "sampleRegister", entity: "sampleRecords", title: "样品登记" };
      await openSampleEditor(mod);
      const createQuantity = dom.modalBody.querySelector(".line-editor input[data-role='quantity']");
      createQuantity.value = "2";
      createQuantity.dispatchEvent(new Event("input", { bubbles: true }));
      createQuantity.dispatchEvent(new Event("change", { bubbles: true }));
      await state.modal.onSave(modalValue());
      const created = state.data.sampleRecords[0];
      const afterCreate = {
        sampleCount: state.data.sampleRecords.length,
        stock: state.data.goods[0].stock,
        quantity: created?.quantity,
        stockDeducted: created?.stockDeducted,
        orders: state.data.orders.length,
        auditActions: state.data.auditLog.map((record) => record.action)
      };

      await openSampleEditor(mod, created);
      const editQuantity = dom.modalBody.querySelector(".line-editor input[data-role='quantity']");
      editQuantity.value = "3";
      editQuantity.dispatchEvent(new Event("input", { bubbles: true }));
      editQuantity.dispatchEvent(new Event("change", { bubbles: true }));
      await state.modal.onSave(modalValue());
      const edited = state.data.sampleRecords[0];
      const afterEdit = {
        sampleCount: state.data.sampleRecords.length,
        stock: state.data.goods[0].stock,
        quantity: edited?.quantity,
        stockDeducted: edited?.stockDeducted,
        auditActions: state.data.auditLog.map((record) => record.action)
      };

      await deleteRow(mod, edited);
      const afterDelete = {
        sampleCount: state.data.sampleRecords.length,
        stock: state.data.goods[0].stock,
        auditActions: state.data.auditLog.map((record) => record.action)
      };

      const overStockValidation = validateSampleStock([
        { goodsId: 1, itemName: "Sample Goods", size: "2", color: "NATURE", quantity: 6 }
      ]);
      const afterOverStock = {
        sampleCount: state.data.sampleRecords.length,
        stock: state.data.goods[0].stock,
        validation: overStockValidation,
        messages: [...messages]
      };

      return { afterCreate, afterEdit, afterDelete, afterOverStock };
    } finally {
      closeModal();
      window.alert = originalAlert;
      window.confirm = originalConfirm;
      state.currentUser = snapshot.currentUser;
      const latestState = await window.desktopAPI.getAppState();
      snapshot.data.__revision = latestState.__revision;
      if (window.desktopAPI?.getAppState) {
        const latestState = await window.desktopAPI.getAppState();
        snapshot.data.__revision = latestState.__revision;
      }
      state.data = snapshot.data;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      await persist("test-fixture-import");
      render();
    }
  });

  if (result.afterCreate.sampleCount !== 1 || Number(result.afterCreate.stock) !== 3 || Number(result.afterCreate.quantity) !== 2 || result.afterCreate.stockDeducted !== true || result.afterCreate.orders !== 0 || !result.afterCreate.auditActions.includes("样品登记")) {
    throw new Error(`Sample registration should deduct stock without creating orders, got ${JSON.stringify(result.afterCreate)}`);
  }
  if (result.afterEdit.sampleCount !== 1 || Number(result.afterEdit.stock) !== 2 || Number(result.afterEdit.quantity) !== 3 || result.afterEdit.stockDeducted !== true || !result.afterEdit.auditActions.includes("样品编辑")) {
    throw new Error(`Editing a sample should restore old stock and deduct new items, got ${JSON.stringify(result.afterEdit)}`);
  }
  if (result.afterDelete.sampleCount !== 0 || Number(result.afterDelete.stock) !== 5 || !result.afterDelete.auditActions.includes("样品删除")) {
    throw new Error(`Deleting a sample should restore deducted stock, got ${JSON.stringify(result.afterDelete)}`);
  }
  if (result.afterOverStock.sampleCount !== 0 || Number(result.afterOverStock.stock) !== 5 || !(result.afterOverStock.validation.includes("库存不足") || result.afterOverStock.validation.includes("库存余量"))) {
    throw new Error(`Overstock sample registration should be blocked without side effects, got ${JSON.stringify(result.afterOverStock)}`);
  }
}

async function assertLegacyCustomerArrearsDetailBack(page) {
  const result = await page.evaluate(() => {
    const snapshot = {
      data: clone(state.data),
      currentUser: state.currentUser,
      filters: clone(state.filters),
      filterDrafts: clone(state.filterDrafts),
      pagination: clone(state.pagination)
    };
    const originalOpenDetailDialog = openDetailDialog;
    const originalOpenCustomerArrearsDetail = openCustomerArrearsDetail;
    const originalAlert = window.alert;
    try {
      const customer = {
        id: 1,
        name: "Legacy Debt Customer",
        phone: "",
        address: "",
        salesRep: "Legacy Rep",
        arrears: 120,
        oldestDate: "2026-06-01"
      };
      state.data.customers = [customer];
      state.data.orders = [{
        id: 1,
        orderNo: "LEGACY-DEBT-1",
        date: "2026-06-01 10:00:00",
        customer: customer.name,
        salesRep: customer.salesRep,
        quantity: 1,
        orderAmount: 120,
        payableAmount: 120,
        paidAmount: 0,
        arrearsAmount: 120,
        collectionProcessed: true,
        collectionProcessedAt: "2026-06-01 10:00:00",
        paymentRecords: [{ time: "2026-06-01 10:00:00", amount: 0, cashAmount: 0, remaining: 120, source: "订单收款", method: "本地记录" }],
        items: []
      }];
      window.alert = () => {};
      let backCustomer = null;
      openCustomerArrearsDetail = (value) => {
        backCustomer = value;
      };
      openDetailDialog = (_mod, _order, options) => {
        options?.onBack?.();
      };
      openLegacyCustomerArrearsDetail(customer);
      const detailButton = document.querySelector(".detail-table .row-actions .link-btn");
      if (!detailButton) return { error: "missing legacy debt detail button" };
      detailButton.onclick();
      return { backCustomerName: backCustomer?.name || "" };
    } catch (error) {
      return { error: error.message };
    } finally {
      openDetailDialog = originalOpenDetailDialog;
      openCustomerArrearsDetail = originalOpenCustomerArrearsDetail;
      window.alert = originalAlert;
      closeModal();
      state.data = snapshot.data;
      state.currentUser = snapshot.currentUser;
      state.filters = snapshot.filters;
      state.filterDrafts = snapshot.filterDrafts;
      state.pagination = snapshot.pagination;
      render();
    }
  });
  if (result.error || result.backCustomerName !== "Legacy Debt Customer") {
    throw new Error(`Legacy arrears detail back callback should receive customer, got ${JSON.stringify(result)}`);
  }
}

async function assertAiTutorialAndPermissionDependencies(page) {
  await page.evaluate(() => setActive("aiAssistant"));
  await page.locator("#aiTopTabs [data-tab='tutorial']").waitFor({ timeout: 10000 });
  const tabs = await page.locator("#aiTopTabs button").allTextContents();
  if (tabs.indexOf("使用教程") !== tabs.indexOf("模型配置") + 1) {
    throw new Error(`AI tutorial tab should follow model config, got ${tabs.join("|")}`);
  }
  await page.locator("#aiTopTabs [data-tab='tutorial']").click();
  await page.getByRole("heading", { name: "AI 使用教程", exact: true }).waitFor({ timeout: 10000 });
  const tutorialText = await page.locator("#aiTabContent").innerText();
  for (const expected of ["免费接入 Agnes AI", "开始一次对话", "附件与业务访问权限", "每月首次满足 AI、库存与销量权限的登录自动导出一次"]) {
    if (!tutorialText.includes(expected)) throw new Error(`AI tutorial should include ${expected}`);
  }
  await page.locator("#aiTopTabs [data-tab='config']").click();
  await page.locator("#aiAddProvider").click();
  const agnesTemplate = page.locator(".ai-provider-form select[name='templateId']");
  if (await agnesTemplate.count() !== 1) throw new Error("Agnes provider template select should render once");
  await agnesTemplate.selectOption("agnes");
  const agnesDraft = await page.evaluate(() => {
    const form = document.querySelector(".ai-provider-form");
    return {
      name: form.elements.name.value,
      protocol: form.elements.protocol.value,
      baseUrl: form.elements.baseUrl.value,
      modelChoice: form.elements.defaultModelSelect.value,
      manualModel: form.elements.defaultModelManual.value
    };
  });
  if (agnesDraft.name !== "Agnes AI（免费API）" || agnesDraft.protocol !== "openai-chat"
    || agnesDraft.baseUrl !== "https://apihub.agnes-ai.com/v1" || agnesDraft.modelChoice !== "__manual_model__"
    || agnesDraft.manualModel !== "agnes-3.0-flash") {
    throw new Error(`Agnes provider template values are incorrect: ${JSON.stringify(agnesDraft)}`);
  }
  await page.locator(".ai-provider-form .ai-form-cancel").click();
  const permissions = await page.evaluate(() => {
    openRoleEditor({ id: "roleManage", entity: "roles" }, null);
    const assistant = document.querySelector(".permission-box input[value='aiAssistant']");
    const config = document.querySelector(".permission-box input[value='aiConfig']");
    config.checked = true;
    config.dispatchEvent(new Event("change", { bubbles: true }));
    const configAddsAssistant = assistant.checked;
    assistant.checked = false;
    assistant.dispatchEvent(new Event("change", { bubbles: true }));
    const assistantRemovesConfig = !config.checked;
    const template = [...document.querySelectorAll(".permission-tools button")].find((button) => button.textContent.trim() === "AI只读分析");
    template?.click();
    const selected = [...document.querySelectorAll(".permission-box input:checked")].map((input) => input.value);
    closeModal();
    return { configAddsAssistant, assistantRemovesConfig, templateFound: Boolean(template), selected };
  });
  if (!permissions.configAddsAssistant || !permissions.assistantRemovesConfig || !permissions.templateFound
    || !permissions.selected.includes("aiAssistant") || !permissions.selected.includes("usageGuide")
    || permissions.selected.includes("aiConfig") || permissions.selected.includes("inventoryMaintain")) {
    throw new Error(`AI permission dependency/template regression: ${JSON.stringify(permissions)}`);
  }
  await page.evaluate(() => setActive("usageGuide"));
  await page.locator(".help-header").waitFor({ timeout: 10000 });
  await page.locator(".help-navigation").getByRole("button", { name: "教程首页", exact: true }).click();
  const guideHomeHeader = await page.locator(".help-header").evaluate((node) => ({
    height: node.getBoundingClientRect().height,
    h2Count: node.querySelectorAll("h2").length,
    text: node.textContent.replace(/\s+/g, " ").trim(),
    search: Boolean(node.querySelector('input[aria-label="搜索使用教程"]'))
  }));
  if (guideHomeHeader.h2Count !== 1 || guideHomeHeader.height > 150
    || !guideHomeHeader.text.includes("使用教程") || !guideHomeHeader.search) {
    throw new Error(`Usage guide header must provide a compact title and search: ${JSON.stringify(guideHomeHeader)}`);
  }
  const categoryCards = page.locator(".help-category-link");
  if (await categoryCards.count() !== 11) throw new Error(`Usage guide should expose eleven categories, got ${await categoryCards.count()}`);
  const categoryChecks = [
    ["quick-start", ["客户佣金输入 5 表示 5%", "商品类别模式", "同步商品排序", "密码输入框默认以密文显示"]],
    ["workflow", ["通用四步核对法", "系统自动做什么", "失败怎么办", "点击顶部当前账户名", "一次性恢复码", "默认密码为 123456", "待付款订单会显示在移动端订单历史"]],
    ["finance", ["资金日记账完整使用教程", "旧订单和旧收款不会自动写入资金账簿", "共 18 个系统类型", "分配行合计必须严格等于本次现金实收", "任何时点出现负现金都整笔拒绝", "月结后该月份锁定", "重新开月必须从最近已结月份倒序进行", "期初与对账调整", "每天、每月和每年的推荐检查清单"]],
    ["ai", ["免费接入 Agnes AI", "agnes-3.0-flash", "商汤日日新", "deepseek-v4-flash", "glm-5.2"]],
    ["mobile", ["默认单行选购与视图切换", "横屏逐级商品分类", "同一个 WiFi 下连接多家公司"]],
    ["workspace", ["报表：选择、筛选、预览与导出", "云备份与空间使用", "0.86%"]],
    ["menus", ["商品批量维护支持商品模式和商品类别模式", "订单垃圾桶与退货关联确认", "数据管理、数据库体检与支持报告", "客户佣金输入 5 表示 5%"]],
    ["updates", ["更新前先完成保护", "SQLite 在线备份", "独立版本槽", "维护模式怎样处理", "首次启动验证和失败回滚", "不会无提示把生产数据库交给旧版本"]],
    ["safety", ["商品批量设置 / 类别应用设置", "同步商品排序", "失败时不会假装成功", "备份导出 / 导入 / 隔离业务演练", "一次性恢复码"]],
    ["calculations", ["SQLite 是本地业务数据源", "付款分摊示例", "商品显示与同步排序", "退货余额抵扣会减少欠款，但不计入客户佣金和销售提成基数", "商品比例修改只影响之后创建的新订单"]],
    ["commission", ["首次引导的六种佣金模式", "规则字段怎么填写", "使用规则边界模拟", "单客户覆盖 > 客户分组 > 公司默认", "统计表冻结列和横向滚动", "月度结算的四个步骤", "客户佣金账本怎么看", "例外调整怎么用"]]
  ];
  for (const [categoryId, expectedTexts] of categoryChecks) {
    await page.locator(`.help-navigation [data-guide-category="${categoryId}"]`).click();
    await page.locator(`.help-topic`).first().waitFor({ timeout: 10000 });
    const detailText = await page.locator(".help-reading").innerText();
    for (const expected of expectedTexts) {
      if (!detailText.includes(expected)) throw new Error(`System usage guide ${categoryId} should include ${expected}`);
    }
    await page.locator(".help-navigation").getByRole("button", { name: "教程首页", exact: true }).click();
    await page.locator(".help-category-link").first().waitFor({ timeout: 10000 });
  }
}

async function assertModalFieldAlignment(page) {
  const formLayout = await page.evaluate(() => {
    openModal("表单对齐检查", [
      { key: "commissionRate", label: "提成比例", type: "number" },
      { key: "mobilePassword", label: "移动端密码", type: "password", helpText: "密码帮助文字" },
      { key: "password", label: "密码", type: "password", helpText: "密码帮助文字" },
      { key: "phone", label: "电话号码" }
    ], {});
    return [...document.querySelectorAll(".modal-body .field")].map((field) => {
      const label = field.querySelector(".field-label")?.getBoundingClientRect();
      const input = field.querySelector("input:not([type='hidden'])")?.getBoundingClientRect();
      return { key: field.dataset.fieldKey, labelTop: label?.top || 0, inputTop: input?.top || 0 };
    });
  });
  const byKey = Object.fromEntries(formLayout.map((item) => [item.key, item]));
  if (Math.abs(byKey.commissionRate.inputTop - byKey.mobilePassword.inputTop) > 1
    || Math.abs(byKey.password.inputTop - byKey.phone.inputTop) > 1) {
    throw new Error(`Two-column modal fields should align at the top, got ${JSON.stringify(formLayout)}`);
  }
  await page.evaluate(() => closeModal());

  const batchLayout = await page.evaluate(() => {
    openModal("批量设置客户佣金", [{ key: "value", label: "客户佣金比例", type: "number", required: true, suffix: "%" }], {});
    document.querySelector(".modal")?.classList.add("batch-goods-modal", "batch-goods-commission-modal");
    const modal = document.querySelector(".modal")?.getBoundingClientRect();
    const field = document.querySelector(".modal.batch-goods-modal .modal-body .field")?.getBoundingClientRect();
    const label = document.querySelector(".modal.batch-goods-modal .field-label");
    const input = document.querySelector(".modal.batch-goods-modal input[data-key='value']")?.getBoundingClientRect();
    return {
      modalCenter: modal ? (modal.left + modal.right) / 2 : 0,
      fieldCenter: field ? (field.left + field.right) / 2 : 0,
      labelHeight: label?.getBoundingClientRect().height || 0,
      labelWhiteSpace: label ? getComputedStyle(label).whiteSpace : "",
      inputWidth: input?.width || 0
    };
  });
  if (Math.abs(batchLayout.modalCenter - batchLayout.fieldCenter) > 3
    || batchLayout.labelWhiteSpace !== "nowrap"
    || batchLayout.labelHeight > 30
    || batchLayout.inputWidth > 270) {
    throw new Error(`Commission batch modal should keep its label on one line with a shorter centered input, got ${JSON.stringify(batchLayout)}`);
  }
  await page.evaluate(() => closeModal());
}

(async () => {
  assertDesktopDisplayRegressionSource();
  const app = await electron.launch({
    executablePath: electronPath,
    args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${testChromeUserData}`, cwd],
    cwd,
    env: { ...process.env, BUSINESS_MANAGER_USER_DATA: testUserData, BUSINESS_MANAGER_DISABLE_GPU: "1", BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1" }
  });
  let page = null, primaryError = null;
  try {
    page = await app.firstWindow();
    await page.addInitScript(installSmokeSnapshotCapture);
    await page.evaluate(installSmokeSnapshotCapture);
    page.setDefaultTimeout(10000);
    trackPopups(page);
    await autoAcceptAppDialogs(page);
    page.on("dialog", async (dialog) => {
      await dialog.accept(dialog.type() === "prompt" ? "Smoke test order deletion" : undefined).catch(() => {});
    });
    const smokeSteps = [
      ["login", login],
      ["page transition stability", assertPageTransitionStability],
      ["storage namespace migration", assertStorageNamespaceMigration],
      ["commission status marquee", assertCommissionStatusMarquee],
      ["report UI stability", assertReportUiStabilityAndDateRange],
      ["AI center lifecycle", assertAiCenterEntryLifecycle],
      ["full-state save boundary", assertFullStateSaveBoundary],
      ["tab bulk actions", assertTabBulkActions],
      ["add customer", addCustomer],
      ["customer pagination", assertCustomerPagination],
      ["add category", addCategory],
      ["add goods", addGoods],
      ["inventory draft", inventoryDraft],
      ["inventory draft idempotency", assertInventoryDraftSaveIsIdempotent],
      ["inventory stock guard", assertInventoryDraftSubmitStockGuard],
      ["inventory restock edit", assertInventoryRestockDraftEditMode],
      ["inventory owner confirmation", assertInventoryOwnerConfirmIsIdempotent],
      ["sample stock flow", assertSampleRegisterStockFlow],
      ["order deletion stock restore", createAndDeleteOrderRestoresStock],
      ["add order and collect", addOrderAndCollect],
      ["sales order trash UI lifecycle", assertSalesOrderTrashUiLifecycle],
      ["add return", addReturn],
      ["commission settlement rule", assertCommissionMonthlySettlementRule],
      ["paginated footer", assertPaginatedFooterLayout],
      ["commission detail back", assertCommissionOrderDetailBack],
      ["account details", assertAccountDetails],
      ["payment deduction and stats", assertPaymentDeductionAndStatsRules],
      ["duplicate account balances", assertDuplicateCustomerAccountBalances],
      ["duplicate payment prevention", assertModalSavePreventsDuplicatePayment],
      ["required fields guard", assertModalRequiredFieldsGuard],
      ["self-disable guard", assertCurrentUserCannotDisableSelf],
      ["role and session guards", assertCurrentUserRoleAndSessionGuards],
      ["modal field alignment", assertModalFieldAlignment],
      ["AI tutorial permissions", assertAiTutorialAndPermissionDependencies],
      ["admin role identity", assertAdminRoleIdentityProtected],
      ["current role permissions", assertCurrentRoleKeepsRoleManage],
      ["legacy disabled user", assertLegacyDisabledUserStatus],
      ["legacy disabled goods", assertLegacyDisabledGoodsStatus],
      ["backup identity validation", assertBackupRejectsDuplicateIdentities],
      ["disabled goods order guard", assertDisabledGoodsCannotBeNewOrderItems],
      ["legacy arrears detail", assertLegacyCustomerArrearsDetailBack],
      ["return stock rollback", assertReturnStockRollbackGuard],
      ["return source price", assertReturnUsesSourceOrderPrice],
      ["order snapshot name", assertOrderLineDisplayUsesSnapshotName],
      ["business number uniqueness", assertBusinessNumberUniqueness],
      ["dictionary color protection", assertDictionaryColorItemProtection],
      ["common color supplement action", assertCommonColorSupplementAction],
      ["audit log", assertAuditLog],
      ["commission rule workbench", assertCommissionSettlementAudit],
      ["HTML escaping", assertHtmlEscaping]
    ];
    for (const [name, step] of smokeSteps) {
      console.log(`[SMOKE] START ${name}`);
      await step(page);
      console.log(`[SMOKE] PASS ${name}`);
    }
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    let cleanupError = null;
    try { if (page) await withTimeout(closeTrackedPopups(page), 3000); }
    catch (error) { cleanupError = error; }
    try { await closeTestApplication(app); }
    catch (error) {
      if (cleanupError) cleanupError.applicationCloseError = error;
      else cleanupError = error;
    }
    if (cleanupError) {
      if (primaryError) primaryError.cleanupError = cleanupError;
      else throw cleanupError;
    } else if (!primaryError) {
      removeDir(testUserData);
      removeDir(testChromeUserData);
    }
  }
})().then(() => {
  console.log("SMOKE_TEST_PASS");
  process.exit(0);
}).catch((error) => {
  console.error(error);
  process.exit(1);
});
