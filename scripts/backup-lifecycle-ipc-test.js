const resourceDiagnostics = {};
const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { uniqueTestDir, removeDir, finalizeTestResources, closeTestApplication } = require("./test-paths");

function requireFromVendor(name) {
  try {
    return require(name);
  } catch (_error) {
    return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name));
  }
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const cwd = path.resolve(__dirname, "..");
const testUserData = uniqueTestDir("test-user-data-backup-ipc");
const testChromeUserData = uniqueTestDir("test-user-data-backup-ipc-chrome");
const exportDir = uniqueTestDir("test-export-backup-ipc");
const evidenceDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-backup-ipc-qa-'));
const sourceHashes = () => Object.fromEntries(['src/main.js', 'src/store/desktop-store.js', 'src/store.js', 'src/preload.js', 'src/renderer/app.js']
  .map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(cwd, file))).digest('hex')]));
const qa = { browser: 'Electron via Playwright; Browser plugin not available', sourceHashesBefore: sourceHashes(), screenshots: [], pageErrors: [], console: [] };

function clean() {
  for (const target of [testUserData, testChromeUserData, exportDir]) {
    try {
      removeDir(target);
    } catch (_error) {}
  }
}

async function login(page) {
  await page.waitForLoadState("domcontentloaded");
  await page.locator("#loginUsername").fill("admin");
  await page.locator("#loginPassword").fill("admin123");
  await page.locator("#loginForm button[type='submit']").click();
  await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 10000 });
}

async function mutate(page, action, payload) {
  return page.evaluate(async ({ action, payload }) => {
    const state = await window.desktopAPI.getAppState();
    return window.desktopAPI.mutateDatabase({
      action,
      payload,
      meta: { baseRevision: Number(state.__revision || 0) }
    });
  }, { action, payload });
}

function secretLikePaths(value, currentPath = "backup") {
  if (Array.isArray(value)) return value.flatMap((entry, index) => secretLikePaths(entry, `${currentPath}[${index}]`));
  if (!value || typeof value !== "object") return [];
  const blocked = /(api[-_]?key|authorization|token|secret|password|credential)/i;
  return Object.entries(value).flatMap(([key, entry]) => {
    const nextPath = `${currentPath}.${key}`;
    return [blocked.test(key) ? nextPath : null, ...secretLikePaths(entry, nextPath)].filter(Boolean);
  });
}

function decryptBackup(buffer, password) {
  const magic = Buffer.from("BMBACKUP-AES256-GCM-V1\n", "utf8");
  assert(buffer.subarray(0, magic.length).equals(magic), "Encrypted backup magic is invalid.");
  const metadataEnd = buffer.indexOf(10, magic.length);
  const metadata = JSON.parse(buffer.subarray(magic.length, metadataEnd).toString("utf8"));
  const salt = Buffer.from(metadata.salt, "base64");
  const iv = Buffer.from(metadata.iv, "base64");
  const key = crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(buffer.subarray(buffer.length - 16));
    return JSON.parse(Buffer.concat([
      decipher.update(buffer.subarray(metadataEnd + 1, buffer.length - 16)),
      decipher.final()
    ]).toString("utf8"));
  } finally {
    key.fill(0);
  }
}

