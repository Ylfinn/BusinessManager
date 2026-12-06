const resourceDiagnostics = {};
const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { uniqueTestDir, removeDir, finalizeTestResources, closeTestApplication, stopTestProcessTree, withTimeout } = require("./test-paths");

const applicationMainProcesses = new WeakMap();

async function launchOwnedGateApplication(options) {
  const application = await electron.launch(options);
  try {
    const mainProcess = application.process();
    assert(mainProcess, 'Gate application must expose its owned main process at launch');
    applicationMainProcesses.set(application, mainProcess);
    return application;
  } catch (error) {
    await finalizeTestResources({ diagnostics: resourceDiagnostics, error, failed: true,
      close: [() => withTimeout(application.close(), 15000)] });
    throw error;
  }
}

async function closeOwnedGateApplication(application) {
  const mainProcess = applicationMainProcesses.get(application);
  assert(mainProcess, 'Gate application close must use its captured main process');
  await closeTestApplication({ process: () => mainProcess, close: () => application.close() });
}

async function closeSuspendedApplication(application) {
  const mainProcess = applicationMainProcesses.get(application);
  assert(mainProcess, 'Suspended application must retain its main process handle');
  let onExit;
  try {
    await withTimeout(new Promise((resolve) => {
      if (mainProcess.exitCode !== null || mainProcess.signalCode !== null) resolve();
      else { onExit = resolve; mainProcess.once('exit', onExit); }
    }), 15000);
    assert.equal(mainProcess.exitCode, 0, 'Suspended main process must exit normally before restart');
    assert.equal(mainProcess.signalCode, null, 'Suspended main process must not exit by signal');
    await closeOwnedGateApplication(application);
  } finally {
    if (onExit) mainProcess.removeListener('exit', onExit);
  }
}

function requireFromVendor(name) {
  try { return require(name); }
  catch (_error) { return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name)); }
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const root = path.resolve(__dirname, "..");
const workerRoot = path.join(root, "cloud", "worker");
const wrangler = path.join(workerRoot, "node_modules", "wrangler", "bin", "wrangler.js");
const port = 19400 + Math.floor(Math.random() * 300);
const apiBaseUrl = `http://127.0.0.1:${port}`;
const userData = uniqueTestDir("test-user-data-cloud-gate");
const devVars = path.join(userData, 'worker.env');
const wranglerState = uniqueTestDir('test-cloud-gate-d1');
const chromeData = uniqueTestDir("test-user-data-cloud-gate-chrome");
const limitedUserData = uniqueTestDir("test-user-data-cloud-limit");
const limitedChromeData = uniqueTestDir("test-user-data-cloud-limit-chrome");
const releaseConfigPath = path.join(userData, "release-config.json");

function b64(value) { return Buffer.from(JSON.stringify(value), "utf8").toString("base64url"); }

