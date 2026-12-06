const resourceDiagnostics = {};
const fs = require("fs");
const path = require("path");
const sampleFixture = require("../src/shared/seed-data");
const { uniqueTestDir, removeDir, withTimeout, finalizeTestResources } = require("./test-paths");

function requireFromVendor(name) {
  try { return require(name); } catch (_error) { return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name)); }
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const cwd = process.cwd();
const testUserData = uniqueTestDir("test-user-data-display");
const testChromeUserData = uniqueTestDir("test-user-data-display-chrome");
const screenshotRoot = String(process.env.BUSINESS_MANAGER_DISPLAY_SCREENSHOT_DIR || "").trim();
const failureScreenshotPath = screenshotRoot
  ? path.join(screenshotRoot, "failure.png")
  : path.join(process.env.TEMP || cwd, "business-manager-display-matrix-failure.png");

const MATRIX = [
  { label: "1280x720-100", width: 1280, height: 672, scaleFactor: 1 },
  { label: "1366x768-100", width: 1366, height: 720, scaleFactor: 1 },
  { label: "1366x768-125", width: 1093, height: 576, scaleFactor: 1.25 },
  { label: "1366x768-150-edge", width: 911, height: 464, scaleFactor: 1.5 },
  { label: "1366x768-200-edge", width: 683, height: 336, scaleFactor: 2 },
  { label: "half-screen-768", width: 768, height: 672, scaleFactor: 1 },
  { label: "split-50-1920", width: 960, height: 1032, scaleFactor: 1 },
  { label: "split-66-1920", width: 1267, height: 1032, scaleFactor: 1 },
  { label: "minimum-content-626x323", width: 626, height: 323, scaleFactor: 2 },
  { label: "1600x900-100", width: 1600, height: 852, scaleFactor: 1 },
  { label: "1600x900-125", width: 1280, height: 672, scaleFactor: 1.25 },
  { label: "1600x900-150", width: 1067, height: 552, scaleFactor: 1.5 },
  { label: "1920x1080-100", width: 1920, height: 1032, scaleFactor: 1 },
  { label: "1920x1080-125", width: 1536, height: 816, scaleFactor: 1.25 },
  { label: "1920x1080-150", width: 1280, height: 672, scaleFactor: 1.5 },
  { label: "1920x1080-175", width: 1097, height: 569, scaleFactor: 1.75 },
  { label: "1920x1080-200", width: 960, height: 492, scaleFactor: 2 },
  { label: "1920x1200-100", width: 1920, height: 1152, scaleFactor: 1 },
  { label: "2048x1152-100", width: 2048, height: 1104, scaleFactor: 1 },
  { label: "2560x1440-100", width: 2560, height: 1392, scaleFactor: 1 },
  { label: "2560x1440-125", width: 2048, height: 1104, scaleFactor: 1.25 },
  { label: "2560x1440-150", width: 1707, height: 912, scaleFactor: 1.5 },
  { label: "2560x1600-100", width: 2560, height: 1552, scaleFactor: 1 },
  { label: "2880x1800-100", width: 2880, height: 1752, scaleFactor: 1 },
  { label: "3200x1800-100", width: 3200, height: 1752, scaleFactor: 1 },
  { label: "3200x2000-100", width: 3200, height: 1952, scaleFactor: 1 },
  { label: "3440x1440-100", width: 3440, height: 1392, scaleFactor: 1 },
  { label: "3840x1600-100", width: 3840, height: 1552, scaleFactor: 1 },
  { label: "3840x2160-100", width: 3840, height: 2112, scaleFactor: 1 },
  { label: "3840x2160-150", width: 2560, height: 1392, scaleFactor: 1.5 },
  { label: "3840x2160-200", width: 1920, height: 1032, scaleFactor: 2 }
];
const matrixFilter = String(process.env.BUSINESS_MANAGER_DISPLAY_MATRIX_FILTER || "").trim();
const ACTIVE_MATRIX = matrixFilter ? MATRIX.filter((item) => item.label === matrixFilter) : MATRIX;

const CORE_MODULES = ["orderMoney", "goodsMaintain", "inventoryMaintain", "inventorySituation"];
const EDGE_MODULES = [...CORE_MODULES, "commissionStats", "aiAssistant"];
const SCREENSHOT_MODULES = [
  "orderMoney", "goodsMaintain", "inventoryMaintain", "inventorySituation", "commissionStats",
  "salesRepStats", "customerManage", "auditLog", "usageGuide", "mobileOrder", "aiAssistant"
];
const EDGE_VIEWPORTS = new Set(["1366x768-150-edge", "1366x768-200-edge", "half-screen-768", "split-50-1920", "minimum-content-626x323"]);
const INTERACTION_VIEWPORTS = new Set(["1366x768-200-edge", "minimum-content-626x323"]);
const ORDER_MODAL_VIEWPORTS = new Set(["1920x1080-200", "1920x1200-100", "2560x1440-150", "1366x768-200-edge", "minimum-content-626x323"]);
const SCREENSHOT_VIEWPORTS = new Set(["1280x720-100", "1366x768-125", "1366x768-200-edge", "1920x1080-200", "1920x1200-100", "2560x1440-150", "3440x1440-100", "3840x2160-100"]);
const GOODS_TYPE_SCROLL_VIEWPORTS = MATRIX.filter((item) => new Set([
  "1280x720-100",
  "1366x768-150-edge",
  "1366x768-200-edge",
  "1920x1080-100",
  "1920x1080-200",
  "2560x1440-150",
  "3840x2160-200"
]).has(item.label));

function assert(condition, message, detail = null) {
  if (!condition) throw new Error(detail ? `${message}: ${JSON.stringify(detail)}` : message);
}

async function acceptAppDialog(page) {
  const dialog = page.locator("#appDialogBackdrop:not(.hidden)");
  if (await dialog.count() && await dialog.isVisible().catch(() => false)) await page.locator("#appDialogOk").click();
}

async function waitForVisualIdle(page, selector = "body") {
  await page.evaluate(async (targetSelector) => {
    await document.fonts?.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const target = document.querySelector(targetSelector) || document.body;
    const animations = target?.getAnimations?.({ subtree: true }) || [];
    await Promise.all(animations.filter((animation) => {
      const timing = animation.effect?.getComputedTiming?.() || {};
      return animation.playState === "running" && Number.isFinite(timing.endTime) && timing.endTime <= 10_000;
    }).map((animation) => animation.finished.catch(() => {})));
  }, selector);
}

async function completeOnboarding(page) {
  await page.locator("#loginUsername").fill("admin");
  await page.locator("#loginPassword").fill("admin123");
  await page.locator("#loginForm button[type='submit']").click();
  await page.locator("#onboardingOverlay").waitFor({ state: "visible" });
  await page.locator("[data-onboarding-mode='new']").click();
  await page.waitForFunction(() => Boolean(document.querySelector("#appDialogBackdrop:not(.hidden), #onboardingCompanyForm:not(.hidden)")));
  await acceptAppDialog(page);
  await page.locator("#onboardingCompanyForm").waitFor({ state: "visible" });
  await page.locator("#onboardingCompanyName").fill("Display Matrix Company");
  await page.locator("#onboardingCurrency").selectOption("NGN");
  await page.locator("#onboardingTimeZone").selectOption("Africa/Lagos");
  await page.locator("#onboardingCompanyForm button[type='submit']").click();
  await page.getByRole("button", { name: "确认并立即启用", exact: true }).click();
  await page.locator("#appDialogOk").click();
  await page.locator("#modalBackdrop.hidden").waitFor({ state: "attached" });
  await page.locator("#appDialogOk").click();
  await page.locator("#onboardingOverlay").waitFor({ state: "detached" });
}

async function restoreSampleData(page) {
  // Import into the isolated test database so paged SQLite-backed lists render
  // real rows instead of only seeing the renderer's compatibility snapshot.
  await page.evaluate(async (sample) => {
    const current = await window.desktopAPI.getAppState();
    const fixture = clone(sample);
    fixture.configs = clone(current.configs || fixture.configs);
    fixture.settings = { ...(fixture.settings || {}), ...(current.settings || {}), systemAdminRoleId: 1 };
    fixture.__revision = Number(current.__revision || 0);
    const result = await window.desktopAPI.saveAppState(fixture, {
      action: "test-fixture-import",
      baseRevision: fixture.__revision
    });
    fixture.__revision = Number(result?.revision || fixture.__revision);
    state.data = fixture;
    normalizeData();
    state.currentUser = state.data.users.find((user) => user.username === "admin") || state.currentUser;
    if (state.currentUser) state.currentUser.roleId = 1;
    state.fullDataLoaded = true;
    render();
  }, sampleFixture);
  await page.waitForFunction(() => Array.isArray(state?.data?.goods) && state.data.goods.length > 0, null, { timeout: 20000 });
  await waitForVisualIdle(page, ".page");
}

async function openModule(page, moduleId) {
  await page.evaluate((id) => setActive(id), moduleId);
  await page.waitForFunction((id) => {
    const pageNode = document.querySelector(".page");
    return state.activeModuleId === id
      && document.querySelector("#pageTitle")?.textContent
      && pageNode
      && !pageNode.classList.contains("page-transition-pending")
      && pageNode.getAttribute("aria-busy") !== "true";
  }, moduleId).catch(async (error) => {
    const detail = await page.evaluate(() => ({ active: state.activeModuleId, currentUser: Boolean(state.currentUser), allowed: allowedModules().map((item) => item.id), title: document.querySelector("#pageTitle")?.textContent || "", overlay: Boolean(document.querySelector("#onboardingOverlay")) }));
    throw new Error(`Unable to open ${moduleId}: ${error.message}; ${JSON.stringify(detail)}`);
  });
  await page.waitForFunction(() => {
    const pageNode = document.querySelector(".page");
    return Boolean(pageNode) && (pageNode.getAnimations?.().length || 0) === 0 && getComputedStyle(pageNode).transform === "none";
  }, null, { timeout: 5000 });
}

async function layoutMetrics(page) {
  return page.evaluate(() => {
    const visible = (node) => {
      if (!node) return false;
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const rectData = (node) => {
      const rect = node.getBoundingClientRect();
      return { left: Math.round(rect.left), right: Math.round(rect.right), top: Math.round(rect.top), bottom: Math.round(rect.bottom), width: Math.round(rect.width), height: Math.round(rect.height) };
    };
    const pageNode = document.querySelector(".page");
    const root = document.querySelector("#app");
    const topLevel = [...document.querySelectorAll(".workspace > .topbar, .workspace > .tab-strip, .workspace > .page")]
      .filter(visible)
      .map((node) => ({ className: node.className, ...rectData(node) }));
    const outOfViewport = topLevel.filter((item) => item.left < -1 || item.right > innerWidth + 1);
    const clippedSections = [...document.querySelectorAll(".page > .filters, .page > .actions, .page > .stats")]
      .filter(visible)
      .filter((node) => ["hidden", "clip"].includes(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 2)
      .map((node) => ({ className: node.className, clientHeight: node.clientHeight, scrollHeight: node.scrollHeight }));
    const topbarChildren = [...document.querySelectorAll(".topbar > :not([style*='display: none'])")].filter(visible).map(rectData);
    const topbarOverlaps = topbarChildren.flatMap((left, index) => topbarChildren.slice(index + 1).filter((right) => (
      left.left < right.right - 2 && left.right > right.left + 2 && left.top < right.bottom - 2 && left.bottom > right.top + 2
    )).map((right) => ({ left, right })));
    const compact = innerWidth < 1100;
    const sidebarRect = document.querySelector(".sidebar")?.getBoundingClientRect();
    const toggleVisible = visible(document.querySelector("#sidebarToggle"));
    const tableScroll = document.querySelector(".table-wrap .table-scroll");
    const aiMain = document.querySelector(".ai-main-pane");
    const aiTabs = [...document.querySelectorAll(".ai-top-tabs button")].filter(visible);
    const aiMessages = document.querySelector(".ai-message-list");
    const aiWelcomeTitle = document.querySelector(".ai-welcome h3");
    const aiMessagesRect = aiMessages?.getBoundingClientRect();
    const aiWelcomeTitleRect = aiWelcomeTitle?.getBoundingClientRect();
    const undersizedControls = [...document.querySelectorAll("button, input:not([type='hidden']), select, summary")]
      .filter(visible)
      .filter((node) => !node.classList.contains("smart-select-native-mirror"))
      .map((node) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        const pseudoBefore = getComputedStyle(node, "::before").content;
        const pseudoAfter = getComputedStyle(node, "::after").content;
        const label = String(node.textContent || node.value || node.getAttribute("aria-label") || "").trim();
        return {
          label: label.slice(0, 60),
          fontSize: Number.parseFloat(style.fontSize) || 0,
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          hasPseudoLabel: !["none", "normal", "\"\""].includes(pseudoBefore) || !["none", "normal", "\"\""].includes(pseudoAfter)
        };
      })
      .filter((item) => item.label && item.width >= 18 && item.height >= 18 && item.fontSize < 11 && !item.hasPseudoLabel);
    const island = document.querySelector("#mobileIslandZone");
    const islandRect = visible(island) ? island.getBoundingClientRect() : null;
    const visibleChildRects = (selector) => [...document.querySelector(selector)?.children || []]
      .filter(visible)
      .map((node) => node.getBoundingClientRect());
    const titleRects = visibleChildRects(".topbar-title-group");
    const toolbarRects = visibleChildRects(".topbar > .toolbar");
    const titleRight = titleRects.length ? Math.max(...titleRects.map((item) => item.right)) : 0;
    const toolbarLeft = toolbarRects.length ? Math.min(...toolbarRects.map((item) => item.left)) : innerWidth;
    const readablePrimary = [...document.querySelectorAll(".page button, .page input:not([type='hidden']):not([type='checkbox']):not([type='radio']), .page select, .page textarea, .page th, .page td")]
      .filter(visible)
      .filter((node) => String(node.textContent || node.value || node.getAttribute("aria-label") || "").trim())
      .map((node) => ({ label: String(node.textContent || node.value || node.getAttribute("aria-label") || "").trim().slice(0, 40), fontSize: Number.parseFloat(getComputedStyle(node).fontSize) || 0 }));
    const actionCell = [...document.querySelectorAll(".operation-column-cell")].find(visible);
    const actionWrap = actionCell?.querySelector(":scope > .row-actions");
    const actionCellRect = actionCell?.getBoundingClientRect();
    const actionWrapRect = visible(actionWrap) ? actionWrap.getBoundingClientRect() : null;
    return {
      viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
      documentOverflow: document.documentElement.scrollWidth - innerWidth,
      rootOverflow: root ? root.scrollWidth - root.clientWidth : 0,
      pageOverflow: pageNode ? pageNode.scrollWidth - pageNode.clientWidth : 0,
      pageVerticalScrollable: pageNode ? pageNode.scrollHeight > pageNode.clientHeight + 2 : false,
      tableInternalOverflow: tableScroll ? tableScroll.scrollWidth > tableScroll.clientWidth + 2 : false,
      outOfViewport,
      clippedSections,
      topbarOverlaps,
      undersizedControls,
      displayProfile: document.documentElement.dataset.layoutProfile || "",
      displayDensity: document.documentElement.dataset.uiDensity || "",
      island: islandRect ? {
        centerError: Math.abs((islandRect.left + islandRect.right) / 2 - innerWidth / 2),
        leftGap: islandRect.left - titleRight,
        rightGap: toolbarLeft - islandRect.right,
        width: islandRect.width,
        collapsed: island.classList.contains("is-collapsed")
      } : null,
      primaryFontMinimum: readablePrimary.length ? Math.min(...readablePrimary.map((item) => item.fontSize)) : 14,
      primaryFontOffenders: readablePrimary.filter((item) => item.fontSize < 13.99).slice(0, 8),
      actionStartGap: actionCellRect && actionWrapRect ? actionWrapRect.left - actionCellRect.left : null,
      compact,
      toggleVisible,
      sidebarOffCanvas: compact ? Number(sidebarRect?.right || 0) <= 1 : false
      ,ai: aiMain ? {
        mainWidth: Math.round(aiMain.getBoundingClientRect().width),
        wrappedTabs: aiTabs.filter((button) => button.scrollHeight > button.clientHeight + 2).map((button) => button.textContent),
        welcomeTitle: aiWelcomeTitle?.textContent || "",
        welcomeScrollTop: Math.round(aiMessages?.scrollTop || 0),
        welcomeTitleVisible: Boolean(aiMessagesRect && aiWelcomeTitleRect
          && aiWelcomeTitleRect.bottom > aiMessagesRect.top
          && aiWelcomeTitleRect.top < aiMessagesRect.bottom)
      } : null
    };
  });
}

function assertLayout(label, moduleId, metrics) {
  const context = { label, moduleId, ...metrics };
  assert(metrics.documentOverflow <= 2, `${label} ${moduleId} document must not overflow horizontally`, context);
  assert(metrics.rootOverflow <= 2, `${label} ${moduleId} app root must not overflow horizontally`, context);
  assert(metrics.pageOverflow <= 2, `${label} ${moduleId} page must not overflow horizontally`, context);
  assert(metrics.outOfViewport.length === 0, `${label} ${moduleId} top-level regions must remain inside the viewport`, context);
  assert(metrics.clippedSections.length === 0, `${label} ${moduleId} controls must not be vertically clipped`, context);
  assert(metrics.topbarOverlaps.length === 0, `${label} ${moduleId} topbar regions must not overlap`, context);
  assert(metrics.undersizedControls.length === 0, `${label} ${moduleId} visible controls must keep readable text`, context);
  assert(metrics.island && metrics.island.centerError <= 1, `${label} ${moduleId} island must be centered on the whole window`, context);
  assert(metrics.island.leftGap >= 13 && metrics.island.rightGap >= 13, `${label} ${moduleId} island must keep safe gaps from visible title and account controls`, context);
  assert(metrics.primaryFontMinimum >= 13.99, `${label} ${moduleId} primary page text must not fall below 14px`, context);
  if (metrics.actionStartGap !== null) {
    const expectedRange = moduleId === "goodsMaintain" ? [9, 11] : [12, 30];
    assert(metrics.actionStartGap >= expectedRange[0] && metrics.actionStartGap <= expectedRange[1],
      `${label} ${moduleId} command rail must keep its planned visual start gutter`, context);
  }
  if (metrics.compact) {
    assert(metrics.toggleVisible, `${label} ${moduleId} compact mode must expose the navigation toggle`, context);
    assert(metrics.sidebarOffCanvas, `${label} ${moduleId} compact sidebar must stay off-canvas while closed`, context);
  }
  if (moduleId === "aiAssistant") {
    assert(Number(metrics.ai?.mainWidth || 0) >= Math.min(560, metrics.viewport.width - 230), `${label} AI main pane must keep a readable width`, context);
    assert(metrics.ai?.wrappedTabs?.length === 0, `${label} AI tabs must stay on one line`, context);
    if (metrics.ai?.welcomeTitle) {
      assert(metrics.ai.welcomeScrollTop <= 1, `${label} empty AI welcome view must start at the top`, context);
      assert(metrics.ai.welcomeTitleVisible, `${label} empty AI welcome title must remain visible in the first viewport`, context);
    }
  }
}

async function assertLocatorInsideViewport(page, locator, label) {
  await locator.waitFor({ state: "visible" });
  const metrics = await locator.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return {
      viewport: { width: innerWidth, height: innerHeight },
      rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
      clientHeight: node.clientHeight,
      scrollHeight: node.scrollHeight
    };
  });
  assert(metrics.rect.left >= -1 && metrics.rect.right <= metrics.viewport.width + 1
    && metrics.rect.top >= -1 && metrics.rect.bottom <= metrics.viewport.height + 1,
  `${label} must remain fully inside the viewport`, metrics);
  return metrics;
}

