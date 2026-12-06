const resourceDiagnostics = {};
const path = require("path");
const { uniqueTestDir, removeDir, finalizeTestResources, closeTestApplication } = require("./test-paths");

function requireFromVendor(name) {
  try { return require(name); } catch (_error) {
    return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name));
  }
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const cwd = process.cwd();
const testUserData = uniqueTestDir("test-user-data-accessibility");
const testChromeData = uniqueTestDir("test-user-data-accessibility-chrome");
removeDir(testUserData);
removeDir(testChromeData);

async function waitForModalReady(page) {
  await page.waitForFunction(() => {
    const backdrop = document.querySelector("#modalBackdrop");
    if (!backdrop || backdrop.classList.contains("hidden") || backdrop.classList.contains("motion-layer-pending")) return false;
    const runningAnimations = backdrop.getAnimations?.({ subtree: true }).some((animation) => animation.playState === "running");
    return !runningAnimations && getComputedStyle(backdrop).pointerEvents !== "none";
  }, null, { timeout: 15000 });
}

async function assertKeyboardCustomerDialog(page) {
  await page.evaluate(() => setActive("customerManage"));
  const addButton = page.locator(".customer-manage-list-head button");
  await addButton.waitFor({ state: "visible", timeout: 10000 });

  await addButton.focus();
  // A busy/background frame can arrive after both historical focus timers.
  // Focus must follow the dialog becoming visible, not a fixed elapsed delay.
  await page.evaluate(()=>{
    const original=window.requestAnimationFrame.bind(window);
    window.__restoreDialogFrame=()=>{window.requestAnimationFrame=original;delete window.__restoreDialogFrame;};
    window.requestAnimationFrame=callback=>window.setTimeout(()=>original(callback),350);
  });
  await page.keyboard.press("Enter");
  await waitForModalReady(page);
  await page.evaluate(()=>window.__restoreDialogFrame?.());
  const nameInput = page.locator("#modalBody input[data-key='name']");
  await page.waitForFunction(() => document.activeElement?.dataset?.key === "name", null, { timeout: 15000 });
  const initialFocus = await page.evaluate(() => ({
    id: document.activeElement?.id || "",
    tag: document.activeElement?.tagName || "",
    key: document.activeElement?.dataset?.key || "",
    className: String(document.activeElement?.className || ""),
    modalOpen: Boolean(state.modal),
    firstEditableKey: document.querySelector("#modalBody input:not([type='checkbox']):not([type='hidden']), #modalBody textarea")?.dataset?.key || "",
    lastEditableKey: lastModalEditable?.dataset?.key || ""
  }));
  if (initialFocus.key !== "name") {
    throw new Error(`Opening the customer dialog must focus the first editable field, got ${JSON.stringify(initialFocus)}`);
  }
  await nameInput.pressSequentially(`Keyboard Customer ${Date.now()}`);

  const salesRep = page.locator("#modalBody [data-field-key='salesRep'] .smart-select-trigger");
  await salesRep.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  const selectedSalesRep = await page.locator("#modalBody [data-field-key='salesRep'] select[data-key='salesRep']").inputValue();
  if (!selectedSalesRep) throw new Error("Customer sales representative must be selectable with the keyboard.");

  await page.locator("#modalSave").focus();
  await page.keyboard.press("Enter");
  await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });

  const refreshedAddButton = page.locator(".customer-manage-list-head button");
  await refreshedAddButton.focus();
  await page.keyboard.press("Enter");
  await waitForModalReady(page);

  await page.locator("#modalClose").focus();
  await page.keyboard.press("Shift+Tab");
  if (!(await page.locator("#modalSave").evaluate((node) => document.activeElement === node))) {
    throw new Error("Shift+Tab from the first dialog control must wrap to the last control.");
  }
  await page.keyboard.press("Tab");
  if (!(await page.locator("#modalClose").evaluate((node) => document.activeElement === node))) {
    throw new Error("Tab from the last dialog control must wrap to the first control.");
  }
  await page.keyboard.press("Escape");
  await page.locator("#modalBackdrop").waitFor({ state: "hidden" });
  if (!(await refreshedAddButton.evaluate((node) => document.activeElement === node))) {
    throw new Error("Closing the dialog with Escape must restore focus to its trigger.");
  }

  await page.keyboard.press("Enter");
  await waitForModalReady(page);
  await page.locator("#modalCancel").focus();
  await page.keyboard.press("Enter");
  await page.locator("#modalBackdrop").waitFor({ state: "hidden" });
  if (!(await refreshedAddButton.evaluate((node) => document.activeElement === node))) {
    throw new Error("Canceling the dialog with the keyboard must restore focus to its trigger.");
  }
}

(async () => {
  let app;  let primaryError = null, primaryFailed = false, successArgs = null;
  try {
    app = await electron.launch({
      executablePath: electronPath,
      args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${testChromeData}`, cwd],
      cwd,
      env: { ...process.env, BUSINESS_MANAGER_USER_DATA: testUserData, BUSINESS_MANAGER_DISABLE_GPU: "1", BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1" }
    });
  
    const page = await app.firstWindow();
    await page.locator("#loginUsername").fill("admin");
    await page.locator("#loginPassword").fill("admin123");
    await page.locator("#loginForm button[type='submit']").click();
    await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 10000 });
    const modules = await page.evaluate(() => allowedModules().map(({ id, title }) => ({ id, title })));
    const failures = [];
    for (const mod of modules) {
      await page.evaluate((id) => setActive(id), mod.id);
      await page.waitForTimeout(350);
      const controls = await page.evaluate(() => {
        const visible = (node) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
        };
        const named = (node) => {
          if (node.closest("label")) return true;
          if (node.getAttribute("aria-label") || node.getAttribute("aria-labelledby")) return true;
          if (node.id && document.querySelector(`label[for="${CSS.escape(node.id)}"]`)) return true;
          return node.tagName === "BUTTON" && Boolean(String(node.textContent || "").trim() || node.title);
        };
        return [...document.querySelectorAll(".page input:not([type=hidden]), .page select, .page textarea, .page button")]
          .filter((node) => node.getAttribute("aria-hidden") !== "true" && visible(node) && !named(node))
          .map((node) => ({ tag: node.tagName.toLowerCase(), type: node.type || "", id: node.id || "", className: String(node.className || ""), placeholder: node.placeholder || "" }));
      });
      if (controls.length) failures.push({ ...mod, controls });
    }
    if (failures.length) throw new Error(`Visible controls must have accessible names:\n${JSON.stringify(failures, null, 2)}`);
    await assertKeyboardCustomerDialog(page);
    successArgs = [`ACCESSIBILITY_TEST_PASS (${modules.length} root pages + keyboard dialog flow)`];
  } catch (error) {
    primaryError = error; primaryFailed = true;
    throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics,
      error: primaryError, failed: primaryFailed, close: [() => app ? closeTestApplication(app) : undefined],
      cleanup: () => { removeDir(testUserData); removeDir(testChromeData); }
    });
    if (successArgs) console.log(...successArgs);
  }
})().catch((error) => {
  console.error(error?.stack || error);
  for (const closeError of resourceDiagnostics.closeErrors || error?.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || error?.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exit(1);
});
