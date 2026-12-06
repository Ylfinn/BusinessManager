const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

(async () => {
  const licenses = await import(pathToFileURL(path.join(__dirname, "..", "cloud", "worker", "src", "licenses.js")).href);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map((value) => licenses.transferCooldownSeconds(value)), [0, 300, 600, 1200, 1800, 3600, 3600]);
  const migration = fs.readFileSync(path.join(__dirname, "..", "cloud", "worker", "migrations", "0008_device_transfer_policy.sql"), "utf8");
  assert(migration.includes("device_transfer_event"), "Rolling transfer migration must persist account events.");
  assert(migration.includes("datetime('now', '-24 hours')"), "Legacy transfer migration must use the 24-hour window.");
  const source = fs.readFileSync(path.join(__dirname, "..", "cloud", "worker", "src", "licenses.js"), "utf8");
  assert(source.includes("TRANSFER_WINDOW_MS = 24 * 60 * 60 * 1000"), "Runtime policy must use a rolling 24-hour window.");
  assert(source.includes("cooldownSeconds"), "Transfer cooldown errors must expose machine-readable duration.");
  assert(source.includes("transfer_available_at = ?") && source.includes("transfer_available_at = ? AND deactivated_at = ?"), "Concurrent self-unbinds must claim the device row with a request marker before inserting an event.");
  console.log("DEVICE_TRANSFER_ROLLING_TEST_PASS");
})().catch((error) => { console.error(error.stack || error); process.exit(1); });