async function closeTransientUi(page) {
  await page.evaluate(() => {
    document.querySelectorAll("details[open]").forEach((node) => { node.open = false; });
    document.body.classList.remove("responsive-sidebar-open");
    document.querySelector("#mobileHistoryPopover")?.classList.add("hidden");
    document.querySelector(".user-account-menu")?.classList.add("hidden");
    if (typeof closeAllDatePickers === "function") closeAllDatePickers();
  });
}

async function assertCompactInteractions(page, viewport, screenshotDir) {
  await openModule(page, "goodsMaintain");
  const actionTrigger = page.locator("#actions > .responsive-action-overflow > summary").first();
  assert(await actionTrigger.isVisible().catch(() => false), `${viewport.label} must expose compact action overflow`);
  await actionTrigger.click();
  await assertLocatorInsideViewport(page, page.locator("#actions > .responsive-action-overflow[open] > .responsive-action-menu"), `${viewport.label} action menu`);
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "goods-actions-popover.png") });
  await closeTransientUi(page);

  await openModule(page, "customerManage");
  const rowOverflow = page.locator("tbody .row-action-overflow > summary").first();
  assert(await rowOverflow.isVisible().catch(() => false), `${viewport.label} must keep the primary row action and expose other commands through More`);
  await page.locator(".page.customer-manage-page").evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await rowOverflow.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => {
    const node = document.querySelector("tbody .row-action-overflow > summary");
    if (!node) return false;
    const rect = node.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return hit === node || node.contains(hit);
  });
  const rowHit = await rowOverflow.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const pageNode = node.closest(".page");
    const tableScroll = node.closest(".table-scroll");
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return {
      rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
      viewport: { width: innerWidth, height: innerHeight },
      page: pageNode ? { scrollTop: pageNode.scrollTop, scrollHeight: pageNode.scrollHeight, clientHeight: pageNode.clientHeight } : null,
      tableScroll: tableScroll ? { scrollTop: tableScroll.scrollTop, scrollHeight: tableScroll.scrollHeight, clientHeight: tableScroll.clientHeight } : null,
      hit: hit?.className || hit?.tagName || "",
      hitIsTarget: hit === node || node.contains(hit)
    };
  });
  assert(rowHit.hitIsTarget, `${viewport.label} row command entry must remain hit-testable after scrolling`, rowHit);
  await rowOverflow.click();
  await assertLocatorInsideViewport(page, page.locator("tbody .row-action-overflow[open] > .row-action-menu").first(), `${viewport.label} row command menu`);
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "row-command-menu.png") });
  await closeTransientUi(page);

  let historyTrigger = page.locator("#mobileHistoryButton");
  if (!(await historyTrigger.isVisible().catch(() => false))) historyTrigger = page.locator("#mobileIslandClock");
  assert(await historyTrigger.isVisible().catch(() => false), `${viewport.label} must expose business-message history`);
  await historyTrigger.click();
  await assertLocatorInsideViewport(page, page.locator("#mobileHistoryPopover:not(.hidden)"), `${viewport.label} business-message popover`);
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "business-message-popover.png") });
  await closeTransientUi(page);

  await openModule(page, "commissionStats");
  const monthTrigger = page.locator(".month-picker-trigger").first();
  assert(await monthTrigger.isVisible().catch(() => false), `${viewport.label} must expose month picker`);
  await monthTrigger.click();
  await assertLocatorInsideViewport(page, page.locator(".month-picker-popover:not(.hidden)"), `${viewport.label} month picker`);
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "month-picker-popover.png") });
  await closeTransientUi(page);

  await openModule(page, "aiAssistant");
  const aiMetrics = await layoutMetrics(page);
  assertLayout(viewport.label, "aiAssistant", aiMetrics);
}

async function assertBusinessMessageHistoryLayout(page, screenshotDir) {
  await page.setViewportSize({ width: 1600, height: 852 });
  await page.evaluate(() => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor: 1 }));
  const longMessage = `Long business message ${"SO-20260725-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".repeat(8)} end`;
  await page.evaluate((message) => {
    setMobileHistoryOpen(false);
    mobileEventHistory = [];
    mobileHistoryUnread = 0;
    for (let index = 0; index < 12; index += 1) {
      recordIslandEvent({
        type: "mobile-info",
        message: `${index + 1}. ${message}`,
        tone: index % 4 === 0 ? "warning" : "success"
      }, { popup: index === 0 });
    }
  }, longMessage);
  await page.locator("#mobileIsland:not(.hidden)").waitFor({ state: "visible" });
  await waitForVisualIdle(page, "#mobileIsland");
  const island = await page.locator("#mobileIsland:not(.hidden)").evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return { width: rect.width, height: rect.height, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth };
  });
  assert(island.width >= 615 && island.width <= 625,
    "Wide desktop notification island must use the expanded width", island);
  assert(island.height >= 52 && island.height <= 72,
    "Wide desktop notification island must keep the roomier vertical size", island);

  await page.evaluate(() => hideMobileIsland());
  await page.waitForFunction(() => document.querySelector("#mobileIsland")?.classList.contains("hidden"));
  await page.evaluate(() => setMobileHistoryOpen(true));
  const popover = page.locator("#mobileHistoryPopover:not(.hidden)");
  await popover.waitFor({ state: "visible" });
  await waitForVisualIdle(page, "#mobileHistoryPopover");
  const metrics = await popover.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const list = node.querySelector(".mobile-history-list");
    const items = [...node.querySelectorAll(".mobile-history-item")];
    const item = items[0];
    const body = item?.querySelector(".mobile-history-item-body");
    const message = item?.querySelector(".mobile-history-item-message");
    const itemRect = item?.getBoundingClientRect();
    const bodyStyle = body ? getComputedStyle(body) : null;
    const itemStyle = item ? getComputedStyle(item) : null;
    const messageStyle = message ? getComputedStyle(message) : null;
    const itemHeights = items.map((entry) => entry.getBoundingClientRect().height);
    const messageRects = items.map((entry) => {
      const entryRect = entry.getBoundingClientRect();
      const entryMessage = entry.querySelector(".mobile-history-item-message")?.getBoundingClientRect();
      return entryMessage ? {
        height: entryMessage.height,
        inside: entryMessage.top >= entryRect.top - 1 && entryMessage.bottom <= entryRect.bottom + 1
      } : { height: 0, inside: false };
    });
    return {
      popover: { width: rect.width, left: rect.left, right: rect.right },
      list: list ? {
        clientHeight: list.clientHeight,
        scrollHeight: list.scrollHeight,
        clientWidth: list.clientWidth,
        scrollWidth: list.scrollWidth,
        overflowY: getComputedStyle(list).overflowY
      } : null,
      itemCount: items.length,
      itemHeights,
      messageRects,
      item: item ? { clientWidth: item.clientWidth, scrollWidth: item.scrollWidth, left: itemRect.left, right: itemRect.right } : null,
      itemOverflow: itemStyle?.overflow,
      body: body ? { clientWidth: body.clientWidth, scrollWidth: body.scrollWidth, overflow: bodyStyle.overflow } : null,
      message: message ? {
        clientWidth: message.clientWidth,
        scrollWidth: message.scrollWidth,
        clientHeight: message.clientHeight,
        scrollHeight: message.scrollHeight,
        lineClamp: messageStyle.webkitLineClamp,
        whiteSpace: messageStyle.whiteSpace,
        overflowWrap: messageStyle.overflowWrap
      } : null
    };
  });
  assert(metrics.popover.width >= 615 && metrics.popover.width <= 625,
    "Wide desktop business-message history must use the expanded panel width", metrics);
  assert(metrics.item && metrics.item.left >= metrics.popover.left && metrics.item.right <= metrics.popover.right,
    "Business-message cards must stay inside the popover background", metrics);
  assert(metrics.item.scrollWidth <= metrics.item.clientWidth + 1
    && metrics.body?.scrollWidth <= metrics.body?.clientWidth + 1
    && metrics.message?.scrollWidth <= metrics.message?.clientWidth + 1
    && metrics.list?.scrollWidth <= metrics.list?.clientWidth + 1,
  "Long business messages must wrap without horizontal overflow", metrics);
  assert(metrics.itemCount >= 12, "Business-message history must render the complete multi-message fixture", metrics);
  assert(metrics.itemHeights.every((height) => height >= 75 && height <= 77)
    && Math.max(...metrics.itemHeights) - Math.min(...metrics.itemHeights) <= 1,
  "Business-message cards must keep a stable comfortable height", metrics);
  assert(metrics.messageRects.every((entry) => entry.inside && entry.height >= 32),
    "Every business-message card must visibly expose up to two body lines", metrics);
  assert(metrics.list?.scrollHeight > metrics.list?.clientHeight + 1 && ["auto", "scroll"].includes(metrics.list?.overflowY),
    "Multi-message history must scroll inside the popover", metrics);
  assert(metrics.itemOverflow === "visible" && metrics.body?.overflow === "visible",
    "Only the message text may clip; cards and bodies must not hide the content area", metrics);
  assert(metrics.message?.lineClamp === "2" && metrics.message?.whiteSpace === "normal" && metrics.message?.overflowWrap === "anywhere",
    "Business-message text must retain the wrapping safeguards", metrics);
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "business-message-history-long-content.png") });
  await closeTransientUi(page);
}

