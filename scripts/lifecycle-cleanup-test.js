const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { createLifecycleRegistry } = require("../src/lifecycle-registry");

(async () => {
  const cleanupOrder = [];
  const cleanupErrors = [];
  let timerFired = false;
  const lifecycle = createLifecycleRegistry({
    onCleanupError: (error, label) => cleanupErrors.push({ error, label })
  });

  lifecycle.setTimeout(() => { timerFired = true; }, 1000, "test-timeout");
  lifecycle.setInterval(() => { timerFired = true; }, 1000, "test-interval");
  lifecycle.registerCleanup("first", async () => { cleanupOrder.push("first"); });
  lifecycle.registerCleanup("failing", async () => {
    cleanupOrder.push("failing");
    throw new Error("expected cleanup failure");
  });
  lifecycle.registerCleanup("last", async () => { cleanupOrder.push("last"); });

  assert.deepStrictEqual(lifecycle.stats(), { disposed: false, timerCount: 2, cleanupCount: 3 });
  const disposed = await lifecycle.dispose();
  assert.deepStrictEqual(cleanupOrder, ["last", "failing", "first"], "Cleanups should run in reverse registration order and continue after errors.");
  assert.strictEqual(disposed.clearedTimers, 2);
  assert.strictEqual(disposed.completedCleanups, 2);
  assert.strictEqual(disposed.errors.length, 1);
  assert.strictEqual(cleanupErrors[0]?.label, "failing");
  assert.deepStrictEqual(lifecycle.stats(), { disposed: true, timerCount: 0, cleanupCount: 0 });
  assert.strictEqual(await lifecycle.dispose(), disposed, "Lifecycle disposal should be idempotent.");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.strictEqual(timerFired, false, "Disposed timers must not fire.");

  const mainSource = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
  assert(mainSource.includes('const { createLifecycleRegistry } = require("./lifecycle-registry")'));
  assert(mainSource.includes('lifecycle.registerCleanup("rate-limiter", () => disposeRateLimiter())'));
  assert(/lifecycle\.registerCleanup\("application-resources", async \(\) => \{[\s\S]*await mobileServer\?\.stop\?\.\(\)/.test(mainSource), "Application cleanup must await the mobile server stop.");
  assert(/app\.on\("before-quit", \(event\) => \{[\s\S]*event\.preventDefault\(\)/.test(mainSource), "Before-quit must pause exit for asynchronous cleanup.");
  assert(mainSource.includes("const result = await lifecycle.dispose();"), "Before-quit must await the lifecycle registry.");
  assert(!/(^|[^.\w])setInterval\(/m.test(mainSource), "Main-process intervals should be owned by the lifecycle registry.");
  [
    "mutation-lock-cleanup",
    "desktop-session-cleanup",
    "import-preview-cleanup",
    "automatic-backup",
    "cloud-license-validation",
    "cloud-license-monitor",
    "update-check",
    "ai-reminder-scan"
  ].forEach((label) => assert(mainSource.includes(`"${label}"`), `${label} should be registered for lifecycle cleanup.`));

  console.log("LIFECYCLE_CLEANUP_TEST_PASS");
})().catch((error) => {
  console.error(error.stack || error);
  process.exit(1);
});
