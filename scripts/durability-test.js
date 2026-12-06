const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const cwd = path.resolve(__dirname, "..");
const electronPath = require(path.join(cwd, "vendor", "test-runner", "node_modules", "electron"));
const fixture = path.join(__dirname, "durability-electron-fixture.js");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-durability-"));

try {
  const result = spawnSync(electronPath, [fixture], {
    cwd,
    env: {
      ...process.env,
      BUSINESS_MANAGER_USER_DATA: root,
      BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1",
      BUSINESS_MANAGER_DISABLE_GPU: "1"
    },
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) throw new Error(`Durability Electron fixture failed with exit code ${result.status}.`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
