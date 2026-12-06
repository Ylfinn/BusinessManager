const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { assertPathRemoved, assertPortReleased } = require("./cloud-test-cleanup");

const root = path.resolve(__dirname, "..");
const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-cloud-parallel-"));

function run(label, script, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, script)], {
      cwd: root,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(`${label} failed with exit code ${code}\n${output.slice(-12000)}`));
    });
  });
}

(async () => {
  try {
    const [serviceOutput, adminOutput] = await Promise.all([
      run("cloud service", "cloud-service-test.js", { BUSINESS_MANAGER_CLOUD_SERVICE_PORT: "18731" }),
      run("cloud admin", "cloud-admin-test.js", {
        BUSINESS_MANAGER_CLOUD_ADMIN_PORT: "20731",
        BUSINESS_MANAGER_CLOUD_ADMIN_SCREENSHOT_DIR: path.join(runtimeRoot, "admin-artifacts")
      })
    ]);
    assert(serviceOutput.includes("CLOUD_SERVICE_TEST_PASS"));
    assert(adminOutput.includes("CLOUD_ADMIN_TEST_PASS"));
    await Promise.all([
      assertPortReleased(18731, "parallel cloud service port"),
      assertPortReleased(28731, "parallel cloud service inspector port"),
      assertPortReleased(20731, "parallel cloud admin port"),
      assertPortReleased(30731, "parallel cloud admin inspector port")
    ]);
  } finally {
    fs.rmSync(runtimeRoot, { recursive: true, force: true });
    assertPathRemoved(runtimeRoot, "parallel cloud runtime root");
  }
  console.log("CLOUD_PARALLEL_TEST_PASS");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