async function tableAlignmentSnapshots(page, selector) {
  return page.evaluate((tableSelector) => {
    const visible = (node) => {
      if (!node) return false;
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const expectedHeaderTextAlign = (alignment) => alignment === "number"
      ? "right"
      : ["select", "sequence", "center"].includes(alignment) ? "center" : "left";
    const expectedCellTextAlign = (alignment) => alignment === "number"
      ? "right"
      : ["select", "sequence", "center"].includes(alignment) ? "center" : "left";
    const contentRect = (node) => {
      if (!node || !String(node.textContent || "").trim()) return null;
      const positionedContent = node.querySelector(":scope > .table-column-position-content");
      if (positionedContent) {
        const rect = positionedContent.getBoundingClientRect();
        return { left: rect.left, right: rect.right, width: rect.width };
      }
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      return { left: rect.left, right: rect.right, width: rect.width };
    };
    return [...document.querySelectorAll(tableSelector)].filter(visible).map((table, tableIndex) => {
      const headerRows = [...(table.tHead?.rows || [])];
      const headerRow = headerRows.reverse().find((row) => [...row.cells].every((cell) => Number(cell.colSpan || 1) === 1));
      if (!headerRow) return { tableIndex, missingHeader: true };
      const headers = [...headerRow.cells];
      const dataRow = [...(table.tBodies?.[0]?.rows || [])].find((row) => row.cells.length === headers.length
        && [...row.cells].every((cell) => Number(cell.colSpan || 1) === 1));
      const rows = headers.map((header, index) => {
        const alignment = header.dataset.columnAlign || "";
        const cell = dataRow?.cells[index] || null;
        const headerContent = contentRect(header);
        const cellContent = contentRect(cell);
        return {
          index,
          key: header.dataset.columnKey || "",
          label: String(header.textContent || "").trim(),
          alignment,
          expectedHeaderTextAlign: expectedHeaderTextAlign(alignment),
          expectedCellTextAlign: expectedCellTextAlign(alignment),
          headerTextAlign: getComputedStyle(header).textAlign,
          headerWidth: header.getBoundingClientRect().width,
          headerContentLeft: headerContent?.left || 0,
          headerContentRight: headerContent?.right || 0,
          headerContentWidth: headerContent?.width || 0,
          headerActionClass: header.classList.contains("operation-column-header"),
          cellAlignment: cell?.dataset.columnAlign || "",
          cellTextAlign: cell ? getComputedStyle(cell).textAlign : "",
          cellWidth: cell?.getBoundingClientRect().width || 0,
          cellContentLeft: cellContent?.left || 0,
          cellContentWidth: cellContent?.width || 0,
          cellActionClass: cell?.classList.contains("operation-column-cell") || false,
          position: header.dataset.columnPosition || "",
          cellPosition: cell?.dataset.columnPosition || ""
        };
      });
      const actionIndex = rows.findIndex((item) => item.alignment === "action");
      const actionHeader = actionIndex >= 0 ? headers[actionIndex] : null;
      const actionCell = actionIndex >= 0 ? dataRow?.cells[actionIndex] : null;
      const actionWrap = actionCell?.querySelector(":scope > .row-actions");
      const firstAction = actionWrap ? [...actionWrap.children].find(visible) : null;
      const actionCellRect = actionCell?.getBoundingClientRect();
      const firstActionRect = firstAction?.getBoundingClientRect();
      const paginated = Boolean(table.closest(".table-wrap.paginated-table"));
      const scroll = table.closest(".table-scroll");
      const scrollRect = scroll?.getBoundingClientRect();
      const tableRect = table.getBoundingClientRect();
      const horizontalOverflow = Boolean(scroll && scroll.scrollWidth > scroll.clientWidth + 2);
      const verticalOverflow = Boolean(scroll && scroll.scrollHeight > scroll.clientHeight + 2);
      const middleDate = rows.length >= 3
        && /^(?:id|lineNo)$/i.test(rows[0].key)
        && rows[1].alignment === "date"
        && /(?:No|Code)$/i.test(rows[2].key)
        ? {
          marker: rows[1].position,
          cellMarker: rows[1].cellPosition,
          firstRight: rows[0].headerContentRight,
          dateLeft: rows[1].headerContentLeft,
          identifierLeft: rows[2].headerContentLeft,
          dateWidth: Math.max(rows[1].headerContentWidth, rows[1].cellContentWidth),
          targetLeft: 0
        }
        : null;
      if (middleDate) {
        const minimumLeft = middleDate.firstRight + 16;
        const maximumLeft = middleDate.identifierLeft - middleDate.dateWidth - 16;
        middleDate.targetLeft = maximumLeft >= minimumLeft
          ? (minimumLeft + maximumLeft) / 2
          : Math.max(middleDate.firstRight + 8, middleDate.identifierLeft - middleDate.dateWidth - 8);
      }
      return {
        tableIndex,
        scope: table.dataset.tableAlignment || table.closest("[data-table-alignment]")?.dataset.tableAlignment || "",
        rows,
        hasDataRow: Boolean(dataRow),
        middleDate,
        scrollSurface: scroll ? {
          horizontalOverflow,
          verticalOverflow,
          scrollbarGutter: getComputedStyle(scroll).scrollbarGutter,
          rightHeaderGap: scrollRect && !horizontalOverflow
            ? Math.max(0, scrollRect.right - tableRect.right)
            : null
        } : null,
        action: actionHeader ? {
          headerTextAlign: getComputedStyle(actionHeader).textAlign,
          cellTextAlign: actionCell ? getComputedStyle(actionCell).textAlign : "",
          justifyContent: actionWrap ? getComputedStyle(actionWrap).justifyContent : "",
          firstActionGap: actionCellRect && firstActionRect ? firstActionRect.left - actionCellRect.left : null,
          paginated,
          headerPosition: getComputedStyle(actionHeader).position,
          headerRight: getComputedStyle(actionHeader).right,
          cellPosition: actionCell ? getComputedStyle(actionCell).position : "",
          cellRight: actionCell ? getComputedStyle(actionCell).right : ""
        } : null
      };
    });
  }, selector);
}

function assertTableAlignmentSnapshot(label, snapshot) {
  assert(!snapshot.missingHeader, `${label} table must expose a semantic header row`, snapshot);
  assert(snapshot.scope, `${label} table must declare its alignment scope`, snapshot);
  if (snapshot.scrollSurface && !snapshot.scrollSurface.horizontalOverflow && !snapshot.scrollSurface.verticalOverflow) {
    assert(snapshot.scrollSurface.scrollbarGutter === "auto",
      `${label} table must not reserve an empty vertical scrollbar gutter`, snapshot.scrollSurface);
    assert(snapshot.scrollSurface.rightHeaderGap <= 1.5,
      `${label} header background must reach the right edge when no scrollbar is needed`, snapshot.scrollSurface);
  }
  const missing = snapshot.rows.filter((item) => !item.alignment);
  assert(missing.length === 0, `${label} every header must declare a column alignment`, missing);
  const sequenceMismatches = snapshot.rows.filter((item) => (
    /^(?:id|lineNo)$/i.test(item.key) || item.label === "序号"
  ) && item.alignment !== "sequence");
  assert(sequenceMismatches.length === 0, `${label} sequence columns must use the dedicated centered semantic`, sequenceMismatches);
  const headerMismatches = snapshot.rows.filter((item) => item.headerTextAlign !== item.expectedHeaderTextAlign);
  assert(headerMismatches.length === 0, `${label} header alignment must match its semantic type`, headerMismatches);
  const headerClassMismatches = snapshot.rows.filter((item) => item.headerActionClass !== (item.alignment === "action"));
  assert(headerClassMismatches.length === 0, `${label} operation header classes must match column semantics`, headerClassMismatches);
  if (snapshot.hasDataRow) {
    const cellMismatches = snapshot.rows.filter((item) => item.cellAlignment !== item.alignment || item.cellTextAlign !== item.expectedCellTextAlign);
    assert(cellMismatches.length === 0, `${label} data cells must use the same alignment as their headers`, cellMismatches);
    const dateBaselineMismatches = snapshot.rows.filter((item) => item.alignment === "date"
      && item.headerContentLeft > 0
      && item.cellContentLeft > 0
      && Math.abs(item.headerContentLeft - item.cellContentLeft) > 1.5);
    assert(dateBaselineMismatches.length === 0, `${label} date headers and values must share the same left baseline`, dateBaselineMismatches);
    const cellClassMismatches = snapshot.rows.filter((item) => item.cellActionClass !== (item.alignment === "action"));
    assert(cellClassMismatches.length === 0, `${label} operation cell classes must match column semantics`, cellClassMismatches);
  }
  if (snapshot.middleDate) {
    assert(snapshot.middleDate.marker === "sequence-date-identifier-middle",
      `${label} middle date column must declare the shared sequence/date/identifier position`, snapshot.middleDate);
    assert(Math.abs(snapshot.middleDate.dateLeft - snapshot.middleDate.targetLeft) <= 1.5,
      `${label} date column must stay centered in the available space between sequence and business identifier columns`, snapshot.middleDate);
    assert(snapshot.middleDate.dateLeft + snapshot.middleDate.dateWidth <= snapshot.middleDate.identifierLeft - 7.5,
      `${label} date values must keep a visible gap before the business identifier column`, snapshot.middleDate);
    if (snapshot.hasDataRow) {
      assert(snapshot.middleDate.cellMarker === snapshot.middleDate.marker,
        `${label} date header and values must share the same midpoint rule`, snapshot.middleDate);
    }
  }
  if (snapshot.action) {
    assert(snapshot.action.headerTextAlign === "left" && (!snapshot.hasDataRow || snapshot.action.cellTextAlign === "left"),
      `${label} operation header and cells must align left`, snapshot.action);
    if (snapshot.hasDataRow) {
      assert(snapshot.action.justifyContent === "flex-start", `${label} operation buttons must start from the left`, snapshot.action);
      const actionInset = label.startsWith("goodsMaintain") ? [9, 11] : [12, 30];
      assert(snapshot.action.firstActionGap === null
        || (snapshot.action.firstActionGap >= actionInset[0] && snapshot.action.firstActionGap <= actionInset[1]),
        `${label} first operation button must keep the shared left inset`, snapshot.action);
    }
    if (snapshot.action.paginated) {
      assert(snapshot.action.headerPosition === "sticky" && snapshot.action.headerRight === "0px",
        `${label} operation header must remain sticky on the right`, snapshot.action);
      if (snapshot.hasDataRow) {
        assert(snapshot.action.cellPosition === "sticky" && snapshot.action.cellRight === "0px",
          `${label} operation cells must remain sticky on the right`, snapshot.action);
      }
    }
  }
}

async function assertDesktopTableColumnAlignment(page, screenshotDir) {
  await page.setViewportSize({ width: 1600, height: 852 });
  await page.evaluate(() => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor: 1 }));
  const moduleSurface = await page.evaluate(() => ({
    visibleIds: allowedModules().map((item) => item.id),
    hiddenIds: state.modules.filter((item) => item.hidden).map((item) => item.id),
    menuText: [...document.querySelectorAll(".menu-item")].map((item) => item.textContent.trim())
  }));
  assert(moduleSurface.visibleIds.length === 47,
    "Administrator must expose 47 visible desktop root pages including one customer commission workbench and the seven finance ledger pages", moduleSurface);
  assert(["commissionGroupManage", "commissionApplicationManage"].every((id) => moduleSurface.hiddenIds.includes(id) && !moduleSurface.visibleIds.includes(id))
    && moduleSurface.menuText.filter((title) => title === "客户佣金设置与应用").length === 1
    && !moduleSurface.menuText.includes("客户分组")
    && !moduleSurface.menuText.includes("规则应用"),
  "The two legacy commission modules must remain hidden while the sidebar exposes one unified commission workbench.", moduleSurface);
  for (const [id, title] of [["deviceManage", "设备管理"], ["financialRules", "财务规则设置"]]) {
    assert(moduleSurface.hiddenIds.includes(id) && !moduleSurface.visibleIds.includes(id) && !moduleSurface.menuText.includes(title),
      `${title} must remain hidden from the desktop workspace`, moduleSurface);
  }
  const moduleIds = await page.evaluate(() => allowedModules()
    .filter((mod) => !mod.hidden && ((mod.columns || []).length || ["dailySales", "salesRanking"].includes(mod.id)))
    .map((mod) => mod.id));
  const checkedModules = [];
  const dataModules = [];
  const actionDataModules = [];
  const middleDateModules = [];
  for (const moduleId of moduleIds) {
    await openModule(page, moduleId);
    const snapshots = await tableAlignmentSnapshots(page, ".page > .table-wrap:not(.data-management-hidden) .table-scroll > table");
    if (!snapshots.length) continue;
    snapshots.forEach((snapshot, index) => assertTableAlignmentSnapshot(`${moduleId} table ${index + 1}`, snapshot));
    const primary = snapshots[0];
    const byKey = new Map(primary.rows.map((item) => [item.key, item.alignment]));
    if (moduleId === "orderMoney") {
      assert(byKey.get("orderNo") === "text" && byKey.get("date") === "date" && byKey.get("orderAmount") === "number",
        "Order identifiers, dates and amounts must keep distinct semantic alignments", primary.rows);
    }
    if (moduleId === "customerManage") {
      assert(byKey.get("phone") === "text", "Telephone identifiers must remain text-aligned", primary.rows);
    }
    if (moduleId === "yearPurchaseRanking") {
      const sequence = primary.rows.find((item) => item.key === "id");
      assert(sequence && sequence.headerWidth >= 63 && sequence.headerWidth <= 65
        && (!primary.hasDataRow || (sequence.cellWidth >= 63 && sequence.cellWidth <= 65)),
      "Customer purchase ranking sequence column must use the shared compact width", sequence);
    }
    if (primary.hasDataRow) dataModules.push(moduleId);
    if (primary.hasDataRow && primary.action) actionDataModules.push(moduleId);
    if (primary.middleDate) middleDateModules.push(moduleId);
    checkedModules.push(moduleId);
  }
  assert(checkedModules.length >= 25, "Desktop alignment regression must cover the full business-table surface", checkedModules);
  assert(dataModules.length >= 10, "Desktop alignment regression must verify ordinary rendered data rows", dataModules);
  assert(actionDataModules.length >= 4, "Desktop alignment regression must verify rendered operation cells and buttons", actionDataModules);
  ["orderMoney", "arrearsOrder", "returnService", "sampleRegister"].forEach((moduleId) => {
    assert(middleDateModules.includes(moduleId), `${moduleId} must use the shared middle date-column layout`, middleDateModules);
  });

  for (const viewport of [
    { label: "1920x1200", width: 1920, height: 1152 },
    { label: "1366x768", width: 1366, height: 720 }
  ]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.evaluate(() => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor: 1 }));
    for (const moduleId of ["orderMoney", "arrearsOrder", "returnService", "sampleRegister"]) {
      await openModule(page, moduleId);
      const snapshots = await tableAlignmentSnapshots(page, ".page > .table-wrap:not(.data-management-hidden) .table-scroll > table");
      assert(snapshots.length > 0, `${moduleId} must render a table at ${viewport.label}`);
      assertTableAlignmentSnapshot(`${moduleId} ${viewport.label}`, snapshots[0]);
      if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `middle-date-${moduleId}-${viewport.label}.png`) });
    }
  }

  await openModule(page, "reportStats");
  const categories = await page.evaluate(() => [...REPORT_CATEGORIES]);
  let previewTableCount = 0;
  for (const category of categories) {
    await page.evaluate(async (value) => { await switchReportCategory(value); }, category);
    const snapshots = await tableAlignmentSnapshots(page, ".report-preview table");
    assert(snapshots.length > 0, `${category} must render report preview tables`);
    snapshots.forEach((snapshot, index) => assertTableAlignmentSnapshot(`${category} report preview ${index + 1}`, snapshot));
    previewTableCount += snapshots.length;
  }
  assert(previewTableCount >= categories.length, "Every report category must participate in alignment regression", { categories, previewTableCount });

  await openModule(page, "customerManage");
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "desktop-table-alignment.png") });
}

async function sequenceAlignmentSnapshot(page, tableSelector) {
  return page.evaluate((selector) => {
    const table = document.querySelector(selector);
    const headerRow = table ? [...(table.tHead?.rows || [])].reverse()
      .find((row) => [...row.cells].every((cell) => Number(cell.colSpan || 1) === 1)) : null;
    const header = headerRow ? [...headerRow.cells].find((cell) => String(cell.textContent || "").trim() === "序号") : null;
    if (!table || !header) return null;
    const index = [...headerRow.cells].indexOf(header);
    const row = [...(table.tBodies?.[0]?.rows || [])].find((item) => item.cells.length === headerRow.cells.length);
    const cell = row?.cells[index] || null;
    return {
      headerSemantic: header.dataset.columnAlign || "",
      headerTextAlign: getComputedStyle(header).textAlign,
      cellSemantic: cell?.dataset.columnAlign || "",
      cellTextAlign: cell ? getComputedStyle(cell).textAlign : "",
      value: String(cell?.textContent || "").trim()
    };
  }, tableSelector);
}

