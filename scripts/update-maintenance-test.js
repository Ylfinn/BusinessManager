const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { uniqueTestDir, removeDir } = require("./test-paths");

function requireFromVendor(name) {
  try { return require(name); }
  catch (_error) { return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name)); }
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const root = path.resolve(__dirname, "..");
const dataRoot = uniqueTestDir("test-update-maintenance-data");
const chromeRoot = uniqueTestDir("test-update-maintenance-chrome");
const corruptRoot = uniqueTestDir("test-update-maintenance-corrupt-data");
const corruptChromeRoot = uniqueTestDir("test-update-maintenance-corrupt-chrome");
const screenshotRoot = uniqueTestDir("test-update-maintenance-screenshots");

async function launchMaintenance(userData, chromeData, attemptId) {
  const errors = [];
  const app = await electron.launch({
    executablePath: electronPath,
    args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${chromeData}`, root, "--maintenance", attemptId],
    cwd: root,
    env: { ...process.env, BUSINESS_MANAGER_USER_DATA: userData, BUSINESS_MANAGER_DISABLE_GPU: "1" }
  });
  const page = await app.firstWindow();
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  page.on("pageerror", (error) => errors.push(error.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(760, 560));
  await page.waitForFunction(() => document.querySelector("#classification")?.textContent !== "检查中", null, { timeout: 30_000 });
  const windowState = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    return win ? { visible: win.isVisible(), focused: win.isFocused(), minimized: win.isMinimized() } : null;
  });
  assert.equal(windowState?.visible, true, "Maintenance mode must reveal a visible window.");
  assert.equal(windowState?.minimized, false, "Maintenance mode must not remain minimized.");
  return { app, page, errors };
}

async function main() {
  for (const directory of [dataRoot, chromeRoot, corruptRoot, corruptChromeRoot, screenshotRoot]) removeDir(directory);
  fs.mkdirSync(screenshotRoot, { recursive: true });
  const probe = spawnSync(electronPath, [root], {
    cwd: root,
    env: {
      ...process.env,
      BUSINESS_MANAGER_PACKAGE_PROBE: "1",
      BUSINESS_MANAGER_USER_DATA: dataRoot,
      BUSINESS_MANAGER_DISABLE_GPU: "1"
    },
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000
  });
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);

  const healthy = await launchMaintenance(dataRoot, chromeRoot, "maintenance-healthy");
  try {
    const status = await healthy.page.evaluate(() => window.maintenanceAPI.bootstrap());
    assert.equal(status.nextAction, "ready", JSON.stringify(status));
    assert.equal(status.health?.ok, true, JSON.stringify(status.health));
    assert.equal(await healthy.page.locator("#continue").isEnabled(), true, "Healthy maintenance must allow continuing the candidate.");
    const layout = await healthy.page.evaluate(() => ({
      width: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
      footerBottom: document.querySelector("footer").getBoundingClientRect().bottom,
      viewportHeight: innerHeight,
      summaryCount: document.querySelectorAll(".summary > div").length
    }));
    assert(layout.scrollWidth <= layout.width && layout.footerBottom <= layout.viewportHeight + 1, JSON.stringify(layout));
    assert.equal(layout.summaryCount, 4);
    const screenshot = path.join(screenshotRoot, "maintenance-healthy.png");
    await healthy.page.screenshot({ path: screenshot, fullPage: true });
    assert(fs.statSync(screenshot).size > 10_000, "Maintenance screenshot should be nonblank.");
    assert.deepEqual(healthy.errors, [], `Maintenance console errors: ${healthy.errors.join("; ")}`);
  } finally {
    await healthy.app.close().catch(() => {});
  }

  fs.mkdirSync(corruptRoot, { recursive: true });
  fs.writeFileSync(path.join(corruptRoot, "business-manager.sqlite"), "corrupt", "utf8");
  const corrupt = await launchMaintenance(corruptRoot, corruptChromeRoot, "maintenance-corrupt");
  try {
    const status = await corrupt.page.evaluate(() => window.maintenanceAPI.bootstrap());
    assert.equal(status.nextAction, "recovery-required", JSON.stringify(status));
    assert.equal(await corrupt.page.locator("#continue").isDisabled(), true, "Corrupt data must never allow continuing the candidate.");
    assert.equal(await corrupt.page.locator("#export-recovery").isEnabled(), true, "Recovery export must remain available for corrupt data.");
    assert((await corrupt.page.locator("#notice").innerText()).includes("恢复包"));
    assert.deepEqual(corrupt.errors, [], `Corrupt maintenance console errors: ${corrupt.errors.join("; ")}`);
  } finally {
    await corrupt.app.close().catch(() => {});
  }

  console.log("UPDATE_MAINTENANCE_TEST_PASS");
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
}).finally(() => {
  for (const directory of [dataRoot, chromeRoot, corruptRoot, corruptChromeRoot, screenshotRoot]) removeDir(directory);
});
