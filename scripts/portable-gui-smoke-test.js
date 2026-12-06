const resourceDiagnostics = {};
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { uniqueTestDir, removeDir, finalizeTestResources, closeTestApplication } = require("./test-paths");

function requireFromVendor(name) {
  try {
    return require(name);
  } catch (_error) {
    return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name));
  }
}

const { _electron: electron } = requireFromVendor("playwright");

const cwd = process.cwd();
const portableExe = path.join(cwd, "dist", "BusinessManager-Portable", "BusinessManager.exe");
const testUserData = uniqueTestDir("test-user-data-portable");
const testChromeUserData = uniqueTestDir("test-user-data-portable-chrome");

function assert(condition, message, detail = null) {
  if (condition) return;
  const suffix = detail ? ` ${JSON.stringify(detail)}` : "";
  throw new Error(`${message}${suffix}`);
}

function fileHash(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

(async () => {
  assert(fs.existsSync(portableExe), "Portable executable is missing. Run npm run package:portable first.", { portableExe });
  const manifestPath = path.join(cwd, "dist", "BusinessManager-Portable", "portable-manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const expectedHashes = {
    main: fileHash(path.join(cwd, "src", "main.js")),
    store: fileHash(path.join(cwd, "src", "store.js")),
    renderer: fileHash(path.join(cwd, "src", "renderer", "app.js")),
    mobileServer: fileHash(path.join(cwd, "src", "mobile-server.js"))
  };
  assert(
    Object.entries(expectedHashes).every(([key, value]) => manifest.sourceHashes?.[key] === value),
    "Portable package is stale and does not match the current source tree. Run npm run package:portable.",
    { expectedHashes, packagedHashes: manifest.sourceHashes || {} }
  );
  removeDir(testUserData);
  removeDir(testChromeUserData);
  let app;
  let page;
  let primaryError = null, primaryFailed = false, successArgs = null, successDetails = null;
  try {
    app = await electron.launch({
      executablePath: portableExe,
      args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${testChromeUserData}`],
      cwd: path.dirname(portableExe),
      env: {
        ...process.env,
        BUSINESS_MANAGER_USER_DATA: testUserData,
        BUSINESS_MANAGER_DISABLE_GPU: "1",
        // The onboarding flow has its own full packaged-runtime coverage. Keep this
        // release smoke focused on login, account controls, and native SQLite.
        BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1"
      }
    });
    page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    await page.waitForSelector("#loginOverlay");
    const setupRequired = await page.locator("#loginPasswordConfirm").count() > 0;
    let password = setupRequired ? "PortableAdmin123" : "admin123";
    if (setupRequired) {
      assert(await page.locator("#initialAdminSecurityQuestion.smart-select").count() === 1, "Initial administrator security question should use the system iOS-style selector.");
      assert(await page.locator("#initialAdminSecurityQuestion > select:not(.smart-select-native-mirror)").count() === 0, "Initial administrator setup must not expose a native select control.");
      await page.locator("#initialAdminSecurityQuestion .smart-select-trigger").click();
      const securityQuestionPanel = page.locator("body > .smart-select-panel:not(.hidden)");
      await securityQuestionPanel.waitFor({ timeout: 15000 });
      assert(await securityQuestionPanel.locator(".smart-select-option").count() === 4, "The iOS-style security question selector should show all configured choices.");
      await securityQuestionPanel.locator(".smart-select-option").last().click();
      await page.locator("#initialAdminCustomQuestionWrap:not(.hidden)").waitFor({ timeout: 15000 });
      await page.locator("#initialAdminSecurityQuestion .smart-select-trigger").click();
      await securityQuestionPanel.waitFor({ timeout: 15000 });
      await securityQuestionPanel.locator(".smart-select-option").first().click();
      await securityQuestionPanel.waitFor({ state: "hidden", timeout: 15000 });
      await page.locator("#initialAdminCustomQuestionWrap").waitFor({ state: "hidden", timeout: 15000 });
      await page.locator("#loginUsername").fill("admin");
      await page.locator("#loginPassword").fill(password);
      await page.locator("#loginPasswordConfirm").fill(password);
      await page.locator("#initialAdminSecurityAnswer").fill("portable-security-answer");
      await page.locator("#initialAdminSecurityAnswerConfirm").fill("portable-security-answer");
      await page.locator("#loginForm button[type='submit']").click();
      await page.locator(".recovery-code-backdrop").waitFor({ timeout: 15000 });
      const recoveryCode = (await page.locator(".recovery-code-value").innerText()).trim();
      await page.locator("[data-ack-recovery]").click();
      await page.locator("#loginPasswordConfirm").waitFor({ state: "detached", timeout: 15000 });
      await page.locator("#forgotAdminPassword").click();
      await page.locator("#adminRecoveryUsername").fill("admin");
      await page.locator("#adminRecoveryLookupForm button[type='submit']").click();
      await page.locator("input[name='recoveryMethod'][value='recovery-code']").check();
      await page.locator("#adminRecoveryCredential").fill(recoveryCode);
      password = "PortableRecovered123";
      await page.locator("#adminRecoveryNewPassword").fill(password);
      await page.locator("#adminRecoveryNewPasswordConfirm").fill(password);
      await page.locator("#adminRecoveryForm button[type='submit']").click();
      await page.locator(".recovery-code-backdrop").waitFor({ timeout: 15000 });
      await page.locator("[data-ack-recovery]").click();
      await page.locator(".login-status.is-success").waitFor({ timeout: 15000 });
      assert(await page.locator("#appDialogBackdrop.is-visible").count() === 0, "Password recovery should return to an unobstructed login form.");
    }
    await page.locator("#loginUsername").fill("admin");
    await page.locator("#loginPassword").fill(password);
    await page.locator("#loginForm button[type='submit']").click();
    await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 15000 });
    assert(await page.locator("#userBadge").count() === 0, "The username, account security, and logout controls should be consolidated into one account menu.");
    assert(await page.locator("#userAccountMenuTrigger").innerText() === "admin", "The account menu trigger should display the signed-in username.");
    await page.locator("#userAccountMenuTrigger").click();
    await page.locator("#userAccountPopover:not(.hidden)").waitFor({ timeout: 15000 });
    assert(await page.locator("#logoutBtn").innerText() === "切换账户", "The account menu should expose the existing logout behavior as switch account.");
    await page.locator("#accountSecurityBtn").click();
    await page.locator("#accountAdminSecurityQuestion .smart-select-trigger").click();
    const accountSecurityPanel = page.locator("body > .smart-select-panel:not(.hidden)");
    await accountSecurityPanel.waitFor({ timeout: 15000 });
    await accountSecurityPanel.locator(".smart-select-option").last().click();
    await page.locator("#accountAdminCustomQuestionWrap:not(.hidden)").waitFor({ timeout: 15000 });
    await page.locator("#accountAdminSecurityQuestion .smart-select-trigger").click();
    await accountSecurityPanel.waitFor({ timeout: 15000 });
    await accountSecurityPanel.locator(".smart-select-option").first().click();
    await page.locator("#accountAdminCustomQuestionWrap").waitFor({ state: "hidden", timeout: 15000 });
    await page.locator("#accountSecurityOverlay .account-security-close").click();
    const result = await page.evaluate(async () => {
      const health = await window.desktopAPI.checkDatabaseHealth();
      const engine = await window.desktopAPI.getDatabaseEngineStatus();
      return {
        title: document.title,
        loginCompleted: !document.querySelector("#loginOverlay"),
        health,
        engine
      };
    });
    const sqlitePath = path.join(testUserData, "business-manager.sqlite");
    assert(result.loginCompleted, "Packaged app should allow the default administrator to sign in on a clean profile.", result);
    assert(result.engine?.active === "native" && result.engine?.nativeAvailable === true, "Packaged app should use native SQLite.", result.engine);
    assert(result.health?.ok === true, "Packaged app clean-profile database health check should pass.", result.health);
    assert(result.health?.relationalAuthoritative === true, "Packaged app clean-profile relational tables should be authoritative.", result.health);
    assert(fs.existsSync(sqlitePath), "Packaged app should create a SQLite database in the provided clean user data directory.", { sqlitePath });
    successDetails = JSON.stringify({
      ok: true,
      title: result.title,
      initialAdminSetupCompleted: setupRequired,
      sqlitePath,
      engine: result.engine?.active,
      schemaVersion: result.health?.schemaVersion
    });
    successArgs = ["PORTABLE_GUI_SMOKE_PASS"];
  } catch (error) {
    primaryError = error; primaryFailed = true;
    throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics,
      error: primaryError, failed: primaryFailed, close: [() => app ? closeTestApplication(app) : undefined],
      cleanup: () => { removeDir(testUserData); removeDir(testChromeUserData); }
    });
    if (successDetails) console.log(successDetails);
    if (successArgs) console.log(...successArgs);
  }
})().catch((error) => {
  console.error(error?.stack || error?.message || String(error));
  for (const closeError of resourceDiagnostics.closeErrors || error?.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || error?.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exit(1);
});
