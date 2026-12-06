const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { chromium } = require(path.join(__dirname, "..", "vendor", "test-runner", "node_modules", "playwright"));
const { assertPathRemoved, assertPortReleased } = require("./cloud-test-cleanup");

const root = path.resolve(__dirname, "..");
const workerRoot = path.join(root, "cloud", "worker");
const wrangler = path.join(workerRoot, "node_modules", "wrangler", "bin", "wrangler.js");
const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-cloud-admin-runtime-"));
const wranglerState = path.join(runtimeRoot, "wrangler-state");
const devVars = path.join(runtimeRoot, "worker.env");
const artifacts = process.env.BUSINESS_MANAGER_CLOUD_ADMIN_SCREENSHOT_DIR
  ? path.resolve(process.env.BUSINESS_MANAGER_CLOUD_ADMIN_SCREENSHOT_DIR)
  : path.join(os.tmpdir(), `business-manager-cloud-admin-${process.pid}-${Date.now()}`);
const port = Number(process.env.BUSINESS_MANAGER_CLOUD_ADMIN_PORT || 0) || 19400 + Math.floor(Math.random() * 350);
const baseUrl = `http://127.0.0.1:${port}`;
const sellerHeaders = { "x-seller-test-token": "seller-admin-ui-test", "content-type": "application/json" };

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

function passwordVerifier(password, salt) {
  return crypto.scryptSync(password.normalize("NFKC"), Buffer.from(salt, "base64url"), 32, { N: 16384, r: 8, p: 1 }).toString("base64url");
}

function signedInstall(keyPair) {
  const payload = {
    installId: "seller-admin-ui-install-0001", deviceName: "后台关联测试设备", platform: "win32", arch: "x64",
    appVersion: "1.0.0", proofTimestamp: new Date().toISOString(), proofNonce: crypto.randomBytes(24).toString("base64url")
  };
  return { ...payload, devicePublicJwk: keyPair.publicKey.export({ format: "jwk" }),
    deviceProof: crypto.sign(null, Buffer.from(JSON.stringify(payload)), keyPair.privateKey).toString("base64url") };
}

function browserExecutable() {
  const bundled = chromium.executablePath();
  const candidates = [
    bundled,
    path.join(process.env.PROGRAMFILES || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.PROGRAMFILES || "", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "", "Microsoft", "Edge", "Application", "msedge.exe")
  ];
  const executable = candidates.find((candidate) => candidate && fs.existsSync(candidate));
  if (!executable) throw new Error("No compatible Chromium, Chrome, or Edge executable was found for cloud admin UI tests.");
  return executable;
}

const viewTitles = {
  dashboard: "运营概览",
  licenses: "卡密管理",
  accounts: "客户账号",
  devices: "设备管理",
  backups: "云备份",
  releases: "版本与客户端",
  audit: "操作日志",
  system: "系统状态"
};