function assertCenteredSequence(label, snapshot) {
  assert(snapshot && snapshot.headerSemantic === "sequence" && snapshot.headerTextAlign === "center",
    `${label} sequence header must use the centered sequence semantic`, snapshot);
  assert(snapshot.cellSemantic === "sequence" && snapshot.cellTextAlign === "center" && snapshot.value,
    `${label} rendered sequence values must remain centered`, snapshot);
}

async function assertSequenceAlignmentAcrossScopes(page, screenshotDir) {
  await page.setViewportSize({ width: 1600, height: 852 });
  await page.evaluate(() => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor: 1 }));

  await openModule(page, "customerArrears");
  assertCenteredSequence("Desktop root table", await sequenceAlignmentSnapshot(page, ".page > .table-wrap .table-scroll > table"));
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "sequence-root-centered.png") });

  await page.evaluate(() => {
    openAccountFlowModal(
      ["序号", "客户名称", "产生时间", "工单编号", "金额", "类型", "上次余额", "本次余额"],
      [["QUEEN BEAUTY", "2026-07-27 09:12", "PAY-20260727-001", "₦ 36,000", "订单收款", "₦ 72,000", "₦ 36,000"]],
      "暂无数据"
    );
  });
  await page.waitForFunction(() => document.querySelector(".account-flow-table th")?.dataset.columnAlign === "sequence");
  assertCenteredSequence("Account-flow dialog", await sequenceAlignmentSnapshot(page, ".account-flow-table"));
  await waitForVisualIdle(page, "#modalBackdrop");
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "sequence-dialog-centered.png") });
  await page.evaluate(() => closeModal());
  await page.locator("#modalBackdrop").waitFor({ state: "hidden" });

  await page.evaluate(() => {
    openDetailDialog(currentModule(), {
      orderNo: "ORD-20260727-001",
      date: "2026-07-27T10:30:00",
      customer: "QUEEN BEAUTY",
      salesRep: "李多鱼",
      orderAmount: 72000,
      payableAmount: 72000,
      items: [{ itemName: "RAREGEN STW BODY WAVE", size: "30", color: "NATURAL BLACK", unitPrice: 36000, discount: 1, quantity: 2 }],
      paymentRecords: []
    });
  });
  await page.waitForFunction(() => document.querySelector(".order-detail-modal .sheet-table th")?.dataset.columnAlign === "sequence");
  assertCenteredSequence("Order-detail dialog", await sequenceAlignmentSnapshot(page, ".order-detail-modal .sheet-table"));
  await waitForVisualIdle(page, "#modalBackdrop");
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "sequence-detail-centered.png") });
  await page.evaluate(() => closeModal());
  await page.locator("#modalBackdrop").waitFor({ state: "hidden" });
}

async function requestedTableGeometry(page) {
  return page.evaluate(() => {
    const table = document.querySelector(".page > .table-wrap:not(.data-management-hidden) .table-scroll > table");
    const headerRows = [...(table?.tHead?.rows || [])];
    const header = headerRows.reverse().find((row) => [...row.cells].every((cell) => Number(cell.colSpan || 1) === 1));
    if (!table || !header) return null;
    const contentRect = (cell) => {
      const positioned = cell.querySelector(":scope > .table-column-position-content");
      if (positioned) return positioned.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(cell);
      return range.getBoundingClientRect();
    };
    const cells = [...header.cells].map((cell) => {
      const rect = cell.getBoundingClientRect();
      const content = contentRect(cell);
      return {
        key: cell.dataset.columnKey || "",
        label: String(cell.textContent || "").trim(),
        alignment: cell.dataset.columnAlign || "",
        left: rect.left,
        right: rect.right,
        width: rect.width,
        contentLeft: content.left,
        contentRight: content.right,
        paddingLeft: Number.parseFloat(getComputedStyle(cell).paddingLeft) || 0,
        paddingRight: Number.parseFloat(getComputedStyle(cell).paddingRight) || 0
      };
    });
    const scroll = table.closest(".table-scroll");
    return {
      className: table.closest(".table-wrap")?.className || "",
      cells,
      gaps: cells.slice(0, -1).map((cell, index) => cells[index + 1].contentLeft - cell.contentRight),
      tableLayout: getComputedStyle(table).tableLayout,
      tableWidth: table.getBoundingClientRect().width,
      scrollWidth: scroll?.scrollWidth || 0,
      clientWidth: scroll?.clientWidth || 0,
      overflowX: scroll ? getComputedStyle(scroll).overflowX : ""
    };
  });
}

function assertTargetColumnPlan(label, layout, expectedShares) {
  const sequence = layout.cells[0];
  assert(sequence && sequence.width >= 63 && sequence.width <= 65,
    `${label} sequence/rank column must use the shared 64px width`, sequence);
  expectedShares.forEach((share, index) => {
    const actual = layout.cells[index + 1]?.width / layout.tableWidth;
    assert(Number.isFinite(actual) && Math.abs(actual - share) <= 0.025,
      `${label} column ${index + 2} must keep its semantic width share`, { actual, share, cells: layout.cells });
  });
}

async function assertTargetTableStressContent(page, moduleId, values) {
  const metrics = await page.evaluate(({ values: content }) => {
    const table = document.querySelector(".page > .table-wrap:not(.data-management-hidden) .table-scroll > table");
    const headerRows = [...(table?.tHead?.rows || [])];
    const header = headerRows.reverse().find((row) => [...row.cells].every((cell) => Number(cell.colSpan || 1) === 1));
    if (!table || !header) return null;
    let row = [...(table.tBodies?.[0]?.rows || [])].find((item) => item.cells.length === header.cells.length
      && [...item.cells].every((cell) => Number(cell.colSpan || 1) === 1));
    if (!row) {
      row = document.createElement("tr");
      [...header.cells].forEach(() => row.appendChild(document.createElement("td")));
      table.tBodies[0].replaceChildren(row);
    }
    const headers = [...header.cells];
    Object.entries(content).forEach(([key, value]) => {
      const index = headers.findIndex((cell) => cell.dataset.columnKey === key);
      if (index >= 0) row.cells[index].textContent = value;
    });
    syncDesktopTableColumnAlignment();
    const contentRect = (cell) => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      return range.getBoundingClientRect();
    };
    return Object.keys(content).map((key) => {
      const index = headers.findIndex((cell) => cell.dataset.columnKey === key);
      const cell = row.cells[index];
      const rect = cell.getBoundingClientRect();
      const contentBox = contentRect(cell);
      return {
        key,
        cellLeft: rect.left,
        cellRight: rect.right,
        contentLeft: contentBox.left,
        contentRight: contentBox.right,
        text: cell.textContent
      };
    });
  }, { values });
  assert(metrics && metrics.length === Object.keys(values).length,
    `${moduleId} stress content must render in the target columns`, metrics);
  const overflow = metrics.filter((item) => item.contentLeft < item.cellLeft - 1 || item.contentRight > item.cellRight + 1);
  assert(overflow.length === 0, `${moduleId} long labels and large values must not cross column boundaries`, overflow);
}

