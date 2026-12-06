const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createCloudBackupService } = require("../src/cloud-backup");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-cloud-backup-"));
const tempRoot = path.join(root, "cloud-backup-temp");
let nextResponse = null;
let restoreCalls = 0;

function response(body, declaredBytes) {
  const headers = {};
  if (declaredBytes !== undefined) headers["x-backup-original-bytes"] = String(declaredBytes);
  return new Response(body, { headers });
}

function assertNoRestoreTemps() {
  const files = fs.existsSync(tempRoot) ? fs.readdirSync(tempRoot) : [];
  assert.equal(files.filter((name) => name.startsWith("restore-")).length, 0, "Failed restores must remove their temporary database file.");
}

async function run() {
  const cloudService = {
    device: { installId: "install-test" },
    enabled: () => true,
    status: () => ({ active: true }),
    hasFeature: (feature) => feature === "backup",
    request: async () => nextResponse
  };
  const service = createCloudBackupService({
    cloudService,
    config: { cloud: { maxBackupOriginalBytes: 8 } },
    userDataPath: root,
    appVersion: "1.0.0",
    restoreDatabaseFile: async (filePath) => {
      restoreCalls += 1;
      return { bytes: fs.readFileSync(filePath) };
    }
  });

  nextResponse = response(Buffer.from("1234"), 4);
  assert((await service.restore("valid")).bytes.equals(Buffer.from("1234")));
  assert.equal(restoreCalls, 1);
  assertNoRestoreTemps();

  let released;
  nextResponse=response(new ReadableStream({start(controller){released=controller;controller.enqueue(Buffer.from("12"));}}),4);
  const cancellation=new AbortController();
  const canceledRestore=service.restore("canceled",{signal:cancellation.signal});
  let timeout;
  const rejected=assert.rejects(Promise.race([canceledRestore,new Promise((_resolve,reject)=>{timeout=setTimeout(()=>reject(new Error("CANCEL_DID_NOT_SETTLE")),2000);})]),error=>error.message!=="CANCEL_DID_NOT_SETTLE");
  await new Promise(resolve=>setTimeout(resolve,20));cancellation.abort();await rejected;clearTimeout(timeout);
  assert.equal(restoreCalls,1);assertNoRestoreTemps();
  nextResponse=response(Buffer.from("1234"),4);let validations=0;
  await assert.rejects(service.restore("expired-after-body",{assertContext(){if(++validations>=3)throw new Error("STALE_RESTORE_SESSION");}}),/STALE_RESTORE_SESSION/);
  assert.equal(restoreCalls,1);assertNoRestoreTemps();

  for (const invalidDeclared of [undefined, "invalid", 0, 9]) {
    nextResponse = response(Buffer.from("1234"), invalidDeclared);
    await assert.rejects(() => service.restore("invalid-size"), (error) => error?.code === "CLOUD_BACKUP_SIZE_INVALID");
    assert.equal(restoreCalls, 1, "Invalid size headers must not enter the database restore path.");
    assertNoRestoreTemps();
  }

  nextResponse = response(Buffer.from("123"), 4);
  await assert.rejects(() => service.restore("short"), (error) => error?.code === "CLOUD_BACKUP_SIZE_MISMATCH");
  assert.equal(restoreCalls, 1);
  assertNoRestoreTemps();

  nextResponse = response(Buffer.from("12345"), 4);
  await assert.rejects(() => service.restore("long"), (error) => error?.code === "CLOUD_BACKUP_SIZE_MISMATCH");
  assert.equal(restoreCalls, 1);
  assertNoRestoreTemps();

  nextResponse = response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from("12"));
      controller.error(new Error("network interrupted"));
    }
  }), 4);
  await assert.rejects(() => service.restore("interrupted"));
  assert.equal(restoreCalls, 1);
  assertNoRestoreTemps();

  const originalFetch = global.fetch;
  const v1PackagePath = path.join(root, "legacy.bmrestore");
  const v2PackagePath = path.join(root, "leased.bmrestore");
  const v3PackagePath = path.join(root, "header.bmrestore");
  fs.writeFileSync(v1PackagePath, JSON.stringify({ format: "BMRESTORE-V1", apiBaseUrl: "https://restore.example", token: "legacy", backupId: "legacy" }));
  fs.writeFileSync(v2PackagePath, JSON.stringify({ format: "BMRESTORE-V2", apiBaseUrl: "https://restore.example", token: "leased", backupId: "leased" }));
  fs.writeFileSync(v3PackagePath, JSON.stringify({ format: "BMRESTORE-V3", apiBaseUrl: "https://restore.example", token: "header-token", backupId: "header" }));
  const fetched = [];
  global.fetch = async (url, options = {}) => {
    fetched.push({ url: String(url), method: options.method || "GET", authorization: options.headers?.Authorization });
    if (String(url).endsWith("/complete")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    return response(Buffer.from("1234"), 4);
  };
  try {
    assert((await service.restorePackage(v1PackagePath)).bytes.equals(Buffer.from("1234")));
    assert((await service.restorePackage(v2PackagePath)).bytes.equals(Buffer.from("1234")));
    assert((await service.restorePackage(v3PackagePath)).bytes.equals(Buffer.from("1234")));
  } finally {
    global.fetch = originalFetch;
  }
  assert.equal(restoreCalls, 4);
  assert.equal(fetched.filter((item) => item.url.endsWith("/complete")).length, 2);
  const v3Requests = fetched.filter((item) => item.url.includes("/v3/"));
  assert.equal(v3Requests.length, 2);
  assert(v3Requests.every((item) => !item.url.includes("header-token") && item.authorization === "Bearer header-token"));
  assertNoRestoreTemps();

  console.log("CLOUD_BACKUP_TEST_PASS");
}

run().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
}).finally(() => {
  fs.rmSync(root, { recursive: true, force: true });
});
