const fs = require("fs");
const path = require("path");
const sampleFixture = require("../src/shared/seed-data");
const { uniqueTestDir, removeDir } = require("./test-paths");

function requireFromVendor(name) {
  try { return require(name); } catch (_error) { return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name)); }
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const cwd = path.resolve(__dirname, "..");
const testUserData = uniqueTestDir("test-user-data-site-media");
const testChromeUserData = uniqueTestDir("test-user-data-site-media-chrome");
const outputDir = path.join(cwd, "cloud", "site", "public", "media");

async function acceptAppDialog(page) {
  const dialog = page.locator("#appDialogBackdrop:not(.hidden)");
  if (await dialog.count() && await dialog.isVisible().catch(() => false)) await page.locator("#appDialogOk").click();
}

async function completeOnboarding(page) {
  await page.locator("#loginUsername").fill("admin");
  await page.locator("#loginPassword").fill("admin123");
  await page.locator("#loginForm button[type='submit']").click();
  await page.locator("#onboardingOverlay").waitFor({ state: "visible" });
  await page.locator("[data-onboarding-mode='new']").click();
  await page.waitForTimeout(80);
  await acceptAppDialog(page);
  await page.locator("#onboardingCompanyForm").waitFor({ state: "visible" });
  await page.locator("#onboardingCompanyName").fill("演示经营公司");
  await page.locator("#onboardingCurrency").selectOption("NGN");
  await page.locator("#onboardingTimeZone").selectOption("Africa/Lagos");
  await page.locator("#onboardingCompanyForm button[type='submit']").click();
  await page.getByRole("button", { name: "确认并立即启用", exact: true }).click();
  await page.locator("#appDialogOk").click();
  await page.locator("#modalBackdrop.hidden").waitFor({ state: "attached" });
  await page.locator("#appDialogOk").click();
  await page.locator("#onboardingOverlay").waitFor({ state: "detached" });
}

async function restoreDemoData(page) {
  await page.evaluate(async (sample) => {
    const current = await window.desktopAPI.getAppState();
    const fixture = clone(sample);
    fixture.configs = clone(current.configs || fixture.configs);
    const customer = fixture.customers[0];
    const salesRep = fixture.salesReps[0];
    if (customer) {
      customer.name = "演示客户";
      customer.phone = "";
      customer.address = "演示门店";
      customer.salesRep = "演示业务员";
    }
    if (salesRep) salesRep.name = "演示业务员";
    fixture.orders.forEach((order) => {
      order.customer = "演示客户";
      order.salesRep = "演示业务员";
    });
    const sourceOrder = fixture.orders[0];
    if (sourceOrder) {
      fixture.orders.push({
        ...clone(sourceOrder),
        id: 2,
        orderNo: "SO-DEMO-00002",
        date: "2026-07-28 10:30:00",
        quantity: 2,
        orderAmount: 36000,
        payableAmount: 36000,
        paidAmount: 0,
        arrearsAmount: 36000,
        collectionProcessed: false,
        collectionProcessedAt: "",
        status: "待付款",
        items: sourceOrder.items.map((item) => ({ ...clone(item), quantity: 2, amount: 36000 }))
      });
    }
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
  await page.waitForTimeout(300);
}

async function openModule(page, moduleId) {
  await page.evaluate((id) => setActive(id), moduleId);
  await page.waitForFunction((id) => {
    const pageNode = document.querySelector(".page");
    return state.activeModuleId === id
      && pageNode
      && !pageNode.classList.contains("page-transition-pending")
      && pageNode.getAttribute("aria-busy") !== "true";
  }, moduleId);
  await page.waitForTimeout(260);
}

(async () => {
  removeDir(testUserData);
  removeDir(testChromeUserData);
  fs.mkdirSync(outputDir, { recursive: true });
  const app = await electron.launch({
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

  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(20000);
    await page.setViewportSize({ width: 1920, height: 1152 });
    await completeOnboarding(page);
    await restoreDemoData(page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate(() => {
      const island = document.querySelector(".mobile-island-zone");
      if (island) island.remove();
    });
    await page.evaluate(() => applyDisplayAdaptation({ ...(state.displayMetrics || {}), scaleFactor: 1 }));

    for (const [moduleId, filename] of [
      ["orderMoney", "order-money.png"],
      ["goodsMaintain", "goods-maintain.png"],
      ["inventoryMaintain", "inventory-maintain.png"],
      ["commissionStats", "commission-stats.png"]
    ]) {
      await openModule(page, moduleId);
      await page.screenshot({ path: path.join(outputDir, filename) });
      console.log(`[site-media] ${filename}`);
    }
    console.log(`SITE_MEDIA_GENERATED ${outputDir}`);
  } finally {
    await app.close().catch(() => {});
    removeDir(testUserData);
    removeDir(testChromeUserData);
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