(async () => {
  clean();
  let app;
  let primaryError = null, primaryFailed = false, successArgs = null;
  try {
    app = await electron.launch({
      executablePath: electronPath,
      args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${testChromeUserData}`, cwd],
      cwd,
      env: {
        ...process.env,
        BUSINESS_MANAGER_USER_DATA: testUserData,
        BUSINESS_MANAGER_EXPORT_DIR: exportDir,
        BUSINESS_MANAGER_DISABLE_GPU: "1",
        BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1"
      }
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    page.on('pageerror', error => qa.pageErrors.push(error.message));
    page.on('console', message => { if (['warn', 'error'].includes(message.type()) && qa.console.length < 100) qa.console.push({ level: message.type(), text: message.text() }); });
    await login(page);
    qa.url = page.url(); qa.title = await page.title();
    assert(qa.url.endsWith('/src/renderer/index.html') && qa.title, 'The real application page must be loaded.');

    const fixture = await page.evaluate(async () => {
      const state = await window.desktopAPI.getAppState();
      const products = await window.desktopAPI.queryDatabaseList({ module: 'goodsManage', page: 1, pageSize: 200 });
      const customers = await window.desktopAPI.queryDatabaseList({ module: 'customerManage', page: 1, pageSize: 20 });
      const goods = products.rows.find((row) => Number(row.stock || 0) > 0);
      const customer = customers.rows[0];
      const salesRep = (state.salesReps || [])[0];
      return {
        goodsId: goods?.id,
        customer: customer?.name,
        salesRep: salesRep?.name
      };
    });
    assert(fixture.goodsId && fixture.customer, "Backup IPC test requires a customer and an in-stock product.");

    const created = await mutate(page, "desktop-order-create", {
      customer: fixture.customer,
      salesRep: fixture.salesRep,
      items: [{ goodsId: fixture.goodsId, quantity: 1 }],
      remark: "backup lifecycle ipc test"
    });
    const orderNo = created?.result?.orderNo;
    const amount = Number(created?.result?.order?.payableAmount || 0);
    assert(orderNo && amount > 0, "Order creation did not return a payable order.");
    await mutate(page, "order-payment", { orderNo, cashAmount: amount, method: "转账" });
    await mutate(page, "desktop-order-delete", { orderNo, reason: "backup lifecycle ipc test" });

    const exported = await page.evaluate(() => window.desktopAPI.exportData());
    assert(exported?.path && fs.existsSync(exported.path), "Backup export did not create a file.");
    const backup = JSON.parse(fs.readFileSync(exported.path, "utf8"));
    assert.equal(backup.schemaVersion,8);
    assert.equal(backup.data,undefined,"Full backups must not expose an old-client data container.");
    const exportedOrder = (backup.snapshot.data?.orders || []).find((row) => row.orderNo === orderNo);
    assert(exportedOrder?.deletedAt, "The trash lifecycle metadata was not exported.");
    assert(
      (exportedOrder.paymentRecords || []).some((record) => record.reversal && Number(record.amount || 0) < 0),
      "The exported deleted order is missing its negative reversal payment."
    );
    const negativeAdjustment = (backup.snapshot.data?.financialAdjustments || []).find((row) => row.orderNo === orderNo && [
      row.salesAmount,
      row.cashAmount,
      row.returnDeduction,
      row.commissionDeduction,
      row.customerCommission,
      row.salesCommission
    ].some((value) => Number(value || 0) < 0));
    assert(negativeAdjustment, "Negative financial adjustments were not exported.");
    assert.deepEqual(secretLikePaths(backup.snapshot.ai), [], "AI backup contains a secret-like field.");

    const encrypted = await page.evaluate(() => window.desktopAPI.exportData({
      encrypted: true,
      password: "backup-encryption-test-123"
    }));
    assert(encrypted?.encrypted === true && /\.bmbackup$/i.test(encrypted.path) && fs.existsSync(encrypted.path), "Encrypted backup export did not create a .bmbackup file.");
    const encryptedBytes = fs.readFileSync(encrypted.path);
    assert(encryptedBytes.subarray(0, "BMBACKUP-AES256-GCM-V1\n".length).toString("utf8") === "BMBACKUP-AES256-GCM-V1\n", "Encrypted backup header is invalid.");
    assert(!encryptedBytes.includes(Buffer.from(orderNo, "utf8")), "Encrypted backup leaked a plaintext order number.");
    assert(!encryptedBytes.includes(Buffer.from("pbkdf2:", "utf8")), "Encrypted backup leaked plaintext password hashes.");
    const decryptedBackup = decryptBackup(encryptedBytes, "backup-encryption-test-123");
    assert((decryptedBackup.snapshot.data?.orders || []).some((row) => row.orderNo === orderNo), "Encrypted backup could not be decrypted back to the exported business data.");
    assert.throws(() => decryptBackup(encryptedBytes, "wrong-backup-password"), "An incorrect backup password should fail authenticated decryption.");

    const preview = await page.evaluate(async (payload) => {
      const state = await window.desktopAPI.getAppState();
      return window.desktopAPI.previewImport({ ...payload, baseRevision: Number(state.__revision || 0) });
    }, { ...backup, fileName: path.basename(exported.path) });
    const paymentDiagnostics = (backup.snapshot.data?.orders || []).map((row, index) => ({
      index,
      orderNo: row.orderNo,
      paidAmount: row.paidAmount,
      ordinaryPaymentTotal: (row.paymentRecords || [])
        .filter((record) => !record.reversal && !record.restoration)
        .reduce((sum, record) => sum + Number(record.amount ?? (Number(record.cashAmount || 0) + Number(record.returnDeduction || 0) + Number(record.commissionDeduction || 0))), 0),
      paymentRecords: (row.paymentRecords || []).map((record) => ({ amount: record.amount, reversal: Boolean(record.reversal), restoration: Boolean(record.restoration) }))
    }));
    assert.equal(preview.canCommit, true, `Round-trip preview was blocked: ${JSON.stringify({ blockers: preview.report?.blockingErrors || [], paymentDiagnostics })}`);
    const previousSession = await page.evaluate(async ({ previewToken, orderNo }) => {
      await window.desktopAPI.commitImport({ previewToken });
      try { await window.desktopAPI.queryDatabaseDetail({ module: 'orders', businessNo: orderNo }); return { allowed: true }; }
      catch (error) { return { allowed: false, message: String(error?.message || error) }; }
    }, { previewToken: preview.previewToken, orderNo });
    assert.equal(previousSession.allowed, false, 'An import must invalidate the prior authenticated session.');
    assert(/AUTH_REQUIRED|登录|恢复/.test(previousSession.message));
    await page.locator('#loginOverlay').waitFor({ state: 'visible' });
    const expiredScreenshot = path.join(evidenceDirectory, 'import-requires-new-login.png');
    await page.screenshot({ path: expiredScreenshot }); qa.screenshots.push(expiredScreenshot);
    await page.reload(); await login(page);
    const committed = await page.evaluate(async (orderNo) => {
      const order = await window.desktopAPI.queryDatabaseDetail({ module: 'orders', businessNo: orderNo });
      const adjustments = await window.desktopAPI.queryDatabaseList({ module: 'financialAdjustments', page: 1, pageSize: 100, filters: { orderNo } });
      return { orders: [order.row], financialAdjustments: adjustments.rows };
    }, orderNo);
    assert((committed.orders || []).some((row) => row.orderNo === orderNo && row.deletedAt), "Committed import lost the trash order.");
    assert((committed.financialAdjustments || []).some((row) => row.orderNo === orderNo && Number(row.cashAmount || 0) < 0), "Committed import lost financial adjustments.");
    const restoredScreenshot = path.join(evidenceDirectory, 'restored-after-login.png');
    await page.screenshot({ path: restoredScreenshot }); qa.screenshots.push(restoredScreenshot);

    const blocked = await page.evaluate(async ({ data, ai }) => {
      const state = await window.desktopAPI.getAppState();
      const missingUsers = structuredClone(data);
      missingUsers.users = [];
      const missingRole = structuredClone(data);
      const protectedRoleId = Number(state.settings?.systemAdminRoleId || 0);
      missingRole.roles = (missingRole.roles || []).filter((row) => Number(row.id) !== protectedRoleId);
      const run = async (nextData) => window.desktopAPI.previewImport({
        data: nextData,
        ai,
        baseRevision: Number((await window.desktopAPI.getAppState()).__revision || 0)
      });
      return { missingUsers: await run(missingUsers), missingRole: await run(missingRole) };
    }, { data: backup.snapshot.data, ai: backup.snapshot.ai });
    assert.equal(blocked.missingUsers.canCommit, false, "A backup without an enabled system administrator must be blocked.");
    assert.equal(blocked.missingRole.canCommit, false, "A backup without the protected administrator role must be blocked.");
    assert(blocked.missingUsers.report.blockingErrors.some((message) => /administrator/i.test(message)), "Missing-admin preview did not explain the blocker.");
    assert(blocked.missingRole.report.blockingErrors.some((message) => /administrator role/i.test(message)), "Missing-role preview did not explain the blocker.");

    const limitedRole = await mutate(page, "desktop-role-save", {
      name: "Backup Import Operator",
      code: "backup_import_operator",
      scope: "全部",
      permissions: ["dataManage"]
    });
    const limitedRoleId = limitedRole?.result?.id;
    assert(limitedRoleId, "Could not create the limited import test role.");
    await mutate(page, "desktop-user-save", {
      nickname: "Backup Import Operator",
      username: "backup_operator",
      password: "backup-test-123",
      roleId: limitedRoleId,
      status: "启用"
    });
    const limitedExport = await page.evaluate(() => window.desktopAPI.exportData());
    const limitedBackup = JSON.parse(fs.readFileSync(limitedExport.path, "utf8"));
    await page.evaluate(() => window.desktopAPI.logout());
    await page.reload();
    await page.locator("#loginUsername").fill("backup_operator");
    await page.locator("#loginPassword").fill("backup-test-123");
    await page.locator("#loginForm button[type='submit']").click();
    await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 10000 });
    const limitedImportChecks = await page.evaluate(async (backup) => {
      const {data,ai}=backup.snapshot;
      const preview = async (nextData, complete=false) => {
        try {
          const state = await window.desktopAPI.getAppState();
          const value = await window.desktopAPI.previewImport({ ...(complete?backup:{data:nextData,ai}), baseRevision: Number(state.__revision || 0) });
          return { ok: true, canCommit: value.canCommit };
        } catch (error) {
          return { ok: false, code: error?.code || "", message: String(error?.message || error) };
        }
      };
      const changedAuth = structuredClone(data);
      const operator = changedAuth.users.find((row) => row.username === "backup_operator");
      operator.nickname = "Forged Operator Identity";
      return { unchanged: await preview(data,true), changedAuth: await preview(changedAuth) };
    }, limitedBackup);
    assert.equal(limitedImportChecks.unchanged.ok, true, "A data manager must still be able to preview a backup that does not change users or roles. "+JSON.stringify(limitedImportChecks.unchanged));
    assert.equal(limitedImportChecks.unchanged.canCommit, true, "An unchanged limited-user backup should be committable.");
    assert.equal(limitedImportChecks.changedAuth.ok, false, "A non-administrator data manager must not import authentication changes.");
    assert(/FORBIDDEN_IMPORT_AUTH_STATE/.test(limitedImportChecks.changedAuth.code)
      || /only system administrators|只有系统管理员/i.test(limitedImportChecks.changedAuth.message),
    "The limited import rejection did not explain the system-administrator requirement.");

    assert.deepEqual(qa.pageErrors, [], 'The restore/relogin flow must not raise renderer JavaScript errors.');
    qa.passed = true;
    successArgs = ["BACKUP_LIFECYCLE_IPC_TEST_PASS", evidenceDirectory];
  } catch (error) {
    primaryError = error; primaryFailed = true;
    throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics,
      error: primaryError, failed: primaryFailed, close: [() => app ? closeTestApplication(app) : undefined],
      cleanup: () => { removeDir(testUserData); removeDir(testChromeUserData); removeDir(exportDir); }, evidence: qa,
      saveEvidence: () => {
        qa.sourceHashesAfter = sourceHashes();
        fs.writeFileSync(path.join(evidenceDirectory, 'report.json'), JSON.stringify(qa, null, 2) + '\n');
      }
    });
    if (successArgs) console.log(...successArgs);
  }
})().catch((error) => {
  console.error(error);
  for (const closeError of resourceDiagnostics.closeErrors || error?.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || error?.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exit(1);
});