const matrix = [
  { width: 390, height: 844 },
  { width: 960, height: 720 },
  { width: 1280, height: 720 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
  { width: 2560, height: 1440 }
];

async function waitForServer(child) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 30000) {
    if (child.exitCode !== null) throw new Error(`wrangler dev exited with ${child.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch (_error) {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("Timed out waiting for the seller console Worker.");
}

async function stopProcessTree(child) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
  } else if (child.exitCode === null) {
    child.kill("SIGTERM");
  }
  await new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once("exit", resolve);
    setTimeout(resolve, 3000).unref();
  });
}

async function removeWithRetry(target) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
      return;
    } catch (error) {
      if (error.code !== "EBUSY" || attempt === 7) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
}

async function sellerRequest(pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, { ...options, headers: { ...sellerHeaders, ...(options.headers || {}) } });
  const payload = await response.json().catch(() => ({}));
  assert(response.ok, `${pathname}: ${payload.error?.code || response.status} ${payload.error?.message || ""}`);
  return payload;
}

async function seed() {
  const plan = await sellerRequest("/v1/seller/license-plans", {
    method: "POST",
    body: JSON.stringify({
      name: "标准年费版", description: "桌面端、移动端、云备份和客户端更新", durationUnit: "year", durationValue: 1,
      maxDevices: 2, cloudQuotaBytes: 1024 * 1024 * 1024, features: ["desktop", "mobile", "backup", "updates"],
      updateChannel: "stable", reason: "Playwright 界面测试初始化"
    })
  });
  const batch = await sellerRequest("/v1/seller/license-key-batches", {
    method: "POST",
    body: JSON.stringify({ name: "七月渠道交付", label: "线下渠道", planId: plan.id, count: 3,
      clientRequestId: `ui_${crypto.randomUUID()}`, reason: "Playwright 界面测试批次" })
  });
  const username = "ui_redeemed_customer";
  const password = "Ui-redeemed-123";
  const challengeResponse = await fetch(`${baseUrl}/v1/accounts/register-challenge`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username })
  });
  const challenge = await challengeResponse.json();
  assert(challengeResponse.ok, challenge.error?.message || "Failed to create UI account challenge.");
  const registerResponse = await fetch(`${baseUrl}/v1/accounts/register`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, challengeId: challenge.challengeId, authSalt: challenge.authSalt,
      passwordVerifier: passwordVerifier(password, challenge.authSalt), securityQuestion: '第一位老师的名字？',
      securityAnswerVerifier: crypto.scryptSync('first teacher', Buffer.concat([Buffer.from('cloud-security-answer-v1:'), Buffer.from(challenge.authSalt, 'base64url')]), 32, { N: 16384, r: 8, p: 1 }).toString('base64url') })
  });
  const registered = await registerResponse.json();
  assert(registerResponse.ok, registered.error?.message || "Failed to create UI account.");
  const deviceKeys = crypto.generateKeyPairSync("ed25519");
  const redeemResponse = await fetch(`${baseUrl}/v1/licenses/redeem`, {
    method: "POST", headers: { authorization: `Bearer ${registered.session.accessToken}`, "content-type": "application/json" },
    body: JSON.stringify({ licenseKey: batch.licenseKeys[0].licenseKey, ...signedInstall(deviceKeys) })
  });
  const redeemed = await redeemResponse.json();
  assert(redeemResponse.ok, redeemed.error?.message || "Failed to redeem UI seed key.");
  return { username, keyHint: batch.licenseKeys[0].hint };
}

async function assertNoPageOverflow(page, label) {
  const result = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    documentWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
    contentRight: document.getElementById("content")?.getBoundingClientRect().right || 0
  }));
  assert(result.documentWidth <= result.innerWidth + 1, `${label}: document overflow ${result.documentWidth} > ${result.innerWidth}`);
  assert(result.bodyWidth <= result.innerWidth + 1, `${label}: body overflow ${result.bodyWidth} > ${result.innerWidth}`);
  assert(result.contentRight <= result.innerWidth + 1, `${label}: content is clipped outside the viewport`);
}

async function navigate(page, viewport, view) {
  if (viewport.width <= 980) {
    await page.locator("#menuButton").click();
    await page.locator(`.nav-item[data-view="${view}"]`).click();
  } else {
    await page.locator(`.nav-item[data-view="${view}"]`).click();
  }
  await page.locator("#pageTitle").filter({ hasText: viewTitles[view] }).waitFor();
  await page.locator("#content .loading-state").waitFor({ state: "detached" }).catch(() => {});
  await page.locator("#content h2").filter({ hasText: viewTitles[view] }).waitFor();
  if (viewport.width <= 980) {
    await page.waitForFunction(() => document.getElementById("sidebar").getBoundingClientRect().right <= 0.5);
  }
}

(async () => {
  await removeWithRetry(wranglerState);
  fs.mkdirSync(path.dirname(artifacts), { recursive: true });
  fs.mkdirSync(artifacts);
  const signingKeys = crypto.generateKeyPairSync("ed25519");
  fs.writeFileSync(devVars, [
    "PASSWORD_PEPPER=seller-admin-ui-password-pepper",
    "RECOVERY_PEPPER=seller-admin-ui-recovery-pepper",
    "AUTH_TOKEN_PEPPER=seller-admin-ui-auth-pepper",
    "LICENSE_KEY_PEPPER=seller-admin-ui-pepper",
    `LICENSE_SIGNING_PRIVATE_JWK_B64=${base64url(JSON.stringify(signingKeys.privateKey.export({ format: "jwk" })))}`,
    `LICENSE_SIGNING_PUBLIC_JWK_B64=${base64url(JSON.stringify(signingKeys.publicKey.export({ format: "jwk" })))}`,
    "SELLER_TEST_TOKEN=seller-admin-ui-test"
  ].join("\n"), "utf8");
  const migrate = spawnSync(process.execPath, [wrangler, "d1", "migrations", "apply", "business-manager-cloud", "--local", "--persist-to", wranglerState], {
    cwd: workerRoot, encoding: "utf8", windowsHide: true
  });
  assert.equal(migrate.status, 0, `${migrate.stdout}\n${migrate.stderr}`);
  const worker = spawn(process.execPath, [wrangler, "dev", "--local", "--port", String(port), "--inspector-port", String(port + 10000), "--persist-to", wranglerState, "--env-file", devVars, "--log-level", "error"], {
    cwd: workerRoot, stdio: ["ignore", "pipe", "pipe"], windowsHide: true
  });
  let workerLog = "";
  worker.stdout.on("data", (chunk) => { workerLog += chunk; });
  worker.stderr.on("data", (chunk) => { workerLog += chunk; });
  let browser;
  try {
    await waitForServer(worker);
    const reauthStatus = await sellerRequest("/v1/seller/reauth-status");
    assert.equal(reauthStatus.ok, true, "Seller reauthentication status endpoint must accept a fresh seller session.");
    const seeded = await seed();
    browser = await chromium.launch({ headless: true, executablePath: browserExecutable() });
    for (const viewport of matrix) {
      const context = await browser.newContext({ viewport, reducedMotion: viewport.width === 960 ? "reduce" : "no-preference" });
      await context.setExtraHTTPHeaders({ "x-seller-test-token": "seller-admin-ui-test" });
      const page = await context.newPage();
      const browserErrors = [];
      let expectedUnauthorizedResponses = 0;
      page.on("pageerror", (error) => browserErrors.push(error.message));
      page.on("console", (message) => {
        if (message.type() !== "error") return;
        const text = message.text();
        if (expectedUnauthorizedResponses > 0 && text.includes("Failed to load resource") && text.includes("401 (Unauthorized)")) {
          expectedUnauthorizedResponses -= 1;
          return;
        }
        browserErrors.push(text);
      });
      const response = await page.goto(`${baseUrl}/seller`, { waitUntil: "domcontentloaded", timeout: 30000 });
      assert(response?.ok(), `Seller console failed to load at ${viewport.width}x${viewport.height}`);
      await page.locator("#pageTitle").filter({ hasText: "运营概览" }).waitFor();
      if (viewport.width <= 980) {
        const sidebarRight = await page.locator("#sidebar").evaluate((node) => node.getBoundingClientRect().right);
        assert(sidebarRight <= 0.5, `${viewport.width}x${viewport.height}: closed sidebar remains visible at ${sidebarRight}px`);
      }
      await assertNoPageOverflow(page, `${viewport.width}x${viewport.height} dashboard`);
      await page.screenshot({ path: path.join(artifacts, `dashboard-${viewport.width}x${viewport.height}.png`) });

      for (const view of Object.keys(viewTitles).filter((name) => name !== "dashboard")) {
        await navigate(page, viewport, view);
        await assertNoPageOverflow(page, `${viewport.width}x${viewport.height} ${view}`);
      }

      await navigate(page, viewport, "licenses");
      await page.screenshot({ path: path.join(artifacts, `licenses-${viewport.width}x${viewport.height}.png`) });
      if (viewport.width === 960) {
        await page.locator('[data-action="plan-create"]').first().click();
        await page.waitForTimeout(280);
        const durationTop = await page.locator('[data-license-duration-scope] .select-trigger').evaluate((node) => node.getBoundingClientRect().top);
        const quantityTop = await page.locator('[data-duration-value-field] input[name="durationValue"]').evaluate((node) => node.getBoundingClientRect().top);
        assert(Math.abs(durationTop - quantityTop) <= 1, `960x720: duration controls are vertically misaligned (${durationTop} vs ${quantityTop}).`);
        await page.locator("[data-layer-close]").first().click();
      }
      if (viewport.width === 1440) {
        const redeemedRow = page.locator("tbody tr").filter({ hasText: seeded.username });
        await redeemedRow.waitFor();
        await redeemedRow.locator('[data-action="key-detail"]').click();
        await page.locator("#layerTitle").filter({ hasText: seeded.keyHint }).waitFor();
        await page.getByRole("heading", { name: "兑换客户", exact: true }).waitFor();
        await page.screenshot({ path: path.join(artifacts, "redeemed-key-detail-1440x900.png") });
        await page.locator("[data-layer-close]").first().click();

        await page.locator('[data-action="plan-create"]').first().click();
        await page.waitForTimeout(280);
        const durationTop = await page.locator('[data-license-duration-scope] .select-trigger').evaluate((node) => node.getBoundingClientRect().top);
        const quantityTop = await page.locator('[data-duration-value-field] input[name="durationValue"]').evaluate((node) => node.getBoundingClientRect().top);
        assert(Math.abs(durationTop - quantityTop) <= 1, `1440x900: duration controls are vertically misaligned (${durationTop} vs ${quantityTop}).`);
        await page.locator('#layerForm input[name="name"]').fill("自定义到期演示方案");
        const durationSelect = page.locator('#layerForm select[name="durationUnit"]');
        const durationControl = durationSelect.locator("..");
        await durationControl.locator(".select-trigger").click();
        await durationControl.locator(".select-menu").waitFor();
        await page.screenshot({ path: path.join(artifacts, "custom-select-open-1440x900.png") });
        await durationControl.locator('.select-option[data-value="fixed"]').click();
        const fixedExpiryInput = page.locator('#layerForm input[name="fixedExpiresAt"]');
        const futureExpiry = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
        // Chromium removes a zero seconds component from datetime-local values.
        // Use its minute representation for both zero and nonzero source seconds.
        for (const seconds of [0, 59]) {
          futureExpiry.setUTCSeconds(seconds, 0);
          const expectedExpiry = futureExpiry.toISOString().slice(0, 16);
          await fixedExpiryInput.fill(expectedExpiry);
          assert.equal(await fixedExpiryInput.inputValue(), expectedExpiry,
            `Fixed expiry must fill correctly for source seconds ${seconds}.`);
        }
        await page.locator('#layerForm textarea[name="reason"]').fill("Playwright 验证自定义固定到期时间");
        await page.screenshot({ path: path.join(artifacts, "fixed-expiry-plan-1440x900.png") });

        let sensitiveAttempts = 0;
        const sensitiveBodies = [];
        await context.route(`${baseUrl}/cdn-cgi/access/logout**`, async (route) => {
          const returnTo = new URL(route.request().url()).searchParams.get("returnTo");
          await route.fulfill({ status: 302, headers: { location: returnTo || `${baseUrl}/seller/reauth-complete.html` } });
        });
        await page.route(`${baseUrl}/v1/seller/license-plans`, async (route) => {
          if (route.request().method() !== "POST") return route.continue();
          sensitiveAttempts += 1;
          sensitiveBodies.push(route.request().postData());
          assert.equal(route.request().headers()["x-requested-with"], "XMLHttpRequest", "Seller AJAX requests must request a 401 response from Access.");
          if (sensitiveAttempts <= 3) {
            expectedUnauthorizedResponses += 1;
            return route.fulfill({
              status: 401,
              contentType: "application/json",
              body: JSON.stringify({ error: { code: "SELLER_REAUTH_REQUIRED", message: "该敏感操作需要重新完成卖方身份验证。" } })
            });
          }
          return route.continue();
        });

        await page.locator('#layerForm button[type="submit"]').click();
        await page.locator(".seller-reauth-scrim").waitFor();
        assert.equal(await page.locator('#layerForm textarea[name="reason"]').inputValue(), "Playwright 验证自定义固定到期时间", "Reauthentication must preserve the underlying form.");
        await page.getByRole("button", { name: "取消", exact: true }).last().click();
        await page.locator(".seller-reauth-scrim").waitFor({ state: "detached" });
        assert.equal(await page.locator('#layerForm button[type="submit"]').isEnabled(), true, "Cancelling reauthentication must re-enable the original submit button.");
        assert.equal(sensitiveAttempts, 1, "Cancelling reauthentication must not retry the mutation.");

        await page.evaluate(() => {
          window.__sellerTestOriginalOpen = window.open;
          window.open = () => null;
        });
        await page.locator('#layerForm button[type="submit"]').click();
        await page.locator(".seller-reauth-scrim").waitFor();
        await page.getByRole("button", { name: "立即验证", exact: true }).click();
        await page.locator(".seller-reauth-scrim").waitFor({ state: "detached" });
        await page.evaluate(() => {
          window.open = window.__sellerTestOriginalOpen;
          delete window.__sellerTestOriginalOpen;
        });
        assert.equal(await page.locator('#layerForm button[type="submit"]').isEnabled(), true, "A blocked popup must restore the original submit button.");
        assert.equal(await page.locator('#layerForm textarea[name="reason"]').inputValue(), "Playwright 验证自定义固定到期时间", "A blocked popup must preserve the underlying form.");
        assert.equal(sensitiveAttempts, 2, "A blocked popup must not retry the mutation.");

        await page.locator('#layerForm button[type="submit"]').click();
        await page.locator(".seller-reauth-scrim").waitFor();
        await page.screenshot({ path: path.join(artifacts, "seller-reauth-1440x900.png") });
        const popupPromise = context.waitForEvent("page");
        await page.getByRole("button", { name: "立即验证", exact: true }).click();
        const reauthPage = await popupPromise;
        await reauthPage.waitForLoadState("domcontentloaded").catch(() => {});
        await page.locator("#layerRoot .dialog-scrim").waitFor({ state: "detached" });
        assert.equal(sensitiveAttempts, 4, "A successful reauthentication must retry the original mutation exactly once.");
        assert.equal(sensitiveBodies[2], sensitiveBodies[3], "The retried mutation body must match the original request body.");
        await page.getByText("固定至", { exact: false }).first().waitFor();

        await navigate(page, viewport, "accounts");
        const accountRow = page.locator("tbody tr").filter({ hasText: seeded.username });
        await accountRow.waitFor();
        await accountRow.getByText(seeded.keyHint, { exact: true }).click();
        await page.locator("#layerTitle").filter({ hasText: seeded.keyHint }).waitFor();
        await page.screenshot({ path: path.join(artifacts, "account-bound-key-1440x900.png") });
        await page.locator("[data-layer-close]").first().click();
        await navigate(page, viewport, "licenses");
      }
      if (viewport.width === 390 || viewport.width === 1440) {
        await page.locator('[data-action="batch-create"]').first().click();
        await page.locator("#batchPlan").selectOption({ index: 1 });
        await page.locator('#layerForm input[name="name"]').fill(`界面生成 ${viewport.width}`);
        await page.locator('#layerForm input[name="count"]').fill("1");
        await page.locator('#layerForm textarea[name="reason"]').fill("Playwright 验证一次性卡密结果");
        await page.locator('#layerForm button[type="submit"]').click();
        await page.locator("#layerTitle").filter({ hasText: "已生成 1 个卡密" }).waitFor();
        await assertNoPageOverflow(page, `${viewport.width}x${viewport.height} batch result`);
        const resultBox = await page.locator(".dialog").boundingBox();
        assert(resultBox && resultBox.x >= -1 && resultBox.x + resultBox.width <= viewport.width + 1, "Batch result dialog is clipped horizontally.");
        await page.screenshot({ path: path.join(artifacts, `batch-result-${viewport.width}x${viewport.height}.png`) });
        await page.getByRole("button", { name: "我已保存，关闭" }).click();
      }
      assert.deepEqual(browserErrors, [], `${viewport.width}x${viewport.height} browser errors:\n${browserErrors.join("\n")}`);
      await context.close();
    }
    console.log(`CLOUD_ADMIN_TEST_PASS ${artifacts}`);
  } finally {
    await browser?.close();
    await stopProcessTree(worker);
    await assertPortReleased(port, "cloud admin port");
    await assertPortReleased(port + 10000, "cloud admin inspector port");
    await removeWithRetry(runtimeRoot);
    assertPathRemoved(runtimeRoot, "cloud admin runtime root");
    if (workerLog && process.env.BUSINESS_MANAGER_TEST_DEBUG === "1") console.error(workerLog);
  }
})().catch((error) => {
  fs.rmSync(runtimeRoot, { recursive: true, force: true });
  console.error(error);
  process.exit(1);
});