async function assertRequestedTableLayouts(page, screenshotDir) {
  await page.setViewportSize({ width: 1920, height: 1152 });
  await page.evaluate(() => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor: 1 }));
  const layouts = {};
  const open = async (moduleId) => {
    await openModule(page, moduleId);
    const layout = await requestedTableGeometry(page);
    assert(layout, `${moduleId} must render a measurable table`);
    layouts[moduleId] = layout;
    return layout;
  };

  const ranking = await open("salesRanking");
  assert(ranking.tableLayout === "fixed" && ranking.cells.length === 7,
    "Product sales ranking must use the balanced seven-column layout", ranking);
  assertTargetColumnPlan("Product sales ranking", ranking, [0.13, 0.24, 0.12, 0.15, 0.11, 0.19]);
  assert(ranking.cells[1].key === "period" && ranking.cells[1].alignment === "text",
    "Product sales ranking period/range must remain explicitly text-aligned", ranking.cells[1]);

  const merchandising = await open("merchandisingStats");
  assert(merchandising.tableLayout === "fixed" && merchandising.cells.length === 7,
    "Product sales statistics must use the balanced seven-column layout", merchandising);
  assertTargetColumnPlan("Product sales statistics", merchandising, [0.25, 0.12, 0.13, 0.19, 0.11, 0.14]);

  const arrears = await open("customerArrears");
  assertTargetColumnPlan("Customer arrears", arrears, [0.26, 0.20, 0.19, 0.20, 0.09]);
  assert(arrears.gaps[0] >= 36 && arrears.gaps[3] >= 52,
    "Customer arrears must separate sequence/name and amount/date columns", arrears);

  const targetModules = [
    {
      id: "customerArrears",
      values: { name: "QUEEN BEAUTY WHOLESALE", arrears: "₦ 999,999,999,999", oldestDate: "2026-12-31" }
    },
    {
      id: "merchandisingStats",
      values: { name: "RAREGEN STW BODY WAVE 30", color: "NATURAL BLACK", salesAmount: "₦ 999,999,999,999", salesQty: "999999" }
    },
    {
      id: "salesRanking",
      values: { period: "2026-07-01", name: "RAREGEN STW BODY WAVE 30", color: "NATURAL BLACK", salesAmount: "₦ 999,999,999,999" }
    }
  ];
  const targetViewports = [
    { label: "1920x1200", width: 1920, height: 1152, scaleFactor: 1 },
    { label: "1600x900", width: 1600, height: 852, scaleFactor: 1 },
    { label: "1366x768", width: 1366, height: 720, scaleFactor: 1 },
    { label: "1600x900-125", width: 1280, height: 672, scaleFactor: 1.25 },
    { label: "narrow-960", width: 960, height: 672, scaleFactor: 1 }
  ];
  for (const viewport of targetViewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.evaluate((scaleFactor) => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor }), viewport.scaleFactor);
    for (const target of targetModules) {
      await openModule(page, target.id);
      const layout = await requestedTableGeometry(page);
      assert(layout && layout.tableWidth >= 1118, `${target.id} must preserve the 1120px minimum table width`, layout);
      if (layout.clientWidth < 1118) {
        assert(layout.scrollWidth > layout.clientWidth + 8 && ["auto", "scroll"].includes(layout.overflowX),
          `${target.id} must use horizontal scrolling below its minimum width`, layout);
      }
      await assertTargetTableStressContent(page, target.id, target.values);
      if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `target-layout-${target.id}-${viewport.label}.png`) });
    }
  }

  await page.setViewportSize({ width: 1920, height: 1152 });
  await page.evaluate(() => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor: 1 }));

  const salesRep = await open("salesRepStats");
  const salesRepAmountWidths = salesRep.cells.slice(4).map((cell) => cell.width);
  const salesRepColumnWidth = salesRep.cells.reduce((sum, cell) => sum + cell.width, 0);
  assert(salesRep.gaps[0] >= 32 && salesRepColumnWidth >= 2210 && salesRep.scrollWidth >= 2208
    && ["auto", "scroll"].includes(salesRep.overflowX)
    && Math.min(...salesRepAmountWidths) >= 138,
  "Sales commission columns must scroll safely and protect large amounts", salesRep);
  const salesRepSticky = await page.evaluate(async () => {
    const scroll = document.querySelector(".table-wrap.sales-rep-table .table-scroll");
    const keys = ["id", "name", "performanceAmount", "baseSalary", "commissionAmount", "totalSalary"];
    const measure = () => {
      const viewport = scroll.getBoundingClientRect();
      const cells = Object.fromEntries(keys.map((key) => {
        const cell = document.querySelector(`.table-wrap.sales-rep-table th[data-column-key='${key}']`);
        const rect = cell?.getBoundingClientRect();
        return [key, rect ? {
          left: rect.left,
          right: rect.right,
          position: getComputedStyle(cell).position,
          zIndex: getComputedStyle(cell).zIndex
        } : null];
      }));
      return { scrollLeft: scroll.scrollLeft, viewport: { left: viewport.left, right: viewport.right }, cells };
    };
    const positions = [0, Math.round((scroll.scrollWidth - scroll.clientWidth) / 2), scroll.scrollWidth - scroll.clientWidth];
    const snapshots = [];
    for (const position of positions) {
      scroll.scrollLeft = position;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      snapshots.push(measure());
    }
    return { maxScroll: scroll.scrollWidth - scroll.clientWidth, snapshots };
  });
  assert(salesRepSticky.maxScroll > 100
    && salesRepSticky.snapshots.every((snapshot) => (
      snapshot.cells.id?.position === "sticky"
      && snapshot.cells.name?.position === "sticky"
      && snapshot.cells.commissionAmount?.position === "sticky"
      && snapshot.cells.totalSalary?.position === "sticky"
      && Math.abs(snapshot.cells.id.left - snapshot.viewport.left) <= 2
      && Math.abs(snapshot.cells.name.left - snapshot.cells.id.right) <= 2
      && Math.abs(snapshot.cells.totalSalary.right - snapshot.viewport.right) <= 2
      && Math.abs(snapshot.cells.commissionAmount.right - snapshot.cells.totalSalary.left) <= 2
    ))
    && salesRepSticky.snapshots[0].cells.performanceAmount.left
      - salesRepSticky.snapshots.at(-1).cells.performanceAmount.left > 100,
  "Sales commission statistics must freeze sequence/name on the left and commission/total salary on the right", salesRepSticky);

  const sample = await open("sampleRegister");
  assert(sample.gaps[6] >= 40 && sample.cells[6].paddingRight >= 23 && sample.cells[7].paddingLeft >= 21,
    "Sample quantity and remark columns must keep a comfortable gap", sample);

  const account = await open("accountDetails");
  assert(account.gaps[0] >= 40, "Account information must separate sequence and customer name", account);

  const customers = await open("customerManage");
  assert(customers.gaps[0] >= 40, "Customer information must separate sequence and sales representative", customers);

  const goods = await open("goodsManage");
  assert(goods.cells[0].key === "id" && goods.cells[0].label === "序号" && goods.gaps[0] >= 40 && goods.scrollWidth >= 1388,
    "Product maintenance must restore sequence numbers and keep the name column separated", goods);

  const maintain = await open("goodsMaintain");
  const maintainWeights = [15, 8, 9, 11, 14, 8, 12, 12, 11];
  const maintainFlexibleWidth = maintain.tableWidth - 38 - 54 - 170;
  assert(maintain.cells.length === 12
    && Math.abs(maintain.cells[0].width - 38) <= 1.5
    && Math.abs(maintain.cells[1].width - 54) <= 1.5
    && Math.abs(maintain.cells[11].width - 170) <= 1.5
    && maintain.tableWidth >= 1278
    && Math.abs(maintain.cells[0].paddingLeft - 4) <= 0.5
    && Math.abs(maintain.cells[0].paddingRight - 4) <= 0.5
    && Math.abs(maintain.cells[1].paddingLeft - 2) <= 0.5
    && Math.abs(maintain.cells[1].paddingRight - 6) <= 0.5
    && maintain.cells.slice(2).every((cell) => Math.abs(cell.paddingLeft - 10) <= 0.5 && Math.abs(cell.paddingRight - 10) <= 0.5),
  "Batch product maintenance must keep compact selection/sequence columns and a 1280px minimum", maintain);
  maintainWeights.forEach((weight, index) => {
    const expected = maintainFlexibleWidth * weight / 100;
    assert(Math.abs(maintain.cells[index + 2].width - expected) <= 2.5,
      `Batch product maintenance flexible column ${index + 1} must keep weight ${weight}`,
      { tableWidth: maintain.tableWidth, maintainFlexibleWidth, expected, cell: maintain.cells[index + 2], cells: maintain.cells });
  });
  const selectSequenceGeometry = await page.evaluate(() => {
    const table = document.querySelector(".table-wrap.goods-maintain-table table");
    const headerRows = [...(table?.tHead?.rows || [])];
    const header = headerRows.reverse().find((row) => [...row.cells].every((cell) => Number(cell.colSpan || 1) === 1));
    const dataRow = [...(table?.tBodies?.[0]?.rows || [])].find((row) => row.cells.length === header?.cells.length);
    const selectIndex = [...(header?.cells || [])].findIndex((cell) => cell.dataset.columnKey === "select");
    const sequenceIndex = [...(header?.cells || [])].findIndex((cell) => cell.dataset.columnKey === "id");
    const selectCell = dataRow?.cells[selectIndex];
    const sequenceCell = header?.cells[sequenceIndex];
    const checkbox = selectCell?.querySelector("input[type='checkbox']");
    const selectRect = selectCell?.getBoundingClientRect();
    const sequenceRect = sequenceCell?.getBoundingClientRect();
    const checkboxRect = checkbox?.getBoundingClientRect();
    const selectStyle = selectCell ? getComputedStyle(selectCell) : null;
    return {
      selectText: selectCell?.textContent?.trim() || "",
      selectOverflow: selectStyle?.overflowX || "",
      selectTextOverflow: selectStyle?.textOverflow || "",
      selectWidth: selectRect?.width || 0,
      sequenceWidth: sequenceRect?.width || 0,
      centerDistance: checkboxRect && sequenceRect
        ? (sequenceRect.left + sequenceRect.width / 2) - (checkboxRect.left + checkboxRect.width / 2)
        : 999
    };
  });
  assert(selectSequenceGeometry.selectText === ""
    && selectSequenceGeometry.selectOverflow === "visible"
    && selectSequenceGeometry.selectTextOverflow === "clip"
    && selectSequenceGeometry.centerDistance <= 48,
  "Batch product selection cells must not render an ellipsis dot and sequence must sit close to the checkbox", selectSequenceGeometry);
  const centeredGoodsColumns = await page.evaluate(() => {
    const table = document.querySelector(".table-wrap.goods-maintain-table table");
    const headerRows = [...(table?.tHead?.rows || [])];
    const header = headerRows.reverse().find((row) => [...row.cells].every((cell) => Number(cell.colSpan || 1) === 1));
    const dataRow = [...(table?.tBodies?.[0]?.rows || [])].find((row) => row.cells.length === header?.cells.length);
    return ["customerCommissionRate", "promoted", "status"].map((key) => {
      const index = [...(header?.cells || [])].findIndex((cell) => cell.dataset.columnKey === key);
      const headerCell = header?.cells[index];
      const dataCell = dataRow?.cells[index];
      const control = dataCell?.querySelector("input:not([type='checkbox']), select");
      return {
        key,
        semantic: headerCell?.dataset.columnAlign || "",
        headerAlign: headerCell ? getComputedStyle(headerCell).textAlign : "",
        dataSemantic: dataCell?.dataset.columnAlign || "",
        dataAlign: dataCell ? getComputedStyle(dataCell).textAlign : "",
        controlAlign: control ? getComputedStyle(control).textAlign : "",
        controlLastAlign: control ? getComputedStyle(control).textAlignLast : ""
      };
    });
  });
  assert(centeredGoodsColumns.every((column) => column.semantic === "center" && column.dataSemantic === "center"
    && column.headerAlign === "center" && column.dataAlign === "center"
    && (!column.controlAlign || column.controlAlign === "center")
    && (!column.controlLastAlign || ["auto", "center"].includes(column.controlLastAlign))),
  "Batch product commission, publicity and status columns must remain centered in view and edit states", centeredGoodsColumns);
  await page.locator(".goods-maintain-row-actions button", { hasText: /^编辑$/ }).first().click();
  await page.locator('.goods-maintain-edit-row').first().waitFor({ state: 'visible' });
  await waitForVisualIdle(page, '.goods-maintain-edit-row');
  const editControlGeometry = await page.evaluate(() => [...document.querySelectorAll(".goods-maintain-edit-row input:not(.smart-select-native-mirror), .goods-maintain-edit-row .smart-select")]
    .filter((control) => {
      const rect = control.getBoundingClientRect();
      const style = getComputedStyle(control);
      return rect.width > 1 && rect.height > 1 && style.opacity !== "0" && style.visibility !== "hidden";
    })
    .map((control) => {
      const controlRect = control.getBoundingClientRect();
      const cellRect = control.closest("td")?.getBoundingClientRect();
      return {
        className: control.className,
        left: controlRect.left,
        right: controlRect.right,
        cellLeft: cellRect?.left || 0,
        cellRight: cellRect?.right || 0
      };
    }));
  assert(editControlGeometry.length >= 7 && editControlGeometry.every((item) => item.left >= item.cellLeft - 1 && item.right <= item.cellRight + 1),
    "Batch product edit controls must stay inside their weighted columns", editControlGeometry);
  await page.waitForTimeout(80);
  const compactGoodsControls = await page.evaluate(() => {
    const table = document.querySelector(".table-wrap.goods-maintain-table table");
    const headerRows = [...(table?.tHead?.rows || [])];
    const header = headerRows.reverse().find((row) => [...row.cells].every((cell) => Number(cell.colSpan || 1) === 1));
    const settings = [
      ["warn", ".goods-maintain-warn"],
      ["discount", ".goods-maintain-discount"],
      ["customerCommissionRate", ".goods-maintain-commission"],
      ["promoted", ".goods-maintain-promoted"]
    ];
    const controls = settings.map(([key, selector]) => {
      const th = [...(header?.cells || [])].find((cell) => cell.dataset.columnKey === key);
      const control = table?.querySelector(selector);
      const range = document.createRange();
      if (th) range.selectNodeContents(th);
      return {
        key,
        headerTextWidth: th ? range.getBoundingClientRect().width : 0,
        controlWidth: control?.getBoundingClientRect().width || 0,
        centered: control ? getComputedStyle(control).marginLeft === getComputedStyle(control).marginRight : false
      };
    });
    const size = table?.querySelector(".goods-maintain-size");
    const sizeLabel = size?.querySelector(".smart-select-label")?.textContent?.trim()
      || size?.querySelector(".smart-select-input")?.value?.trim() || "";
    return { controls, sizeValue: size?.value || "", sizeLabel, sizeTitle: size?.title || "" };
  });
  assert(compactGoodsControls.controls.every((item) => item.controlWidth > 0
    && item.controlWidth <= item.headerTextWidth + 28 && item.centered),
  "Batch product warning, discount, commission and publicity controls must follow compact header-based widths", compactGoodsControls);
  assert(compactGoodsControls.sizeLabel === compactGoodsControls.sizeValue
    && compactGoodsControls.sizeLabel !== "可" && compactGoodsControls.sizeLabel !== "可选尺寸"
    && Boolean(compactGoodsControls.sizeTitle),
  "Batch product size must show '-' or the complete selected value instead of a clipped placeholder", compactGoodsControls);

  const goodsDropdownGeometry = await page.evaluate(() => {
    const measure = (selector) => {
      const root = document.querySelector(`.goods-maintain-edit-row ${selector}`);
      if (!root) return null;
      root.scrollIntoView({ block: "nearest", inline: "nearest" });
      const wasDisabled = root.disabled;
      root.disabled = false;
      root.__smartOpen();
      root.__smartPanel?.getAnimations?.().forEach((animation) => animation.finish());
      const trigger = root.__smartAnchor?.getBoundingClientRect();
      const panel = root.__smartPanel?.getBoundingClientRect();
      const result = trigger && panel ? {
        selector,
        triggerWidth: trigger.width,
        panelWidth: panel.width,
        panelLeft: panel.left,
        panelRight: panel.right,
        viewportWidth: innerWidth,
        sizing: root.__smartPanel?.dataset.panelSizing || ""
      } : null;
      root.__smartClose();
      root.disabled = wasDisabled;
      return result;
    };
    return [measure(".goods-maintain-color"), measure(".goods-maintain-size"), measure(".goods-maintain-promoted")];
  });
  assert(goodsDropdownGeometry.every((item) => item && item.sizing === "fit-trigger"
    && item.panelWidth >= item.triggerWidth - 1 && item.panelLeft >= 0 && item.panelRight <= item.viewportWidth + 1)
    && goodsDropdownGeometry.slice(1).every((item) => Math.abs(item.panelWidth - item.triggerWidth) <= 2),
  "Batch product color, size and publicity dropdowns must use trigger-fitted panels without viewport overflow", goodsDropdownGeometry);
  await page.locator(".goods-maintain-row-actions button", { hasText: /^取消$/ }).first().click();
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "goods-maintain-centered-columns.png") });

  const colors = await open("dictManage");
  assert(colors.cells[0].width <= 80 && colors.gaps[0] >= 40,
    "Color management must keep a compact sequence column and a clear color-name gap", colors);

  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "requested-table-layouts.png") });
  return layouts;
}

async function assertFinanceModuleDisplay(page, screenshotDir) {
  const viewports = [
    { label: "1920x1032", width: 1920, height: 1032, scaleFactor: 1 },
    { label: "1280x672", width: 1280, height: 672, scaleFactor: 1.5 },
    { label: "960x492", width: 960, height: 492, scaleFactor: 2 },
    { label: "683x336", width: 683, height: 336, scaleFactor: 2 },
    { label: "3440x1392", width: 3440, height: 1392, scaleFactor: 1 }
  ];
  const modules = ["financeAccounts", "financeLedger", "financeCategories", "financeTransfer", "financeReconcile", "financePeriods", "financeReport"];
  for (const viewport of viewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.evaluate((scaleFactor) => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor }), viewport.scaleFactor);
    for (const moduleId of modules) {
      await openModule(page, moduleId);
      await waitForVisualIdle(page, ".page");
      const metrics = await page.evaluate((id) => {
        const pageNode = document.querySelector(".page");
        const visible = (node) => {
          const style = getComputedStyle(node);
          const rect = node.getBoundingClientRect();
          return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
        };
        return {
          moduleId: id,
          documentOverflow: document.documentElement.scrollWidth - innerWidth,
          pageOverflow: pageNode ? Math.max(0, pageNode.scrollWidth - pageNode.clientWidth) : -1,
          visibleNativeControls: [...document.querySelectorAll('.page select, .page input[type="date"], .page input[type="month"]')]
            .filter((node) => !node.classList.contains("smart-select-native-mirror") && visible(node)).length,
          statCards: document.querySelectorAll("#stats > .stat").length,
          hasPrimarySurface: Boolean(document.querySelector(".page > .table-wrap:not(.data-management-hidden), .finance-utility-panel"))
        };
      }, moduleId);
      assert(metrics.documentOverflow <= 1 && metrics.pageOverflow <= 1,
        `${moduleId} must not create whole-page horizontal overflow at ${viewport.label}`, metrics);
      assert(metrics.visibleNativeControls === 0,
        `${moduleId} must use unified smart/date controls at ${viewport.label}`, metrics);
      assert(metrics.hasPrimarySurface, `${moduleId} must render its primary work surface at ${viewport.label}`, metrics);
      if (["financeLedger", "financeCategories", "financeReconcile"].includes(moduleId)) {
        assert(metrics.statCards === 0,
          `${moduleId} must not render unrelated order statistic cards at ${viewport.label}`, metrics);
      }
      if (screenshotDir && ["financeAccounts", "financeLedger", "financePeriods"].includes(moduleId)) {
        const directory = path.join(screenshotDir, `finance-${viewport.label}`);
        fs.mkdirSync(directory, { recursive: true });
        await page.screenshot({ path: path.join(directory, `${moduleId}.png`) });
      }
    }
  }
}

async function applyGoodsMaintainCategoryFixture(page, categories, expandedIds = []) {
  await page.evaluate(async ({ fixtureCategories, fixtureExpandedIds }) => {
    state.data.goodsCategories = fixtureCategories;
    state.categoryTreeReady = true;
    state.categoryExpandedIds = new Set(fixtureExpandedIds.map(Number));
    state.goodsMaintainSelectedCategoryId = Number(fixtureCategories.at(-1)?.id || fixtureCategories[0]?.id || 0);
    state.goodsMaintainEditingId = null;
    state.goodsMaintainSelectedIds.clear();
    goodsMaintainGoodsIndexCache = null;
    goodsMaintainCategorySelectionCache = null;
    goodsMaintainCategoryGoodsIdCache = new Map();
    categoryDescendantCache = null;
    categoryGoodsCountCache = null;
    categoryLookupCache = null;
    await Promise.resolve(render());
  }, { fixtureCategories: categories, fixtureExpandedIds: expandedIds });
  await page.waitForFunction(() => {
    const panel = document.querySelector(".goods-maintain-category-panel");
    return Boolean(panel?.dataset.appliedWidth && document.querySelector(".page.goods-maintain-page"));
  }, null, { timeout: 10000 });
  await waitForVisualIdle(page, ".page.goods-maintain-page");
}

async function goodsMaintainCategoryLayout(page, longName = "") {
  return page.evaluate((targetLongName) => {
    const pageNode = document.querySelector(".page.goods-maintain-page");
    const stats = pageNode?.querySelector(":scope > .stats");
    const panel = stats?.querySelector(".goods-maintain-category-panel");
    const tableWrap = pageNode?.querySelector(":scope > .table-wrap.goods-maintain-table");
    const pageStyle = pageNode ? getComputedStyle(pageNode) : null;
    const panelRect = panel?.getBoundingClientRect();
    const statsRect = stats?.getBoundingClientRect();
    const tableRect = tableWrap?.getBoundingClientRect();
    const label = targetLongName
      ? [...(panel?.querySelectorAll(".goods-maintain-tree-label") || [])].find((node) => node.title === targetLongName)
      : null;
    const labelStyle = label ? getComputedStyle(label) : null;
    const cssNumber = (value) => Number.parseFloat(value || "0") || 0;
    const pageContentWidth = pageNode && pageStyle
      ? pageNode.clientWidth - cssNumber(pageStyle.paddingLeft) - cssNumber(pageStyle.paddingRight)
      : 0;
    return {
      viewport: { width: innerWidth, height: innerHeight },
      appliedWidth: Number(panel?.dataset.appliedWidth || 0),
      preferredWidth: Number(panel?.dataset.preferredWidth || 0),
      widthClamped: panel?.dataset.widthClamped === "true",
      pageContentWidth,
      gridTemplateColumns: pageStyle?.gridTemplateColumns || "",
      panel: panelRect ? { left: panelRect.left, right: panelRect.right, top: panelRect.top, bottom: panelRect.bottom, width: panelRect.width, height: panelRect.height } : null,
      stats: statsRect ? { left: statsRect.left, right: statsRect.right, top: statsRect.top, bottom: statsRect.bottom, width: statsRect.width } : null,
      table: tableRect ? { left: tableRect.left, right: tableRect.right, top: tableRect.top, bottom: tableRect.bottom, width: tableRect.width } : null,
      documentHorizontalOverflow: document.documentElement.scrollWidth - innerWidth,
      label: label ? {
        title: label.title,
        clientWidth: label.clientWidth,
        scrollWidth: label.scrollWidth,
        textOverflow: labelStyle?.textOverflow || "",
        whiteSpace: labelStyle?.whiteSpace || ""
      } : null
    };
  }, longName);
}

