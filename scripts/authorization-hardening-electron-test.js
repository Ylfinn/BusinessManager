const fs = require("fs");
const path = require("path");
const { uniqueTestDir, removeDir, withTimeout } = require("./test-paths");

function requireFromVendor(name) {
  try { return require(name); } catch (_error) { return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name)); }
}

function assert(condition, message, detail = null) {
  if (!condition) throw new Error(`${message}${detail ? `\n${JSON.stringify(detail, null, 2)}` : ""}`);
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const cwd = process.cwd();
const userData = uniqueTestDir("test-user-data-authorization-hardening");
const chromeData = uniqueTestDir("test-user-data-authorization-hardening-chrome");
const outputDirectory = uniqueTestDir("test-output-authorization-hardening");
removeDir(userData);
removeDir(chromeData);
removeDir(outputDirectory);
fs.mkdirSync(outputDirectory, { recursive: true });

async function login(page, username, password) {
  return page.evaluate(({ username, password }) => window.desktopAPI.login({ username, password }), { username, password });
}

async function logout(page) {
  return page.evaluate(() => window.desktopAPI.logout());
}

async function mutate(page, action, payload, revision = null) {
  return page.evaluate(async ({ action, payload, revision }) => {
    const baseRevision = revision === null
      ? Number((await window.desktopAPI.getAppState()).__revision || 0)
      : Number(revision);
    return window.desktopAPI.mutateDatabase({ action, payload, meta: { baseRevision } });
  }, { action, payload, revision });
}

async function rejected(page, action, payload, revision = null) {
  try {
    await mutate(page, action, payload, revision);
    return { rejected: false };
  } catch (error) {
    return { rejected: true, code: error?.code || "", message: error?.message || String(error) };
  }
}

function isExpectedBusinessValidation(result, codes, message) {
  if (!result.rejected) return false;
  const actualCode = String(result.code || "");
  if (actualCode && !codes.includes(actualCode)) return false;
  let detail = String(result.message || "").split(/\r?\n/, 1)[0];
  detail = detail.replace(/^page\.evaluate(?:Handle)?:\s*/, "").replace(/^Error:\s*/, "");
  detail = detail.replace(/^Error invoking remote method ['"]db:mutate['"]:\s*/, "").replace(/^Error:\s*/, "");
  const encoded = detail.match(/^\[([A-Z][A-Z0-9_]+)\]\s*(.*)$/) || detail.match(/^([A-Z][A-Z0-9_]+):\s*(.*)$/);
  if (encoded) {
    if (!codes.includes(encoded[1])) return false;
    detail = encoded[2];
  }
  return new RegExp(`^(?:${message.source})[。.]?$`, message.flags.replace(/[gy]/g, "")).test(detail);
}

(async () => {
  let primaryError = null;
  const app = await electron.launch({
    executablePath: electronPath,
    args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${chromeData}`, cwd],
    cwd,
    env: {
      ...process.env,
      BUSINESS_MANAGER_USER_DATA: userData,
      BUSINESS_MANAGER_DISABLE_GPU: "1",
      BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1",
      BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: "1",
      BUSINESS_MANAGER_EXPORT_DIR: outputDirectory
    }
  });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    // The preload API exists before the renderer finishes its initial ledger
    // bootstrap. Direct IPC login at that point races the first generation
    // notification; wait for the actual user-facing login readiness boundary.
    await page.locator('#loginForm').waitFor({ state: 'visible' });
    await login(page, "admin", "admin123");
    const initialState = await page.evaluate(() => window.desktopAPI.getAppState());
    const protectedRoleId = Number(initialState.settings.systemAdminRoleId);
    const protectedUser = initialState.users.find((user) => Number(user.roleId) === protectedRoleId);
    assert(protectedUser, "Protected administrator fixture is missing.");

    const suffix = Date.now();
    const roleResult = await mutate(page, "desktop-role-save", {
      name: `Delegated security manager ${suffix}`,
      code: `delegated_security_${suffix}`,
      scope: "全部",
      permissions: ["userManage", "roleManage", "auditLog", "orderManage", "dataManage"]
    });
    const delegatedUsername = `delegated_${suffix}`;
    const delegatedPassword = "Delegated-test-123";
    const userResult = await mutate(page, "desktop-user-save", {
      nickname: "Delegated security manager",
      username: delegatedUsername,
      password: delegatedPassword,
      roleId: roleResult.result.id,
      status: "启用"
    });
    const auditOnlyRole = await mutate(page, "desktop-role-save", {
      name: `Audit only ${suffix}`,
      code: `audit_only_${suffix}`,
      scope: "全部",
      permissions: ["auditLog"]
    });
    const auditOnlyUsername = `audit_only_${suffix}`;
    const auditOnlyPassword = "Audit-only-test-123";
    await mutate(page, "desktop-user-save", {
      nickname: "Audit only user",
      username: auditOnlyUsername,
      password: auditOnlyPassword,
      roleId: auditOnlyRole.result.id,
      status: "启用"
    });
    const commissionOpsRole = await mutate(page, "desktop-role-save", {
      name: `Commission operations ${suffix}`,
      code: `commission_operations_${suffix}`,
      scope: "全部",
      permissions: [
        "commissionRuleManage",
        "commissionPeriodReview",
        "commissionPayableSettle",
        "commissionAdjustmentManage",
        "customerManage"
      ]
    });
    const commissionOpsUsername = `commission_operations_${suffix}`;
    const commissionOpsPassword = "Commission-operations-123";
    await mutate(page, "desktop-user-save", {
      nickname: "Commission operations",
      username: commissionOpsUsername,
      password: commissionOpsPassword,
      roleId: commissionOpsRole.result.id,
      status: "启用"
    });
    const commissionFinanceRole = await mutate(page, "desktop-role-save", {
      name: `Commission finance settlement ${suffix}`,
      code: `commission_finance_${suffix}`,
      scope: "全部",
      permissions: ["commissionPayableSettle", "financeEntry"]
    });
    const commissionFinanceUsername = `commission_finance_${suffix}`;
    const commissionFinancePassword = "Commission-finance-123";
    await mutate(page, "desktop-user-save", {
      nickname: "Commission finance settlement",
      username: commissionFinanceUsername,
      password: commissionFinancePassword,
      roleId: commissionFinanceRole.result.id,
      status: "启用"
    });
    const exportedBackup = await page.evaluate(() => window.desktopAPI.exportData());
    const completeBackup = JSON.parse(fs.readFileSync(exportedBackup.path, "utf8"));
    const changedAuthBackup = { data:completeBackup.snapshot.data,ai:completeBackup.snapshot.ai };
    const changedDelegatedUser = changedAuthBackup.data.users.find((user) => Number(user.id) === Number(userResult.result.id));
    changedDelegatedUser.remark = "unauthorized imported authentication change";
    await logout(page);
    await login(page, delegatedUsername, delegatedPassword);

    const resetDenied = await rejected(page, "desktop-user-reset-password", { id: protectedUser.id });
    assert(resetDenied.rejected && /AUTHORIZATION_ESCALATION_DENIED|只有系统管理员/.test(`${resetDenied.code} ${resetDenied.message}`),
      "Delegated user manager must not reset a protected administrator.", resetDenied);
    const roleDenied = await rejected(page, "desktop-role-save", {
      name: `Escalated role ${suffix}`,
      code: `escalated_${suffix}`,
      scope: "全部",
      permissions: ["roleManage", "financeExport"]
    });
    assert(roleDenied.rejected && /AUTHORIZATION_ESCALATION_DENIED|不能授予/.test(`${roleDenied.code} ${roleDenied.message}`),
      "Delegated role manager must not grant a permission they do not possess.", roleDenied);
    const importDenied = await page.evaluate(async (backup) => {
      try {
        const state = await window.desktopAPI.getAppState();
        await window.desktopAPI.previewImport({ data: backup.data, ai: backup.ai, finance: backup.finance, fileName: "changed-auth-backup.json", baseRevision: Number(state.__revision || 0) });
        return { rejected: false };
      } catch (error) {
        return { rejected: true, code: error?.code || "", message: error?.message || String(error) };
      }
    }, changedAuthBackup);
    assert(importDenied.rejected && /FORBIDDEN_IMPORT_AUTH_STATE|只有系统管理员/.test(`${importDenied.code} ${importDenied.message}`),
      "A non-administrator must not import a backup that changes users or roles.", importDenied);

    await logout(page);
    await login(page, auditOnlyUsername, auditOnlyPassword);
    const permissionDenied = await rejected(page, "desktop-user-reset-password", { id: protectedUser.id });
    assert(permissionDenied.rejected && /FORBIDDEN|没有执行/.test(`${permissionDenied.code} ${permissionDenied.message}`),
      "A user without userManage must be rejected at the IPC permission boundary.", permissionDenied);

    const currentMonth = require('../src/shared/customer-commission').businessDate(new Date(), 'Africa/Lagos').slice(0, 7);
    const forbiddenCommissionMutations = [
      ["desktop-commission-rule-save", {
        name: "Forbidden commission rule",
        type: "order_tier",
        currencyCode: "NGN",
        basis: "actual_payment",
        tierAlgorithm: "volume",
        fulfillmentType: "monthly",
        tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 5 }]
      }],
      ["desktop-commission-period-generate", { period: currentMonth, reason: "forbidden period generation" }],
      ["desktop-commission-payable-settle", { payableId: 999999, paymentChannel: "external", reason: "forbidden payable settlement" }],
      ["desktop-commission-adjustment-save", {
        customerId: 999999,
        currencyCode: "NGN",
        amount: 100,
        period: currentMonth,
        reason: "forbidden adjustment"
      }],
      ["desktop-commission-customer-merge", {
        sourceCustomerId: 999998,
        targetCustomerId: 999999,
        reason: "forbidden customer merge"
      }]
    ];
    for (const [action, payload] of forbiddenCommissionMutations) {
      const denial = await rejected(page, action, payload);
      assert(denial.rejected && /FORBIDDEN|没有执行|全部权限/.test(`${denial.code} ${denial.message}`),
        `${action} must be rejected at the IPC permission boundary.`, denial);
    }

    const auditResult = await page.evaluate(() => window.desktopAPI.queryDatabaseList({ module: "auditLog", page: 1, pageSize: 100 }));
    const deniedAudits = (auditResult.rows || []).filter((row) => row.action === "authorization-change-denied");
    assert(deniedAudits.length >= 4 && deniedAudits.some((row) => row.entityType === "backup"),
      "Rejected high-risk authentication changes and backup imports must create security audit rows.", auditResult.rows);
    assert(deniedAudits.every((row) => !JSON.stringify(row).includes(delegatedPassword)
      && !/\"(?:password|passwordHash|credential)\"\s*:/i.test(JSON.stringify(row))),
      "Authorization-denial audits must not contain passwords or credential material.", deniedAudits);

    await logout(page);
    await login(page, commissionOpsUsername, commissionOpsPassword);
    const commissionRuleDraft = await mutate(page, "desktop-commission-rule-save", {
      name: `Authorized commission rule ${suffix}`,
      type: "order_tier",
      currencyCode: "NGN",
      basis: "actual_payment",
      tierAlgorithm: "volume",
      fulfillmentType: "monthly",
      tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 5 }]
    });
    assert(commissionRuleDraft.result?.versionId,
      "commissionRuleManage must authorize action-scoped rule draft creation.", commissionRuleDraft);

    const authorizedValidationProbes = [
      ["desktop-commission-period-generate", { period: currentMonth, reason: "authorized validation probe" }, ["COMMISSION_PERIOD_NOT_ENDED", "COMMISSION_PERIOD_NOT_CLOSED"], /只能为已经结束的自然月生成佣金应付单|当前佣金周期尚未关闭/],
      ["desktop-commission-payable-settle", { payableId: 999999, paymentChannel: "external", reason: "authorized validation probe" }, ["COMMISSION_PAYABLE_NOT_FOUND"], /佣金应付单不存在/],
      ["desktop-commission-adjustment-save", {
        customerId: 999999,
        currencyCode: "NGN",
        amount: 100,
        period: currentMonth,
        reason: "authorized validation probe"
      }, ["CUSTOMER_NOT_FOUND"], /客户不存在/],
      ["desktop-commission-customer-merge", {
        sourceCustomerId: 999998,
        targetCustomerId: 999999,
        reason: "authorized validation probe"
      }, ["CUSTOMER_NOT_FOUND"], /被合并客户或目标客户不存在/]
    ];
    for (const [action, payload, codes, message] of authorizedValidationProbes) {
      const result = await rejected(page, action, payload);
      assert(isExpectedBusinessValidation(result, codes, message),
        `${action} should pass IPC authorization and reach business validation.`, result);
    }
    const financePermissionDenied = await rejected(page, "desktop-commission-payable-settle", {
      payableId: 999999,
      paymentChannel: "finance_account",
      financeAccountId: 999999,
      reason: "finance permission probe"
    });
    assert(financePermissionDenied.rejected && /financeEntry|资金收支登记权限/.test(`${financePermissionDenied.code} ${financePermissionDenied.message}`),
      "System-account commission settlement must require financeEntry in addition to commissionPayableSettle.", financePermissionDenied);

    await logout(page);
    await login(page, commissionFinanceUsername, commissionFinancePassword);
    const financeAuthorizedValidation = await rejected(page, "desktop-commission-payable-settle", {
      payableId: 999999,
      paymentChannel: "finance_account",
      financeAccountId: 999999,
      reason: "authorized finance validation probe"
    });
    assert(isExpectedBusinessValidation(financeAuthorizedValidation, ["COMMISSION_PAYABLE_NOT_FOUND"], /佣金应付单不存在/)
      && !/financeEntry|资金收支登记权限/.test(`${financeAuthorizedValidation.code} ${financeAuthorizedValidation.message}`),
    "A user with commissionPayableSettle and financeEntry must reach payable business validation.", financeAuthorizedValidation);

    await logout(page);
    await login(page, delegatedUsername, delegatedPassword);
    const restoreDenied = await rejected(page, "desktop-order-restore", { orderNo: "SO-NOT-REACHED" });
    assert(restoreDenied.rejected && /FORBIDDEN|全部权限/.test(`${restoreDenied.code} ${restoreDenied.message}`),
      "Order restore must be rejected before business lookup when orderMoney is missing.", restoreDenied);

    await logout(page);
    await login(page, "admin", "admin123");
    const reset = await mutate(page, "desktop-user-reset-password", { id: userResult.result.id });
    assert(reset.result.temporaryPassword, "Administrator password reset must return a one-time temporary password.");
    await logout(page);
    const temporarySession = await login(page, delegatedUsername, reset.result.temporaryPassword);
    assert(temporarySession.mustChangePassword === true, "Temporary-password login must enter forced-change mode.", temporarySession);
    assert(Number.isSafeInteger(temporarySession.revision) && temporarySession.revision >= 0,
      "A forced-change login must provide the authenticated revision without loading business data.", temporarySession);
    const businessReadDenied = await page.evaluate(async () => {
      try { await window.desktopAPI.getAppState(); return { rejected: false }; }
      catch (error) { return { rejected: true, code: error?.code || "", message: error?.message || String(error) }; }
    });
    assert(businessReadDenied.rejected && /PASSWORD_CHANGE_REQUIRED/.test(`${businessReadDenied.code} ${businessReadDenied.message}`),
      "Forced-change sessions must not load business state.", businessReadDenied);
    const forcedBusinessWriteDenied = await rejected(page, "desktop-goods-save", { name: "Must not be created" }, temporarySession.revision);
    assert(forcedBusinessWriteDenied.rejected && /PASSWORD_CHANGE_REQUIRED/.test(`${forcedBusinessWriteDenied.code} ${forcedBusinessWriteDenied.message}`),
      "Forced-change sessions must not enter another business mutation.", forcedBusinessWriteDenied);

    const replacementPassword = "Delegated-replaced-456";
    const changed = await mutate(page, "desktop-user-change-password", { newPassword: replacementPassword }, temporarySession.revision);
    assert(changed.result.passwordChanged && changed.result.mustChangePassword === false,
      "Changing the temporary password must clear forced-change mode.", changed);
    const restoredState = await page.evaluate(() => window.desktopAPI.getAppState());
    assert(restoredState.__revision >= changed.revision, "Business access must resume after the forced password change.");
    await logout(page);
    const oldTemporaryDenied = await page.evaluate(async ({ username, password }) => {
      try { await window.desktopAPI.login({ username, password }); return false; }
      catch (_error) { return true; }
    }, { username: delegatedUsername, password: reset.result.temporaryPassword });
    assert(oldTemporaryDenied, "The previous temporary password must stop authenticating after replacement.");
    const normalSession = await login(page, delegatedUsername, replacementPassword);
    assert(normalSession.authenticated && normalSession.mustChangePassword === false,
      "The replacement password must create a normal business session.", normalSession);

  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try { await withTimeout(app.close(), 10000); }
    catch (error) {
      if (primaryError) primaryError.applicationCloseError = error;
      else throw error;
    }
  }
})().then(() => {
  removeDir(userData);
  removeDir(chromeData);
  removeDir(outputDirectory);
  console.log("AUTHORIZATION_HARDENING_ELECTRON_TEST_PASS");
}).catch((error) => {
  console.error(error.stack || error);
  process.exit(1);
});
