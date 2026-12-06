const path = require("path");
const { spawnSync } = require("child_process");

const root = path.resolve(__dirname, "..");
const result = spawnSync(process.execPath, [path.join(__dirname, "build-nsis.js"), "--allow-unsigned"], {
  cwd: root,
  env: {
    ...process.env,
    BUSINESS_MANAGER_NSIS_TEST_GUID: "7f351662-cf5c-47fb-84e6-a6ed95c13407"
  },
  stdio: "inherit",
  windowsHide: true
});
process.exit(result.status ?? 1);