async function waitForWorker(child) {
  const started = Date.now();
  while (Date.now() - started < 30000) {
    if (child.testSpawnError) throw child.testSpawnError;
    if (child.exitCode !== null) throw new Error(`Wrangler exited with ${child.exitCode}`);
    try { if ((await fetch(`${apiBaseUrl}/health`)).ok) return; } catch (_error) {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Timed out waiting for local cloud Worker.");
}

const stopTree = stopTestProcessTree;

async function finishLocalSetup(page) {
  await page.locator("#loginUsername").fill("admin");
  await page.locator("#loginPassword").fill("admin123");
  await page.locator("#loginPasswordConfirm").fill("admin123");
  await page.locator("#initialAdminSecurityAnswer").fill("desktop gate answer");
  await page.locator("#initialAdminSecurityAnswerConfirm").fill("desktop gate answer");
  await page.getByRole("button", { name: "完成管理员设置", exact: true }).click();
  await page.locator(".recovery-code-dialog").waitFor();
  await page.getByRole("button", { name: "我已妥善保存", exact: true }).click();
  await page.getByRole("button", { name: "登录", exact: true }).waitFor();
  await page.locator("#loginUsername").fill("admin");
  await page.locator("#loginPassword").fill("admin123");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.locator("#loginOverlay").waitFor({ state: "detached" });

  await page.locator("#onboardingOverlay").waitFor({ state: "visible" });
  await page.locator("[data-onboarding-mode='new']").click();
  const dialog = page.locator("#appDialogBackdrop:not(.hidden)");
  if (await dialog.count()) await dialog.locator("#appDialogOk").click();
  await page.locator("#onboardingCompanyForm").waitFor({ state: "visible" });
  await page.locator("#onboardingCompanyName").fill("Desktop Gate Company");
  await page.locator("#onboardingCurrency").selectOption("NGN");
  await page.locator("#onboardingTimeZone").selectOption("Africa/Lagos");
  await page.locator("#onboardingCompanyForm button[type='submit']").click();
  await page.getByRole("button", { name: "确认并立即启用", exact: true }).click();
  await page.locator("#appDialogOk").click();
  await page.locator("#modalBackdrop.hidden").waitFor({ state: "attached" });
  await page.locator("#appDialogOk").click();
  await page.locator("#onboardingOverlay").waitFor({ state: "detached" });
}

(async () => {
  removeDir(userData);
  removeDir(chromeData);
  removeDir(limitedUserData);
  removeDir(limitedChromeData);
  removeDir(wranglerState);
  fs.mkdirSync(userData, { recursive: true });
  const licenseKeys = crypto.generateKeyPairSync("ed25519");
  const backupKeys = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const secrets = {
    PASSWORD_PEPPER: crypto.randomBytes(32).toString("base64url"),
    RECOVERY_PEPPER: crypto.randomBytes(32).toString("base64url"),
    AUTH_TOKEN_PEPPER: crypto.randomBytes(32).toString("base64url"),
    LICENSE_KEY_PEPPER: crypto.randomBytes(32).toString("base64url"),
    RESTORE_TOKEN_PEPPER: crypto.randomBytes(32).toString("base64url"),
    LICENSE_SIGNING_PRIVATE_JWK_B64: b64(licenseKeys.privateKey.export({ format: "jwk" })),
    LICENSE_SIGNING_PUBLIC_JWK_B64: b64(licenseKeys.publicKey.export({ format: "jwk" })),
    BACKUP_PRIVATE_JWK_B64: b64(backupKeys.privateKey.export({ format: "jwk" })),
    BACKUP_PUBLIC_JWK_B64: b64(backupKeys.publicKey.export({ format: "jwk" })),
    SELLER_TEST_TOKEN: "desktop-gate-test-seller",
    RELEASE_PUBLISH_TOKEN: "desktop-gate-release"
  };
  fs.writeFileSync(devVars, Object.entries(secrets).map(([key, value]) => `${key}=${value}`).join("\n"), "utf8");
  fs.writeFileSync(releaseConfigPath, JSON.stringify({
    cloud: {
      required: true,
      apiBaseUrl,
      licenseSigningKeyId: "license-v1",
      licenseSigningPublicJwk: licenseKeys.publicKey.export({ format: "jwk" }),
      backupKeyId: "backup-v1",
      backupPublicJwk: backupKeys.publicKey.export({ format: "jwk" })
    },
    updates: { enabled: false, feedUrl: "", metadataUrl: "", channel: "stable", manifestPublicKeyJwk: null }
  }, null, 2), "utf8");
  const migrate = spawnSync(process.execPath, [wrangler, "d1", "migrations", "apply", "business-manager-cloud", "--local", '--persist-to', wranglerState], { cwd: workerRoot, encoding: "utf8", windowsHide: true });
  assert.equal(migrate.status, 0, `${migrate.stdout}\n${migrate.stderr}`);
  const worker = spawn(process.execPath, [wrangler, "dev", "--local", "--port", String(port), "--log-level", "error", '--persist-to', wranglerState, '--env-file', devVars], { cwd: workerRoot, stdio: "ignore", windowsHide: true });
  worker.on("error", error => { worker.testSpawnError = error; });
  let app = null;
  let limitedApp = null;
  let primaryError = null, primaryFailed = false, successArgs = null;
  try {
    await waitForWorker(worker);
    app = await launchOwnedGateApplication({
      executablePath: electronPath,
      args: ["--disable-gpu", "--disable-gpu-sandbox", `--user-data-dir=${chromeData}`, root],
      cwd: root,
      env: {
        ...process.env,
        BUSINESS_MANAGER_USER_DATA: userData,
        BUSINESS_MANAGER_RELEASE_CONFIG: releaseConfigPath,
        BUSINESS_MANAGER_DISABLE_GPU: "1"
      }
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(20000);
    await page.locator("#cloudAccessOverlay").waitFor();
    const loginPassword = page.locator("#cloudLoginPassword");
    const loginPasswordToggle = loginPassword.locator("xpath=following-sibling::button");
    await loginPassword.fill("visibility-check");
    await loginPassword.evaluate((input) => input.setSelectionRange(2, 8, "forward"));
    const loginToggleBefore = await loginPasswordToggle.boundingBox();
    await loginPasswordToggle.click();
    const loginToggleAfter = await loginPasswordToggle.boundingBox();
    assert.equal(await loginPassword.getAttribute("type"), "text", "Cloud login password must be revealable.");
    assert.equal(await loginPassword.inputValue(), "visibility-check", "Revealing a cloud password must preserve its value.");
    assert.deepEqual(await loginPassword.evaluate((input) => ({
      start: input.selectionStart,
      end: input.selectionEnd,
      direction: input.selectionDirection,
      focused: document.activeElement === input
    })), { start: 2, end: 8, direction: "forward", focused: true }, "Revealing a cloud password must preserve selection and focus.");
    assert.equal(await loginPasswordToggle.getAttribute("aria-label"), "隐藏密码", "Cloud password toggle must expose its current action.");
    assert(loginToggleBefore && loginToggleAfter
      && Math.abs(loginToggleBefore.x - loginToggleAfter.x) < 0.5
      && Math.abs(loginToggleBefore.y - loginToggleAfter.y) < 0.5,
    "Cloud password toggle must remain fixed when clicked.");
    await loginPasswordToggle.click();

    await page.getByRole("button", { name: "注册", exact: true }).click();
    assert.equal(await page.locator("#cloudRegisterUsername").getAttribute("placeholder"), "3-40位：字母/数字/._@+-");
    assert.equal(await page.locator("#cloudRegisterUsername").getAttribute("maxlength"), "40");
    assert.equal(await page.locator("#cloudRegisterForm .field-password-toggle").count(), 2, "Cloud registration must provide two password visibility controls.");
    await page.locator("#cloudRegisterUsername").fill("desktop_gate_owner");
    await page.locator("#cloudRegisterPassword").fill("Desktop-gate-123");
    await page.locator("#cloudRegisterPasswordConfirm").fill("Desktop-gate-123");
    await page.locator('#cloudRegisterSecurityAnswer').fill('desktop first teacher');
    await page.locator('#cloudRegisterSecurityAnswerConfirm').fill('desktop first teacher');
    const registerToggle = page.locator("#cloudRegisterPassword").locator("xpath=following-sibling::button");
    await registerToggle.click();
    assert.equal(await page.locator("#cloudRegisterPassword").getAttribute("type"), "text");
    assert.equal(await page.locator("#cloudRegisterPassword").inputValue(), "Desktop-gate-123");
    await registerToggle.click();
    await page.getByRole("button", { name: "注册云账号", exact: true }).click();
    const recoveryCode = await page.locator(".recovery-code-value").textContent();
    assert(/^BC-/.test(recoveryCode || ""), "Cloud recovery code should be shown exactly once.");
    await page.getByRole("button", { name: "我已妥善保存", exact: true }).click();
    await page.locator("#cloudLicenseKey").waitFor();
    assert.deepEqual(await page.evaluate(() => state.cloud?.authorization), {
      state: "license-required", code: "LICENSE_REQUIRED", message: "请先兑换有效卡密。"
    }, "A registered account without a license must explicitly require a license key.");

    const actionLayout = await page.locator(".cloud-access-secondary-actions").evaluate((node) => {
      const group = node.getBoundingClientRect();
      const buttons = [...node.querySelectorAll("button")].map((button) => button.getBoundingClientRect());
      const primary = document.querySelector("#cloudRedeemForm button[type='submit']")?.getBoundingClientRect();
      return {
        groupCenter: group.left + group.width / 2,
        buttonsCenter: (buttons[0].left + buttons.at(-1).right) / 2,
        tops: buttons.map((button) => button.top),
        gap: primary ? buttons[0].top - primary.bottom : 0
      };
    });
    assert(Math.abs(actionLayout.groupCenter - actionLayout.buttonsCenter) <= 1, "Bound-license secondary actions must be centered as a group.");
    assert(actionLayout.tops.every((top) => Math.abs(top - actionLayout.tops[0]) <= 1), "Bound-license secondary actions must share one row.");
    assert(actionLayout.gap >= 13, "Bound-license secondary actions need visible spacing below the primary action.");

    const cardResponse = await fetch(`${apiBaseUrl}/v1/seller/license-keys`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-seller-test-token": "desktop-gate-test-seller" },
      body: JSON.stringify({ label: "desktop gate", durationUnit: "day", durationValue: 7, maxDevices: 1, cloudQuotaBytes: 20 * 1024 * 1024, features: ["backup", "updates"], updateChannel: "internal", reason: "desktop integration" })
    });
    const card = await cardResponse.json();
    assert.equal(cardResponse.status, 201, card.error?.message);
    await page.locator("#cloudLicenseKey").fill(card.licenseKey);
    await page.getByRole("button", { name: "验证并绑定当前设备", exact: true }).click();
    await page.locator("#cloudAccessOverlay").waitFor({ state: "detached" });
    await page.locator("#loginOverlay").waitFor();
    assert(await page.getByText("首次使用，请先设置管理员账号和密码。").isVisible(), "Local admin setup should appear only after cloud authorization.");
    const secureVault = path.join(userData, "cloud-auth.secure.json");
    assert(fs.existsSync(secureVault), "Cloud session and device key should be stored through safeStorage.");
    assert(!fs.readFileSync(secureVault, "utf8").includes(recoveryCode), "Cloud recovery code plaintext must not be persisted.");

    await finishLocalSetup(page);
    await page.evaluate(() => setActive("cloudAccount"));
    await page.locator("#pageTitle", { hasText: "授权与账户" }).waitFor();
    await page.locator(".cloud-device-row.current-installation").waitFor();
    const installState = JSON.parse(fs.readFileSync(path.join(userData, "cloud-device.json"), "utf8"));
    const deviceIdentity = await page.evaluate(() => {
      const localRow = document.querySelector(".cloud-device-row.current-installation");
      const remoteRow = document.querySelector(".cloud-device-row:not(.current-installation)");
      const snapshot = (row) => ({
        id: row?.querySelector("code")?.textContent || "",
        title: row?.querySelector("code")?.title || "",
        copyValue: row?.querySelector("[data-copy-device-id]")?.dataset.copyDeviceId || "",
        current: row?.textContent?.includes("当前设备") || false,
        hasCopyIcon: Boolean(row?.querySelector("[data-copy-device-id] .ui-lucide-icon"))
      });
      return { stateInstallation: state.cloud?.installation || {}, local: snapshot(localRow), remote: snapshot(remoteRow) };
    });
    assert.equal(deviceIdentity.stateInstallation.id, installState.installId, "Cloud status must expose the persisted installation ID.");
    assert.deepEqual(deviceIdentity.local, {
      id: installState.installId,
      title: installState.installId,
      copyValue: installState.installId,
      current: true,
      hasCopyIcon: true
    }, "The authorization page must render a complete, copyable local installation identity.");
    assert.equal(deviceIdentity.remote.id, installState.installId, "The bound-device row must prefer the cloud install_id.");
    assert(deviceIdentity.remote.current && deviceIdentity.remote.hasCopyIcon, "The bound current device must be labeled and copyable.");

    await page.locator("[data-cloud-account-logout]").click();
    await page.locator("#appDialogBackdrop:not(.hidden)").waitFor();
    await page.locator("#appDialogOk").click();
    await page.locator("#cloudLoginForm").waitFor();
    assert.equal(await page.locator("#cloudLicenseKey").count(), 0, "Switching cloud accounts must return to account authentication, not a license-key form.");
    await page.locator("#cloudLoginUsername").fill("desktop_gate_owner");
    await page.locator("#cloudLoginPassword").fill("Desktop-gate-123");
    await page.getByRole("button", { name: "登录云账号", exact: true }).click();
    await page.locator("#cloudAccessOverlay").waitFor({ state: "detached" });
    await page.locator("#loginOverlay").waitFor({ state: "visible" });
    assert.equal(await page.locator("#cloudLicenseKey").count(), 0, "A valid existing license must not request its redeemed key again after cloud login.");
    assert(await page.locator("#loginUsername").isVisible(), "A valid cloud authorization must continue to the independent local administrator login.");
    assert.deepEqual(await page.evaluate(() => state.cloud?.authorization), {
      state: "active", code: "", message: ""
    }, "Cloud login must return an authoritative active authorization before local login is shown.");

    limitedApp = await launchOwnedGateApplication({
      executablePath: electronPath,
      args: ["--disable-gpu", "--disable-gpu-sandbox", `--user-data-dir=${limitedChromeData}`, root],
      cwd: root,
      env: {
        ...process.env,
        BUSINESS_MANAGER_USER_DATA: limitedUserData,
        BUSINESS_MANAGER_RELEASE_CONFIG: releaseConfigPath,
        BUSINESS_MANAGER_DISABLE_GPU: "1"
      }
    });
    const limitedPage = await limitedApp.firstWindow();
    limitedPage.setDefaultTimeout(20000);
    await limitedPage.locator("#cloudLoginForm").waitFor();
    await limitedPage.locator("#cloudLoginUsername").fill("desktop_gate_owner");
    await limitedPage.locator("#cloudLoginPassword").fill("Desktop-gate-123");
    await limitedPage.getByRole("button", { name: "登录云账号", exact: true }).click();
    await limitedPage.waitForFunction(() => state.cloud?.authorization?.code === "DEVICE_LIMIT_REACHED");
    assert.deepEqual(await limitedPage.evaluate(() => state.cloud?.authorization), {
      state: "device-action-required",
      code: "DEVICE_LIMIT_REACHED",
      message: "当前授权的设备数量已达到上限。"
    }, "A full device quota must remain a device-action gate after successful account authentication.");
    assert.equal(await limitedPage.locator("#cloudLicenseKey").count(), 0, "A full device quota must not ask for another license key.");
    const mobileGateError = await limitedPage.evaluate(async () => {
      try { await window.desktopAPI.getMobileStatus(); return ""; }
      catch (error) { return String(error?.message || error); }
    });
    assert(mobileGateError.includes("CLOUD_LICENSE_REQUIRED"), "The cloud gate must reject mobile-service business IPC before local login.");
    await limitedPage.waitForTimeout(60_000);
    assert(await limitedPage.locator("#cloudAccessOverlay").isVisible(), "The device-limit recovery window must remain visible for at least 60 seconds.");
    assert.equal(await limitedPage.evaluate(() => state.cloud?.authorization?.code), "DEVICE_LIMIT_REACHED", "The startup gate must not transition into an eight-second runtime exit.");
    const limitLogs = fs.readdirSync(path.join(limitedUserData, "logs"))
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => fs.readFileSync(path.join(limitedUserData, "logs", name), "utf8"))
      .join("\n");
    assert(limitLogs.includes("cloud-login-gate"), "Startup/login device limits must be recorded as a cloud login gate.");
    assert(!limitLogs.includes("cloud-runtime-suspension"), "A login-time device limit must never be recorded as a runtime suspension.");

    await limitedPage.locator("[data-cloud-manage-devices]").click();
    const oldDeviceButton = limitedPage.locator("[data-gate-device]");
    await oldDeviceButton.waitFor();
    const limitedInstall = JSON.parse(fs.readFileSync(path.join(limitedUserData, "cloud-device.json"), "utf8"));
    const listedDeviceText = await limitedPage.locator("#cloudAccessDeviceList").textContent();
    assert(!listedDeviceText.includes(limitedInstall.installId), "An unbound current installation must not be mislabelled as an already-bound device.");
    await oldDeviceButton.click();
    assert(Number(await limitedPage.locator("#modalBackdrop").evaluate((node) => getComputedStyle(node).zIndex)) > Number(await limitedPage.locator("#cloudAccessOverlay").evaluate((node) => getComputedStyle(node).zIndex)), "The recovery-code prompt must render above the cloud authorization gate.");
    await limitedPage.locator("[data-key='value']").fill(recoveryCode);
    await limitedPage.locator("#modalSave").click();
    // The first successful customer self-unbind has no cooldown. The newly
    // freed device slot must therefore be revalidated immediately.
    await limitedPage.waitForFunction(() => state.cloud?.authorization?.state === "active");
    assert.equal(await limitedPage.locator("#cloudLicenseKey").count(), 0, "A first transfer must not ask for a license key.");
    assert(await limitedPage.locator("#loginOverlay").isVisible(), "A first transfer must return to the local administrator login gate.");

    await page.locator("#loginUsername").fill("admin");
    await page.locator("#loginPassword").fill("admin123");
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await page.locator("#loginOverlay").waitFor({ state: "detached" });
    const runtimeClosed = page.waitForEvent("close", { timeout: 20_000 });
    await page.evaluate(() => window.desktopAPI.cloudRefresh()).catch(() => null);
    await page.waitForFunction(() => state.cloud?.suspended === true);
    const suspendedWriteError = await page.evaluate(async () => {
      try { await window.desktopAPI.getAppState(); return ""; }
      catch (error) { return String(error?.message || error); }
    });
    assert(suspendedWriteError.includes("CLOUD_LICENSE_SUSPENDED"), "A runtime authorization failure must reject business IPC before shutdown.");
    const safetyDirectory = path.join(userData, 'backups', 'automatic');
    const safetyStatus = JSON.parse(fs.readFileSync(path.join(safetyDirectory, 'status.json'), 'utf8'));
    assert.match(safetyStatus.reason, /license-invalid/, "Runtime suspension must create a local SQLite safety backup before exit.");
    assert.equal(safetyStatus.status, 'completed');
    const safetyFile = safetyStatus.lastSuccessful.path;
    assert.equal(path.dirname(safetyFile), safetyDirectory);
    const safetyDatabase = new (require('node:sqlite').DatabaseSync)(safetyFile, { readOnly: true });
    try {
      assert.equal(Object.values(safetyDatabase.prepare('PRAGMA quick_check').get())[0], 'ok', 'Suspension backup must be a complete readable SQLite database');
      assert.deepEqual(safetyDatabase.prepare('PRAGMA foreign_key_check').all(), [], 'Suspension backup must preserve relational references');
    } finally { safetyDatabase.close(); }
    await runtimeClosed;
    await closeSuspendedApplication(app);
    app = null;

    const runtimeLogs = fs.readdirSync(path.join(userData, "logs"))
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => fs.readFileSync(path.join(userData, "logs", name), "utf8"))
      .join("\n");
    assert(runtimeLogs.includes("cloud-runtime-suspension"), "A revoked active business session must be logged as runtime suspension.");

    app = await launchOwnedGateApplication({
      executablePath: electronPath,
      args: ["--disable-gpu", "--disable-gpu-sandbox", `--user-data-dir=${chromeData}`, root],
      cwd: root,
      env: {
        ...process.env,
        BUSINESS_MANAGER_USER_DATA: userData,
        BUSINESS_MANAGER_RELEASE_CONFIG: releaseConfigPath,
        BUSINESS_MANAGER_DISABLE_GPU: "1"
      }
    });
    const restartedPage = await app.firstWindow();
    restartedPage.setDefaultTimeout(20000);
    await restartedPage.locator("#cloudAccessOverlay").waitFor();
    assert(["DEVICE_NOT_ACTIVE", "DEVICE_TRANSFER_COOLDOWN", "DEVICE_LIMIT_REACHED"].includes(await restartedPage.evaluate(() => state.cloud?.authorization?.code)), "Restart must preserve the authoritative device failure code.");
    assert(await restartedPage.locator("#cloudAccessOverlay").isVisible(), "Restart after runtime suspension must show a recoverable authorization gate.");
    assert.equal(await restartedPage.locator("#cloudLicenseKey").count(), 0, "Restart after a device failure must not request another license key.");
    await restartedPage.waitForTimeout(12_000);
    assert(await restartedPage.locator("#cloudAccessOverlay").isVisible(), "Restart after runtime suspension must not repeat the eight-second exit loop.");
    const restartedLogs = fs.readdirSync(path.join(userData, "logs"))
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => fs.readFileSync(path.join(userData, "logs", name), "utf8"))
      .join("\n");
    assert(restartedLogs.includes("cloud-startup-gate"), "The restart must distinguish startup gate handling from runtime suspension.");
    successArgs = ["CLOUD_DESKTOP_GATE_TEST_PASS"];
  } catch (error) {
    primaryError = error; primaryFailed = true;
    throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics,
      error: primaryError, failed: primaryFailed, close: [() => limitedApp ? closeOwnedGateApplication(limitedApp) : undefined, () => app ? closeOwnedGateApplication(app) : undefined, () => stopTree(worker)],
      cleanup: () => { fs.rmSync(devVars, { force: true }); removeDir(userData); removeDir(chromeData); removeDir(limitedUserData); removeDir(limitedChromeData); removeDir(wranglerState); }
    });
    if (successArgs) console.log(...successArgs);
  }
})().catch((error) => {
  console.error(error?.stack || error);
  for (const closeError of resourceDiagnostics.closeErrors || error?.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || error?.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exit(1);
});