async function assertGoodsMaintainAdaptiveCategoryWidth(page, screenshotRoot) {
  const original = await page.evaluate(() => ({
    categories: clone(state.data.goodsCategories || []),
    selectedCategoryId: state.goodsMaintainSelectedCategoryId,
    expandedIds: [...state.categoryExpandedIds],
    categoryTreeReady: Boolean(state.categoryTreeReady)
  }));
  const fixtureBase = { code: "layout", priority: 1, hide: false, discount: 1, stockWarn: 0 };
  const shortCategories = [
    { ...fixtureBase, id: 910001, parentId: 0, name: "假发" },
    { ...fixtureBase, id: 910002, parentId: 910001, name: "颜色" }
  ];
  const mediumName = "专业高端卷发与自然色假发配件系列";
  const mediumCategories = [
    { ...fixtureBase, id: 920001, parentId: 0, name: "假发" },
    { ...fixtureBase, id: 920002, parentId: 920001, name: mediumName }
  ];
  const longName = "超长商品类别名称用于验证极端情况下不会挤压右侧商品数据区域并且始终保留完整悬停提示";
  const longCategories = [
    { ...fixtureBase, id: 930001, parentId: 0, name: "高级假发" },
    { ...fixtureBase, id: 930002, parentId: 930001, name: longName }
  ];
  const screenshotDir = screenshotRoot ? path.join(screenshotRoot, "goods-maintain-adaptive-category") : "";
  if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });

  let restoreError, restoreFailed = false;
  try {
    await page.setViewportSize({ width: 1920, height: 1032 });
    await page.evaluate(() => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor: 1 }));
    await openModule(page, "goodsMaintain");

    await applyGoodsMaintainCategoryFixture(page, shortCategories, [910001]);
    const shortLayout = await goodsMaintainCategoryLayout(page);
    assert(shortLayout.appliedWidth === 180
      && Math.abs(shortLayout.panel.width - 180) <= 1
      && shortLayout.documentHorizontalOverflow <= 1,
    "Short product category names must use the 180px minimum rail without page overflow", shortLayout);
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "short-names-1920.png") });

    await applyGoodsMaintainCategoryFixture(page, mediumCategories, []);
    const mediumCollapsed = await goodsMaintainCategoryLayout(page);
    assert(mediumCollapsed.appliedWidth > 180 && mediumCollapsed.appliedWidth < 280
      && Math.abs(mediumCollapsed.panel.width - mediumCollapsed.appliedWidth) <= 1,
    "Ordinary longer category names must expand the rail between its minimum and maximum", mediumCollapsed);
    await applyGoodsMaintainCategoryFixture(page, mediumCategories, [920001]);
    const mediumExpanded = await goodsMaintainCategoryLayout(page, mediumName);
    assert(Math.abs(mediumCollapsed.appliedWidth - mediumExpanded.appliedWidth) <= 1,
      "Expanding a category must not change the rail width when collapsed descendants were already measured",
      { mediumCollapsed, mediumExpanded });

    await applyGoodsMaintainCategoryFixture(page, longCategories, []);
    const longCollapsed = await goodsMaintainCategoryLayout(page);
    assert(longCollapsed.appliedWidth === 280 && longCollapsed.widthClamped
      && Math.abs(longCollapsed.panel.width - 280) <= 1
      && shortLayout.table.width - longCollapsed.table.width >= 95,
    "Extreme category names must stop at 280px while short names return the saved space to the table",
    { shortLayout, longCollapsed });
    await applyGoodsMaintainCategoryFixture(page, longCategories, [930001]);
    const longExpanded = await goodsMaintainCategoryLayout(page, longName);
    assert(Math.abs(longCollapsed.appliedWidth - longExpanded.appliedWidth) <= 1
      && longExpanded.label?.title === longName
      && longExpanded.label.scrollWidth > longExpanded.label.clientWidth
      && longExpanded.label.textOverflow === "ellipsis"
      && longExpanded.label.whiteSpace === "nowrap",
    "Extreme category names must stay stable, single-line and available through the full title",
    { longCollapsed, longExpanded });
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "long-name-clamped-1920.png") });

    await page.setViewportSize({ width: 1280, height: 672 });
    await page.evaluate(() => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor: 1.5 }));
    await waitForVisualIdle(page, ".page.goods-maintain-page");
    const mediumViewport = await goodsMaintainCategoryLayout(page, longName);
    assert(mediumViewport.appliedWidth <= Math.floor(mediumViewport.pageContentWidth * 0.24) + 1
      && mediumViewport.panel.right <= mediumViewport.table.left
      && mediumViewport.documentHorizontalOverflow <= 1,
    "The adaptive rail must respect the 24% page-width cap at a 1280px logical viewport", mediumViewport);

    for (const viewport of [
      { width: 1180, height: 672, scaleFactor: 1 },
      { width: 1099, height: 672, scaleFactor: 1.25 },
      { width: 960, height: 492, scaleFactor: 2 },
      { width: 683, height: 336, scaleFactor: 2 }
    ]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.evaluate((scaleFactor) => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor }), viewport.scaleFactor);
      await waitForVisualIdle(page, ".page.goods-maintain-page");
      const stacked = await goodsMaintainCategoryLayout(page, longName);
      assert(stacked.stats && stacked.table
        && Math.abs(stacked.stats.left - stacked.table.left) <= 1
        && Math.abs(stacked.stats.width - stacked.table.width) <= 1
        && stacked.table.top >= stacked.stats.bottom - 1
        && Math.abs(stacked.panel.height - 150) <= 1
        && stacked.documentHorizontalOverflow <= 1,
      `Product category rail must stack above the table at ${viewport.width}px without page overflow`, stacked);
      if (screenshotDir && [1180, 683].includes(viewport.width)) {
        await page.screenshot({ path: path.join(screenshotDir, `stacked-${viewport.width}.png`) });
      }
    }
  } catch (error) {
    restoreError = error; restoreFailed = true; throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics, error: restoreError, failed: restoreFailed,
      close: [async () => {
await page.setViewportSize({ width: 1920, height: 1152 });
    await page.evaluate(async (snapshot) => {
      state.data.goodsCategories = snapshot.categories;
      state.goodsMaintainSelectedCategoryId = snapshot.selectedCategoryId;
      state.categoryExpandedIds = new Set(snapshot.expandedIds.map(Number));
      state.categoryTreeReady = snapshot.categoryTreeReady;
      categoryLookupCache = null;
      categoryDescendantCache = null;
      categoryGoodsCountCache = null;
      goodsMaintainCategorySelectionCache = null;
      await Promise.resolve(render());
    }, original);
    await waitForVisualIdle(page, ".page");
      }]
    });
  }
}

async function assertAiTypography(page, screenshotDir) {
  await page.setViewportSize({ width: 1920, height: 1152 });
  await page.evaluate(() => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor: 1 }));
  await openModule(page, "aiAssistant");
  const metrics = await page.evaluate(() => {
    const conversationList = document.querySelector("#aiConversationList");
    const item = document.createElement("div");
    item.className = "ai-conversation-item active";
    item.innerHTML = '<button type="button" class="ai-conversation-open"><span class="ai-conversation-title">Customer commission analysis history</span><span class="ai-conversation-time">2026/7/27</span></button>';
    conversationList.replaceChildren(item);

    const messageList = document.querySelector(".ai-message-list");
    messageList.innerHTML = '<article class="ai-message assistant"><div class="ai-message-role">AI assistant</div><div class="ai-message-body"><strong>Verified business facts</strong><p>Readable response text with amounts, dates and operational guidance.</p></div><div class="ai-message-source"><span class="ai-source-chip">Model: probe</span><span class="ai-source-chip ai-source-data">Data: commission</span></div></article>';
    const size = (selector) => Number.parseFloat(getComputedStyle(document.querySelector(selector)).fontSize);
    const shell = document.querySelector(".ai-center-shell");
    const message = document.querySelector(".ai-message-body");
    return {
      conversationTitle: size(".ai-conversation-title"),
      conversationTime: size(".ai-conversation-time"),
      retention: size(".ai-retention-note"),
      topTab: size(".ai-top-tabs button"),
      messageRole: size(".ai-message-role"),
      messageBody: size(".ai-message-body"),
      messageSource: size(".ai-message-source"),
      composer: size(".ai-composer textarea"),
      composerTools: size(".ai-composer-tools"),
      modelControl: size("#aiModelSelect .smart-select-trigger"),
      permissionControl: size("#aiDataPolicy .smart-select-trigger"),
      composerCaption: size(".ai-composer-caption"),
      shellOverflow: shell.scrollWidth - shell.clientWidth,
      messageOverflow: message.scrollWidth - message.clientWidth
    };
  });
  assert(metrics.conversationTitle >= 15 && metrics.messageBody >= 15 && metrics.composer >= 15,
    "AI primary reading text must use the enlarged body level", metrics);
  assert(metrics.topTab >= 14 && metrics.modelControl >= 12 && metrics.permissionControl >= 12,
    "AI navigation and composer controls must remain readable", metrics);
  assert(metrics.conversationTime >= 12 && metrics.retention >= 12 && metrics.messageRole >= 12
    && metrics.messageSource >= 12 && metrics.composerTools >= 12 && metrics.composerCaption >= 12,
  "AI metadata and helper text must use the enlarged caption level", metrics);
  assert(metrics.shellOverflow <= 1 && metrics.messageOverflow <= 1,
    "AI typography must not create horizontal overflow", metrics);
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "ai-typography-expanded.png") });
}

async function assertCloudInstallationIdentity(page, screenshotDir) {
  await page.setViewportSize({ width: 1600, height: 852 });
  await page.evaluate(() => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor: 1 }));
  await openModule(page, "cloudAccount");
  const localRow = page.locator(".cloud-device-row.current-installation");
  await localRow.waitFor({ timeout: 10000 });
  const identity = await page.evaluate(() => {
    const installation = state.cloud?.installation || {};
    const row = document.querySelector(".cloud-device-row.current-installation");
    const code = row?.querySelector("code");
    const copy = row?.querySelector("[data-copy-device-id]");
    return {
      installation,
      displayed: code?.textContent || "",
      title: code?.title || "",
      copyValue: copy?.dataset.copyDeviceId || "",
      copyLabel: copy?.getAttribute("aria-label") || "",
      hasIcon: Boolean(copy?.querySelector(".ui-lucide-icon")),
      currentLabel: row?.textContent?.includes("当前设备") || false,
      overflowX: row ? getComputedStyle(row).overflowX : ""
    };
  });
  assert(identity.installation.id && identity.displayed === identity.installation.id
    && identity.title === identity.installation.id && identity.copyValue === identity.installation.id,
  "Cloud authorization must show the complete local installation ID while offline", identity);
  assert(identity.copyLabel === "复制设备 ID" && identity.hasIcon && identity.currentLabel,
    "Cloud installation identity must expose an accessible icon copy control and current-device label", identity);
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "cloud-account-installation-offline.png") });
}

async function assertExpandedHelpPages(page, screenshotDir) {
  await page.setViewportSize({ width: 1920, height: 1152 });
  await openModule(page, "mobileOrder");
  const mobile = await page.evaluate(() => ({
    heading: Number.parseFloat(getComputedStyle(document.querySelector(".mobile-order-panel .data-management-header h2")).fontSize),
    body: Number.parseFloat(getComputedStyle(document.querySelector(".mobile-order-panel .data-management-header p")).fontSize),
    cardPadding: Number.parseFloat(getComputedStyle(document.querySelector(".mobile-order-card")).paddingTop),
    metric: Number.parseFloat(getComputedStyle(document.querySelector(".mobile-service-metric strong")).fontSize)
  }));
  assert(mobile.heading >= 21 && mobile.body >= 15 && mobile.cardPadding >= 18 && mobile.metric >= 22,
    "Mobile ordering help must use the enlarged desktop reading scale", mobile);
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "mobile-order-expanded.png") });

  await openModule(page, "usageGuide");
  await page.locator(".help-navigation").getByRole("button", { name: "教程首页", exact: true }).click();
  const guide = await page.evaluate(() => ({
    headerPadding: Number.parseFloat(getComputedStyle(document.querySelector(".help-header")).paddingTop),
    intro: Number.parseFloat(getComputedStyle(document.querySelector(".help-lead")).fontSize),
    rowHeight: document.querySelector(".help-category-link")?.getBoundingClientRect().height || 0,
    title: Number.parseFloat(getComputedStyle(document.querySelector(".help-page-title")).fontSize),
    topic: Number.parseFloat(getComputedStyle(document.querySelector(".help-category-link span")).fontSize),
    search: Boolean(document.querySelector('.help-search[aria-label="搜索使用教程"]'))
  }));
  assert(guide.headerPadding >= 16 && guide.intro >= 14 && guide.rowHeight >= 48 && guide.title >= 19 && guide.topic >= 14 && guide.search,
    "Usage guide must retain readable text, navigable topic rows and search", guide);
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "usage-guide-expanded.png") });
}

async function assertDisplayPreferenceControls(page, screenshotRoot) {
  await page.setViewportSize({ width: 1600, height: 852 });
  await page.evaluate(() => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor: 1 }));
  await openModule(page, "orderMoney");
  const collectionTable = await page.evaluate(() => ({
    headers: [...document.querySelectorAll("#tableHead th")].map((cell) => cell.textContent.trim()),
    rowActions: [...document.querySelectorAll("#tableBody button")].map((button) => button.textContent.trim()),
    currencyColumns: state.modules.flatMap((module) => columnsFor(module)
      .filter(([key]) => ["currency", "currencyCode"].includes(key))
      .map(([key]) => `${module.id}:${key}`))
  }));
  assert(collectionTable.headers.includes("往期欠款情况") && collectionTable.headers.includes("状态"),
    "Pending collection must keep prior arrears and order status visible in its table.", collectionTable);
  assert(!collectionTable.headers.includes("币种") && collectionTable.currencyColumns.length === 0,
    "Currency identifier columns must stay hidden across standard menu tables.", collectionTable);
  assert(!collectionTable.rowActions.includes("本单优惠"),
    "Pending collection row actions must leave discount changes to the order editor.", collectionTable);
  await page.locator("#userAccountMenuTrigger").click();
  const popover = page.locator("#userAccountPopover:not(.hidden)");
  await popover.waitFor({ state: "visible" });
  await page.locator("[data-display-preference='large']").click();
  const large = await page.evaluate(() => ({ density: document.documentElement.dataset.uiDensity, stored: localStorage.getItem("businessManagerDisplayPreferenceV1") }));
  assert(large.density === "large" && large.stored === "large", "Manual large-font preference must apply immediately and persist locally.", large);
  if (screenshotRoot) await page.screenshot({ path: path.join(screenshotRoot, "display-preference-menu.png") });
  await page.locator("[data-display-preference='auto']").click();
  const automatic = await page.evaluate(() => ({ density: document.documentElement.dataset.uiDensity, stored: localStorage.getItem("businessManagerDisplayPreferenceV1") }));
  assert(automatic.density === "comfortable" && automatic.stored === "auto", "Automatic display preference must follow the 100% Windows-scale comfortable density.", automatic);
  await closeTransientUi(page);
}

