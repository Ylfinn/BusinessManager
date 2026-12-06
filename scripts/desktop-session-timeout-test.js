const resourceDiagnostics = {};
const assert = require("assert");
const path = require("path");
const { uniqueTestDir, removeDir, finalizeTestResources, closeTestApplication } = require("./test-paths");

function requireFromVendor(name) {
  try { return require(name); }
  catch (_error) { return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name)); }
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const cwd = path.resolve(__dirname, "..");
const testUserData = uniqueTestDir("test-user-data-session-timeout");
const testChromeUserData = uniqueTestDir("test-user-data-session-timeout-chrome");

function clean() {
  for (const target of [testUserData, testChromeUserData]) {
    try { removeDir(target); } catch (_error) {}
  }
}

(async () => {
  clean();
  let app;  let primaryError = null, primaryFailed = false, successArgs = null;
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
        BUSINESS_MANAGER_DESKTOP_SESSION_IDLE_MS: "500",
        BUSINESS_MANAGER_DESKTOP_SESSION_ABSOLUTE_MS: "5000"
      }
    });
  
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await page.locator("#loginUsername").fill("admin");
    await page.locator("#loginPassword").fill("admin123");
    await page.locator("#loginForm button[type='submit']").click();
    await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 10000 });

    const result = await page.evaluate(async () => {
      let eventPayload = null;
      let requestIssued = false, expirationBeforeRequest = false;
      const dispose = window.desktopAPI.onSessionExpired((payload) => { eventPayload = payload; if (!requestIssued) expirationBeforeRequest = true; });
      await new Promise((resolve) => setTimeout(resolve, 750));
      let rejected = false;
      let errorText = "";
      try {
        requestIssued = true;
        await window.desktopAPI.getAppState();
      } catch (error) {
        rejected = true;
        errorText = `${error?.code || ""} ${error?.message || error}`;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      dispose?.();
      return {
        rejected,
        errorText,
        expirationBeforeRequest,
        authenticatedAfterExpiration: Boolean((await window.desktopAPI.getSession())?.authenticated),
        eventMessage: eventPayload?.message || "",
        loginVisible: Boolean(document.getElementById("loginOverlay"))
      };
    });

    assert.equal(result.rejected, true, "An idle desktop session should be rejected.");
    // Another secured initialization request may detect expiration first. IPC
    // notification delivery is asynchronous, so either exact auth rejection is
    // valid; the expired notification and unauthenticated state remain required.
    assert(/\b(?:AUTH_REQUIRED|SESSION_EXPIRED)\b/.test(result.errorText),
      "A post-expiration read must receive the precise missing/expired-session rejection.");
    assert(result.eventMessage.includes("登录已过期"), "Renderer did not receive the session-expired notification.");
    assert.equal(result.loginVisible, true, "Expired desktop session should return the UI to login.");
    assert.equal(result.authenticatedAfterExpiration, false, 'Expired session cannot remain authenticated');
    successArgs = ["DESKTOP_SESSION_TIMEOUT_TEST_PASS"];
  } catch (error) {
    primaryError = error; primaryFailed = true;
    throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics,
      error: primaryError, failed: primaryFailed, close: [() => app ? closeTestApplication(app) : undefined],
      cleanup: () => { removeDir(testUserData); removeDir(testChromeUserData); }
    });
    if (successArgs) console.log(...successArgs);
  }
})().catch((error) => {
  console.error(error);
  for (const closeError of resourceDiagnostics.closeErrors || error?.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || error?.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exit(1);
});