async function assertForcedColorsNavigation(page, screenshotDir) {
  let mediaError, mediaFailed = false;
  try {
    await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" });
    await page.setViewportSize({ width: 900, height: 480 });
    await openModule(page, "goodsMaintain");
    const bars = await page.locator("#sidebarToggle span").evaluateAll((nodes) => nodes.map((node) => {
      const rect = node.getBoundingClientRect();
      return { width: rect.width, height: rect.height, background: getComputedStyle(node).backgroundColor };
    }));
    assert(bars.length === 3 && bars.every((bar) => bar.width >= 15 && bar.height >= 2 && bar.background !== "rgba(0, 0, 0, 0)"),
      "Windows high-contrast mode must keep all navigation bars visible", bars);
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "forced-colors-navigation.png") });
  } catch (error) {
    mediaError = error; mediaFailed = true; throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics, error: mediaError, failed: mediaFailed,
      close: [() => page.emulateMedia({ forcedColors: "none", reducedMotion: "no-preference" })] });
  }
}

async function assertRequestedUiDetails(page, screenshotDir) {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(() => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor: 1 }));
  await page.evaluate(() => closeUserAccountMenu());
  await openModule(page, "goodsMaintain");
  await openModule(page, "usageGuide");
  const tabAlignment = await page.evaluate(() => {
    const contentCenter = (node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      return rect.top + rect.height / 2;
    };
    const tabs = [...document.querySelectorAll(".tab")].map((tab) => {
      const title = tab.querySelector(".tab-title");
      const tabRect = tab.getBoundingClientRect();
      const titleRect = title?.getBoundingClientRect();
      const titleStyle = title ? getComputedStyle(title) : null;
      return {
        text: title?.textContent?.trim() || "",
        display: titleStyle?.display || "",
        alignItems: titleStyle?.alignItems || "",
        lineHeight: titleStyle?.lineHeight || "",
        boxCenterDelta: titleRect ? Math.abs((titleRect.top + titleRect.height / 2) - (tabRect.top + tabRect.height / 2)) : 999,
        textCenterDelta: title ? Math.abs(contentCenter(title) - (tabRect.top + tabRect.height / 2)) : 999
      };
    });
    const tools = [...document.querySelectorAll(".tab-tool, .tab-overflow > summary")].map((tool) => {
      const rect = tool.getBoundingClientRect();
      const style = getComputedStyle(tool);
      return {
        text: tool.textContent.trim(),
        display: style.display,
        alignItems: style.alignItems,
        lineHeight: style.lineHeight,
        textCenterDelta: Math.abs(contentCenter(tool) - (rect.top + rect.height / 2))
      };
    });
    return { tabs, tools };
  });
  assert(tabAlignment.tabs.length >= 2
    && tabAlignment.tabs.every((item) => item.display === "flex" && item.alignItems === "center" && item.boxCenterDelta <= 1 && item.textCenterDelta <= 2.5)
    && tabAlignment.tools.length >= 2
    && tabAlignment.tools.every((item) => ["flex", "inline-flex"].includes(item.display) && item.alignItems === "center" && item.textCenterDelta <= 2.5),
  "Tab labels and tab tools must remain vertically centered", tabAlignment);
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "tab-labels-centered.png") });

  const openedCollection = await page.evaluate(() => {
    const source = state.data.orders.find((order) => Array.isArray(order.items) && order.items.length);
    if (!source) return false;
    openOrderCollectionDialog({ ...source }, { skipLiveLookup: true });
    return true;
  });
  assert(openedCollection, "Display fixture must provide an order for collection typography validation");
  await page.locator(".collection-pay-card").waitFor({ state: "visible" });
  const collectionTypography = await page.locator(".collection-pay-card").evaluate((card) => ({
    duplicatePayableRows: card.querySelectorAll(".collection-pay-row").length,
    inputSizes: [...card.querySelectorAll(".collection-pay-field input")].map((input) => parseFloat(getComputedStyle(input).fontSize)),
    arrearsSize: parseFloat(getComputedStyle(card.querySelector(".collection-arrears")).fontSize),
    arrearsAmountSize: parseFloat(getComputedStyle(card.querySelector(".collection-arrears strong")).fontSize)
  }));
  assert(collectionTypography.duplicatePayableRows === 0
    && collectionTypography.inputSizes.length >= 3
    && collectionTypography.inputSizes.every((size) => size >= 16)
    && collectionTypography.arrearsSize >= 16
    && collectionTypography.arrearsAmountSize >= 17,
  "Order collection must omit the duplicate payable row and keep enlarged input typography", collectionTypography);
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "collection-amount-typography.png") });
  await page.evaluate(() => closeModal());
  await page.locator("#modalBackdrop").waitFor({ state: "hidden" });

  const openedDebt = await page.evaluate(() => {
    const source = state.data.orders.find((order) => Array.isArray(order.items) && order.items.length);
    if (!source) return false;
    const debtOrder = {
      ...source,
      id: `display-debt-${source.id || 1}`,
      orderNo: `DISPLAY-DEBT-${source.orderNo || "1"}`,
      paidAmount: 100,
      arrearsAmount: 1000,
      collectionProcessed: true,
      collectionProcessedAt: new Date().toISOString()
    };
    openDebtRepaymentPanel([debtOrder], { skipLiveLookup: true });
    return true;
  });
  assert(openedDebt, "Display fixture must provide an order for debt typography validation");
  await page.locator(".debt-pay-card").waitFor({ state: "visible" });
  const debtTypography = await page.locator(".debt-pay-card").evaluate((card) => ({
    amountSize: parseFloat(getComputedStyle(card.querySelector(".collection-pay-row strong")).fontSize),
    inputSizes: [...card.querySelectorAll(".collection-pay-field input")].map((input) => parseFloat(getComputedStyle(input).fontSize)),
    arrearsSize: parseFloat(getComputedStyle(card.querySelector(".collection-arrears")).fontSize),
    arrearsAmountSize: parseFloat(getComputedStyle(card.querySelector(".collection-arrears strong")).fontSize)
  }));
  assert(debtTypography.amountSize >= 17
    && debtTypography.inputSizes.length >= 3
    && debtTypography.inputSizes.every((size) => size >= 16)
    && debtTypography.arrearsSize >= 16
    && debtTypography.arrearsAmountSize >= 17,
  "Debt repayment amounts and inputs must use the enlarged typography", debtTypography);
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "debt-amount-typography.png") });
  await page.evaluate(() => closeModal());
  await page.locator("#modalBackdrop").waitFor({ state: "hidden" });
}

async function assertOrderModal(page, label, screenshotDir) {
  await openModule(page, "orderMoney");
  const add = page.getByRole("button", { name: "添加订单", exact: true }).first();
  if (!(await add.isVisible().catch(() => false))) {
    const overflow = page.locator(".responsive-action-overflow");
    if (await overflow.count()) await overflow.locator("summary").click();
  }
  await page.getByRole("button", { name: "添加订单", exact: true }).first().click();
  await page.locator("#modalBackdrop:not(.hidden) .modal").waitFor({ state: "visible" });
  await waitForVisualIdle(page, "#modalBackdrop");
  const metrics = await page.evaluate(() => {
    const modal = document.querySelector("#modalBackdrop:not(.hidden) .modal");
    const body = modal?.querySelector(".modal-body");
    const head = modal?.querySelector(".modal-head")?.getBoundingClientRect();
    const foot = modal?.querySelector(".modal-foot")?.getBoundingClientRect();
    const fieldRect = (key) => {
      const field = body?.querySelector(`[data-field-key='${key}']`)?.getBoundingClientRect();
      return field ? { left: field.left, right: field.right, top: field.top, bottom: field.bottom, width: field.width, height: field.height } : null;
    };
    const fields = {
      orderNo: fieldRect("orderNo"),
      date: fieldRect("date"),
      customer: fieldRect("customer"),
      salesRep: fieldRect("salesRep"),
      remark: fieldRect("remark")
    };
    const remark = body?.querySelector(".field:has(textarea[data-key='remark'])")?.getBoundingClientRect();
    const remarkInput = body?.querySelector("textarea[data-key='remark']")?.getBoundingClientRect();
    const lineEditor = body?.querySelector(".line-editor")?.getBoundingClientRect();
    const rect = modal?.getBoundingClientRect();
    return {
      viewport: { width: innerWidth, height: innerHeight },
      modal: rect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } : null,
      bodyScrollable: body ? body.scrollHeight > body.clientHeight + 2 : false,
      headFootSeparated: Boolean(head && foot && head.bottom <= foot.top),
      remarkToLineGap: remark && lineEditor ? lineEditor.top - remark.bottom : null,
      remarkInputHeight: remarkInput?.height || 0,
      fields
    };
  });
  assert(metrics.modal && metrics.modal.left >= -1 && metrics.modal.right <= metrics.viewport.width + 1 && metrics.modal.top >= -1 && metrics.modal.bottom <= metrics.viewport.height + 1, `${label} order modal must fit inside viewport`, metrics);
  assert(metrics.headFootSeparated, `${label} order modal header and footer must not overlap`, metrics);
  assert(metrics.remarkToLineGap !== null && metrics.remarkToLineGap >= 0 && metrics.remarkToLineGap <= 24, `${label} order line editor must follow the remark field without an empty grid row`, metrics);
  assert(metrics.remarkInputHeight >= 34 && metrics.remarkInputHeight <= 48, `${label} order remark must keep a compact control height`, metrics);
  if (metrics.viewport.width >= 1100) {
    assert(Math.abs(metrics.fields.orderNo.top - metrics.fields.date.top) <= 2, `${label} order number and date must share the first row`, metrics);
    assert(Math.abs(metrics.fields.customer.top - metrics.fields.salesRep.top) <= 2
      && Math.abs(metrics.fields.customer.top - metrics.fields.remark.top) <= 2,
    `${label} customer, sales representative and remark must share the compact second row`, metrics);
    assert(metrics.fields.remark.left >= metrics.fields.salesRep.right - 2, `${label} order remark must appear after the sales representative`, metrics);
  }
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "order-modal.png") });
  await page.locator("#modalClose").click();
}

async function assertGoodsTypeOverflowScroll(page, screenshotRoot) {
  const original = await page.evaluate(() => ({
    categories: clone(state.data.goodsCategories || []),
    expandedIds: [...(state.categoryExpandedIds || [])],
    activeModuleId: state.activeModuleId
  }));
  let restoreError, restoreFailed = false;
  try {
    await page.evaluate(() => {
      state.data.goodsCategories = Array.from({ length: 120 }, (_, index) => ({
        id: 10000 + index,
        parentId: 0,
        name: `DISPLAY CATEGORY ${String(index + 1).padStart(3, "0")}`,
        priority: index + 1
      }));
      state.categoryExpandedIds = new Set();
      normalizeData();
      setActive("goodsType");
    });
    await page.waitForFunction(() => state.activeModuleId === "goodsType" && document.querySelectorAll("tbody .category-row").length === 120);

    for (const viewport of GOODS_TYPE_SCROLL_VIEWPORTS) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.evaluate((scaleFactor) => {
        applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor });
        const scroller = document.querySelector(".table-wrap.goods-type-table .table-scroll");
        if (scroller) {
          scroller.scrollTop = 0;
          scroller.scrollLeft = 0;
        }
      }, viewport.scaleFactor || 1);
      await waitForVisualIdle(page, ".page");
      const scroller = page.locator(".table-wrap.goods-type-table .table-scroll");
      const before = await scroller.evaluate((node) => ({
        clientHeight: node.clientHeight,
        scrollHeight: node.scrollHeight,
        scrollTop: node.scrollTop,
        rowCount: node.querySelectorAll("tbody .category-row").length
      }));
      assert(before.rowCount === 120, `${viewport.label} goods type fixture must render every category`, before);
      assert(before.scrollHeight > before.clientHeight + 2, `${viewport.label} goods type table must create a bounded vertical scroll range`, before);

      const box = await scroller.boundingBox();
      assert(box && box.width > 0 && box.height > 0, `${viewport.label} goods type scroll area must remain visible`, box);
      await page.mouse.move(box.x + Math.min(box.width / 2, 400), box.y + Math.min(box.height / 2, 240));
      await page.mouse.wheel(0, 100000);
      await page.waitForFunction(() => {
        const node = document.querySelector(".table-wrap.goods-type-table .table-scroll");
        return Boolean(node && node.scrollTop > 0);
      });

      const after = await page.evaluate(() => {
        const node = document.querySelector(".table-wrap.goods-type-table .table-scroll");
        const rows = [...document.querySelectorAll("tbody .category-row")];
        const last = rows.at(-1);
        const header = document.querySelector(".table-wrap.goods-type-table thead th");
        const nodeRect = node?.getBoundingClientRect();
        const lastRect = last?.getBoundingClientRect();
        const headerRect = header?.getBoundingClientRect();
        return {
          scrollTop: node?.scrollTop || 0,
          maxScrollTop: node ? node.scrollHeight - node.clientHeight : 0,
          lastLabel: last?.querySelector(".category-name")?.textContent || "",
          lastFullyVisible: Boolean(nodeRect && lastRect && lastRect.top >= nodeRect.top - 1 && lastRect.bottom <= nodeRect.bottom + 1),
          headerPinned: Boolean(nodeRect && headerRect && Math.abs(headerRect.top - nodeRect.top) <= 2),
          pageScrollTop: document.querySelector(".page")?.scrollTop || 0,
          documentHorizontalOverflow: document.documentElement.scrollWidth > innerWidth + 1
        };
      });
      assert(after.scrollTop > 0 && after.scrollTop >= after.maxScrollTop - 2, `${viewport.label} mouse wheel must reach the end of the goods type list`, after);
      assert(after.lastFullyVisible && after.lastLabel === "DISPLAY CATEGORY 120", `${viewport.label} final goods type row must be fully reachable`, after);
      assert(after.headerPinned, `${viewport.label} goods type header must remain pinned while scrolling`, after);
      assert(after.pageScrollTop === 0, `${viewport.label} goods type scrolling must stay inside the table`, after);
      assert(!after.documentHorizontalOverflow, `${viewport.label} goods type page must not overflow the application viewport`, after);
      if (screenshotRoot && SCREENSHOT_VIEWPORTS.has(viewport.label)) {
        const screenshotDir = path.join(screenshotRoot, viewport.label);
        fs.mkdirSync(screenshotDir, { recursive: true });
        await page.screenshot({ path: path.join(screenshotDir, "goodsType-overflow-end.png") });
      }
    }
  } catch (error) {
    restoreError = error; restoreFailed = true; throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics, error: restoreError, failed: restoreFailed,
      close: [async () => {
await page.evaluate((saved) => {
      state.data.goodsCategories = saved.categories;
      state.categoryExpandedIds = new Set(saved.expandedIds || []);
      normalizeData();
      setActive(saved.activeModuleId || "orderMoney");
    }, original);
      }]
    });
  }
}

async function assertLegacyLaptopLayouts(page, screenshotRoot) {
  const targetViewports = [
    { label: "1360x768", width: 1360, height: 720 },
    { label: "1366x768", width: 1366, height: 720 }
  ];
  const screenshotDir = screenshotRoot ? path.join(screenshotRoot, "legacy-laptop") : "";
  if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });

  for (const viewport of targetViewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.evaluate(() => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor: 1 }));

    await openModule(page, "sampleRegister");
    await waitForVisualIdle(page, ".sample-register-filters");
    const sampleLayout = await page.evaluate(() => {
      const filters = document.querySelector(".sample-register-filters");
      const actionHost = filters?.querySelector(":scope > .sample-filter-actions");
      const dateRange = filters?.querySelector(":scope > .sample-date-range");
      const filterRect = filters?.getBoundingClientRect();
      const actionRect = actionHost?.getBoundingClientRect();
      const dateRect = dateRange?.getBoundingClientRect();
      const buttons = [...(actionHost?.querySelectorAll("button") || [])].map((button) => {
        const rect = button.getBoundingClientRect();
        return { label: button.textContent.trim(), left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
      });
      return {
        viewport: { width: innerWidth, height: innerHeight },
        documentOverflow: document.documentElement.scrollWidth - innerWidth,
        filterOverflow: filters ? filters.scrollWidth - filters.clientWidth : null,
        filterFlexWrap: filters ? getComputedStyle(filters).flexWrap : "",
        filterOverflowX: filters ? getComputedStyle(filters).overflowX : "",
        actionDisplay: actionHost ? getComputedStyle(actionHost).display : "",
        filterRect: filterRect ? { left: filterRect.left, right: filterRect.right, top: filterRect.top, bottom: filterRect.bottom } : null,
        actionRect: actionRect ? { left: actionRect.left, right: actionRect.right, top: actionRect.top, bottom: actionRect.bottom } : null,
        dateRect: dateRect ? { left: dateRect.left, right: dateRect.right, top: dateRect.top, bottom: dateRect.bottom } : null,
        buttons
      };
    });
    assert(sampleLayout.documentOverflow <= 1 && Number(sampleLayout.filterOverflow || 0) <= 1,
      `${viewport.label} sample filters must not require horizontal scrolling`, sampleLayout);
    assert(sampleLayout.filterFlexWrap === "wrap" && sampleLayout.filterOverflowX === "visible" && sampleLayout.actionDisplay === "flex",
      `${viewport.label} sample filters must use the dedicated two-row laptop layout`, sampleLayout);
    assert(sampleLayout.actionRect && sampleLayout.dateRect && sampleLayout.actionRect.top > sampleLayout.dateRect.top + 8,
      `${viewport.label} sample query actions must move to a visible second row`, sampleLayout);
    assert(sampleLayout.buttons.map((item) => item.label).join("|") === "查询|重置"
      && sampleLayout.buttons.every((item) => item.left >= sampleLayout.filterRect.left - 1 && item.right <= sampleLayout.filterRect.right + 1),
    `${viewport.label} sample query and reset controls must both remain visible`, sampleLayout);
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `${viewport.label}-sampleRegister.png`) });

    await openModule(page, "goodsMaintain");
    await waitForVisualIdle(page, ".page.goods-maintain-page");
    const goodsLayout = await page.evaluate(() => {
      const actions = document.querySelector(".page.goods-maintain-page > .actions");
      const filters = document.querySelector(".page.goods-maintain-page > .filters");
      const overflow = actions?.querySelector(":scope > .responsive-action-overflow");
      const summary = overflow?.querySelector(":scope > summary");
      const actionRect = actions?.getBoundingClientRect();
      const filterRect = filters?.getBoundingClientRect();
      return {
        documentOverflow: document.documentElement.scrollWidth - innerWidth,
        actionOverflow: actions ? actions.scrollWidth - actions.clientWidth : null,
        actionRect: actionRect ? { left: actionRect.left, right: actionRect.right, top: actionRect.top, bottom: actionRect.bottom } : null,
        filterRect: filterRect ? { left: filterRect.left, right: filterRect.right, top: filterRect.top, bottom: filterRect.bottom } : null,
        directLabels: [...(actions?.querySelectorAll(":scope > button") || [])].map((button) => button.textContent.trim()),
        summary: summary?.textContent.trim() || "",
        menuLabels: [...(overflow?.querySelectorAll(":scope > .responsive-action-menu > button") || [])].map((button) => button.textContent.trim()),
        modeFonts: [...document.querySelectorAll(".goods-maintain-radio")].map((node) => Number.parseFloat(getComputedStyle(node).fontSize) || 0)
      };
    });
    assert(goodsLayout.documentOverflow <= 1 && Number(goodsLayout.actionOverflow || 0) <= 1,
      `${viewport.label} goods maintenance actions must not require horizontal scrolling`, goodsLayout);
    assert(goodsLayout.filterRect && goodsLayout.actionRect && goodsLayout.filterRect.bottom <= goodsLayout.actionRect.top + 1,
      `${viewport.label} goods maintenance modes and actions must use separate rows without overlap`, goodsLayout);
    assert(goodsLayout.summary === "更多批量操作 (5)"
      && goodsLayout.directLabels.length === 2
      && goodsLayout.directLabels.includes("添加商品")
      && goodsLayout.directLabels.includes("批量设置商品价格"),
    `${viewport.label} goods maintenance must keep the primary actions visible`, goodsLayout);
    assert(goodsLayout.menuLabels.length === 5 && goodsLayout.menuLabels.includes("同步商品排序")
      && goodsLayout.modeFonts.length === 2 && goodsLayout.modeFonts.every((size) => size >= 13.99),
    `${viewport.label} low-frequency goods actions and mode labels must stay readable`, goodsLayout);
    const overflowSummary = page.locator(".page.goods-maintain-page > .actions > .responsive-action-overflow > summary");
    await overflowSummary.click();
    await waitForVisualIdle(page, ".responsive-action-menu");
    const menuLayout = await page.evaluate(() => {
      const overflow = document.querySelector(".page.goods-maintain-page > .actions > .responsive-action-overflow");
      const menu = overflow?.querySelector(":scope > .responsive-action-menu");
      const rect = menu?.getBoundingClientRect();
      const sync = [...(menu?.querySelectorAll("button") || [])].find((button) => button.textContent.trim() === "同步商品排序");
      const syncRect = sync?.getBoundingClientRect();
      return {
        open: Boolean(overflow?.open),
        menu: rect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } : null,
        sync: syncRect ? { left: syncRect.left, right: syncRect.right, top: syncRect.top, bottom: syncRect.bottom } : null,
        viewport: { width: innerWidth, height: innerHeight }
      };
    });
    assert(menuLayout.open && menuLayout.menu && menuLayout.sync
      && menuLayout.menu.left >= -1 && menuLayout.menu.right <= menuLayout.viewport.width + 1
      && menuLayout.menu.top >= -1 && menuLayout.menu.bottom <= menuLayout.viewport.height + 1
      && menuLayout.sync.top >= menuLayout.menu.top - 1 && menuLayout.sync.bottom <= menuLayout.menu.bottom + 1,
    `${viewport.label} more batch actions menu must open fully inside the viewport`, menuLayout);
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `${viewport.label}-goodsMaintain.png`) });
    await overflowSummary.click();

    await openModule(page, "customerAccounts");
    const accountModeLayout = await page.evaluate(() => ({
      documentOverflow: document.documentElement.scrollWidth - innerWidth,
      labels: [...document.querySelectorAll(".customer-account-controls .inline-radio")].map((node) => ({
        label: node.textContent.trim(),
        fontSize: Number.parseFloat(getComputedStyle(node).fontSize) || 0
      }))
    }));
    assert(accountModeLayout.documentOverflow <= 1
      && accountModeLayout.labels.map((item) => item.label).join("|") === "按月|按天"
      && accountModeLayout.labels.every((item) => item.fontSize >= 13.99),
    `${viewport.label} customer account period modes must remain readable`, accountModeLayout);
  }

  for (const viewport of [
    { label: "1280x720-control", width: 1280, height: 672 },
    { label: "1600x900-control", width: 1600, height: 852 }
  ]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.evaluate(() => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor: 1 }));
    await openModule(page, "sampleRegister");
    const sampleControl = await page.evaluate(() => {
      const filters = document.querySelector(".sample-register-filters");
      const actionHost = filters?.querySelector(":scope > .sample-filter-actions");
      return {
        flexWrap: filters ? getComputedStyle(filters).flexWrap : "",
        actionDisplay: actionHost ? getComputedStyle(actionHost).display : ""
      };
    });
    assert(sampleControl.flexWrap === "nowrap" && sampleControl.actionDisplay === "contents",
      `${viewport.label} must retain the existing sample filter layout`, sampleControl);

    await openModule(page, "goodsMaintain");
    const goodsControl = await page.evaluate(() => {
      const actions = document.querySelector(".page.goods-maintain-page > .actions");
      const summary = actions?.querySelector(":scope > .responsive-action-overflow > summary");
      return {
        summary: summary?.textContent.trim() || "",
        directCount: actions?.querySelectorAll(":scope > button").length || 0
      };
    });
    assert(!goodsControl.summary.startsWith("更多批量操作"),
      `${viewport.label} must not receive the 1360/1366-specific goods action treatment`, goodsControl);
    if (viewport.width >= 1600) {
      assert(!goodsControl.summary && goodsControl.directCount === 7,
        `${viewport.label} comfortable desktop actions must remain unchanged`, goodsControl);
    }
  }
}

(async () => {
  removeDir(testUserData);
  removeDir(testChromeUserData);
  if (screenshotRoot) {
    fs.rmSync(screenshotRoot, { recursive: true, force: true });
    fs.mkdirSync(screenshotRoot, { recursive: true });
  } else {
    fs.rmSync(failureScreenshotPath, { force: true });
  }
  let app;
  let mainProcess;
  let primaryError, primaryFailed = false;
  const results = [];
  let page = null;
  try {
    app = await electron.launch({
      executablePath: electronPath,
      args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${testChromeUserData}`, cwd],
      cwd,
      env: {
        ...process.env,
        BUSINESS_MANAGER_USER_DATA: testUserData,
        BUSINESS_MANAGER_DISABLE_GPU: "1",
        BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1",
        BUSINESS_MANAGER_FORCE_ONBOARDING: "1"
      }
    });
    mainProcess = app.process();
    page = await app.firstWindow();
    page.setDefaultTimeout(20000);
    const consoleErrors = [];
    page.on("pageerror", (error) => consoleErrors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    await page.setViewportSize({ width: 1280, height: 720 });
    await completeOnboarding(page);
    await restoreSampleData(page);

    const pageIdentity = await page.evaluate(() => ({
      title: document.title,
      meaningfulText: document.body?.innerText?.trim().length || 0,
      frameworkOverlay: Boolean(document.querySelector("nextjs-portal, vite-error-overlay, #webpack-dev-server-client-overlay"))
    }));
    assert(pageIdentity.title && pageIdentity.meaningfulText > 100, "Electron renderer must show the intended application page", pageIdentity);
    assert(!pageIdentity.frameworkOverlay, "Electron renderer must not show a framework error overlay", pageIdentity);

    const renderingStyles = await page.evaluate(async () => {
      const metrics = await window.desktopAPI.getDisplayMetrics(), original = state.displayMetrics;
      const probe = document.createElement('div'); probe.className = 'smart-select-panel hidden'; document.body.append(probe);
      const read = () => ({profile:document.documentElement.dataset.renderingProfile,filters:[...document.querySelectorAll('.mobile-island,.mobile-history-button,.user-account-popover,.print-preview-backdrop,.smart-select-panel')].map(node=>({className:String(node.className),filter:getComputedStyle(node).backdropFilter}))});
      try {
        const initial = read(); applyDisplayAdaptation({...metrics,softwareRendering:false}); const hardware = read();
        applyDisplayAdaptation({scaleFactor:metrics.scaleFactor}); const geometryOnly = read();
        applyDisplayAdaptation({...metrics,softwareRendering:true}); const software = read();
        return {nativeSoftware:metrics.softwareRendering,initial,hardware,geometryOnly,software};
      } finally {probe.remove(); applyDisplayAdaptation(original);}
    });
    assert(renderingStyles.nativeSoftware === true && renderingStyles.initial.profile === 'software', 'Native software rendering must reach the renderer before interaction', renderingStyles);
    assert(renderingStyles.initial.filters.every(row=>row.filter==='none') && renderingStyles.software.filters.every(row=>row.filter==='none'), 'Software overlays must avoid backdrop sampling', renderingStyles);
    assert(renderingStyles.hardware.profile === 'default' && renderingStyles.hardware.filters.some(row=>row.filter!=='none') && renderingStyles.geometryOnly.profile === 'default', 'Hardware styles and geometry-only updates must preserve their configured mode', renderingStyles);

    assert(ACTIVE_MATRIX.length > 0, "Display matrix filter must match a configured viewport.", { matrixFilter });
    for (const viewport of ACTIVE_MATRIX) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.evaluate((scaleFactor) => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor }), viewport.scaleFactor || 1);
      await waitForVisualIdle(page, "body");
      const screenshotDir = screenshotRoot && SCREENSHOT_VIEWPORTS.has(viewport.label) ? path.join(screenshotRoot, viewport.label) : "";
      if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });
      const modules = SCREENSHOT_VIEWPORTS.has(viewport.label)
        ? SCREENSHOT_MODULES
        : EDGE_VIEWPORTS.has(viewport.label) ? EDGE_MODULES : CORE_MODULES;
      for (const moduleId of modules) {
        console.log(`[display] ${viewport.label} ${moduleId}`);
        await openModule(page, moduleId);
        const metrics = await layoutMetrics(page);
        assertLayout(viewport.label, moduleId, metrics);
        results.push({ viewport: viewport.label, moduleId, metrics });
        if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `${moduleId}.png`) });
      }
      if (ORDER_MODAL_VIEWPORTS.has(viewport.label)) {
        await assertOrderModal(page, viewport.label, screenshotDir);
      }
      if (INTERACTION_VIEWPORTS.has(viewport.label)) {
        await assertCompactInteractions(page, viewport, screenshotDir);
      }
    }

    await assertLegacyLaptopLayouts(page, screenshotRoot);
    await assertDesktopTableColumnAlignment(page, screenshotRoot);
    await assertFinanceModuleDisplay(page, screenshotRoot);
    await assertSequenceAlignmentAcrossScopes(page, screenshotRoot);
    await assertRequestedTableLayouts(page, screenshotRoot);
    await assertGoodsMaintainAdaptiveCategoryWidth(page, screenshotRoot);
    await assertCloudInstallationIdentity(page, screenshotRoot);
    await assertAiTypography(page, screenshotRoot);
    await assertExpandedHelpPages(page, screenshotRoot);
    await assertBusinessMessageHistoryLayout(page, screenshotRoot);
    await assertDisplayPreferenceControls(page, screenshotRoot);
    await assertForcedColorsNavigation(page, screenshotRoot);
    await assertRequestedUiDetails(page, screenshotRoot);
    await assertGoodsTypeOverflowScroll(page, screenshotRoot);
    assert(consoleErrors.length === 0, "Display matrix must not produce renderer errors", consoleErrors);
    if (screenshotRoot) fs.writeFileSync(path.join(screenshotRoot, "summary.json"), JSON.stringify(results, null, 2));
  } catch (error) {
    primaryError = error; primaryFailed = true;
    try {
      fs.mkdirSync(path.dirname(failureScreenshotPath), { recursive: true });
      await page?.screenshot({ path: failureScreenshotPath });
      error.message = `${error.message}; diagnostic screenshot: ${failureScreenshotPath}`;
    } catch (_screenshotError) {}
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
      cleanup: () => { removeDir(testUserData); removeDir(testChromeUserData); }
    });
  }
})().then(() => {
  console.log(`DISPLAY_MATRIX_TEST_PASS${screenshotRoot ? ` ${screenshotRoot}` : ""}`);
}).catch((error) => {
  console.error(error);
  for (const closeError of resourceDiagnostics.closeErrors || error?.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || error?.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exit(1);
});
