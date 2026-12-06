const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("node:vm");
const seed = require("../src/shared/seed-data");
const {
  applyMobileDefaults,
  applyDesktopUserSaveMutation,
  applyDesktopUserResetPasswordMutation,
  applyDesktopUserDeleteMutation,
  applyDesktopRoleSaveMutation,
  applyDesktopUserChangePasswordMutation,
  applyDesktopOrderRestoreMutation,
  verifyPassword
} = require("../src/shared/mobile-order");
const { mutationDescriptor } = require("../src/mutation-descriptors");

function fresh() {
  const state = structuredClone(seed);
  applyMobileDefaults(state);
  return state;
}

function delegatedPayload(overrides = {}) {
  return {
    actorId: 900,
    actor: "delegated_manager",
    actorUsername: "delegated_manager",
    currentUser: { id: 900, username: "delegated_manager", roleId: 2 },
    actorAccess: {
      admin: false,
      permissions: ["userManage", "roleManage", "orderManage"],
      dataScope: "selected",
      dataPolicy: "summary",
      salesReps: ["Allowed Rep"],
      financeAccounts: []
    },
    ...overrides
  };
}

function adminPayload(overrides = {}) {
  return {
    actorId: 1,
    actor: "admin",
    actorUsername: "admin",
    currentUser: { id: 1, username: "admin", roleId: 1 },
    actorAccess: { admin: true, permissions: [], dataScope: "all", dataPolicy: "detail", salesReps: [], financeAccounts: [] },
    ...overrides
  };
}

{
  const descriptor = mutationDescriptor("desktop-order-restore");
  assert.deepEqual(descriptor.permissionsAll, ["orderManage", "orderMoney"], "Order restore must require both view and money permissions.");
  assert.throws(() => applyDesktopOrderRestoreMutation(fresh(), delegatedPayload({ orderNo: "SO-NOT-REACHED", reason: "permission test" })),
    (error) => error.status === 403 && error.code === "FORBIDDEN",
    "The transaction mutator must recheck both order-restore permissions before business lookup.");
}

{
  const permissionByAction = {
    "desktop-commission-rule-save": "commissionRuleManage",
    "desktop-commission-rule-draft-delete": "commissionRuleManage",
    "desktop-commission-rule-activate": "commissionRuleManage",
    "desktop-commission-rule-publish": "commissionRuleManage",
    "desktop-commission-rule-archive": "commissionRuleManage",
    "desktop-commission-rule-restore": "commissionRuleManage",
    "desktop-commission-assignment-end": "commissionRuleManage",
    "desktop-commission-period-generate": "commissionPeriodReview",
    "desktop-commission-period-review": "commissionPeriodReview",
    "desktop-commission-period-close": "commissionPeriodReview",
    "desktop-commission-payable-settle": "commissionPayableSettle",
    "desktop-commission-adjustment-save": "commissionAdjustmentManage"
  };
  for (const [action, permission] of Object.entries(permissionByAction)) {
    const descriptor = mutationDescriptor(action);
    assert.equal(descriptor.permission, permission, `${action} must require ${permission}.`);
    assert.equal(descriptor.execution, "commission", `${action} must use the action-scoped commission transaction path.`);
  }
  assert.deepEqual(
    mutationDescriptor("desktop-commission-customer-merge").permissionsAll,
    ["customerManage", "commissionAdjustmentManage"],
    "Customer commission merge must require both customer management and commission adjustment permissions."
  );
}

{
  const state = fresh();
  const protectedRoleId = Number(state.settings.systemAdminRoleId);
  const protectedUser = state.users.find((user) => Number(user.roleId) === protectedRoleId);
  const protectedRole = state.roles.find((role) => Number(role.id) === protectedRoleId);
  assert(protectedUser && protectedRole, "The protected administrator fixture must exist.");

  assert.throws(() => applyDesktopUserSaveMutation(state, delegatedPayload({
    nickname: "Escalated",
    username: "escalated",
    password: "security-test-123",
    roleId: protectedRoleId,
    status: "启用"
  })), (error) => error.status === 403, "A delegated user manager must not assign the protected administrator role.");
  assert.throws(() => applyDesktopUserResetPasswordMutation(state, delegatedPayload({ id: protectedUser.id })), (error) => error.status === 403, "A delegated user manager must not reset a protected administrator.");
  assert.throws(() => applyDesktopUserDeleteMutation(state, delegatedPayload({ id: protectedUser.id })), (error) => error.status === 403, "A delegated user manager must not delete a protected administrator.");
  assert.throws(() => applyDesktopRoleSaveMutation(state, delegatedPayload({
    ...protectedRole,
    permissions: protectedRole.permissions || [],
    allPermissions: protectedRole.permissions || []
  })), (error) => error.status === 403, "A delegated role manager must not edit the protected administrator role.");

  assert.throws(() => applyDesktopRoleSaveMutation(state, delegatedPayload({
    name: "Escalated Role",
    code: "escalated_role",
    scope: "指定销售代表",
    dataScopeSalesReps: ["Allowed Rep"],
    permissions: ["roleManage", "financeExport"]
  })), (error) => error.status === 403, "A role manager must not grant a permission they do not have.");
  assert.throws(() => applyDesktopRoleSaveMutation(state, delegatedPayload({
    name: "Broad Scope",
    code: "broad_scope",
    scope: "全部",
    permissions: ["roleManage"]
  })), (error) => error.status === 403, "A scoped role manager must not grant all-data access.");

  const created = applyDesktopUserSaveMutation(state, adminPayload({
    nickname: "Second Admin",
    username: "second_admin",
    password: "security-test-123",
    roleId: protectedRoleId,
    status: "启用"
  }));
  assert(created.id, "A system administrator must retain the ability to create another protected administrator.");
}

{
  const state = fresh();
  const user = state.users[0];
  const reset = applyDesktopUserResetPasswordMutation(state, adminPayload({ id: user.id }));
  assert.equal(user.mustChangePassword, true, "Resetting a password must set the forced-change flag.");
  assert(verifyPassword(reset.temporaryPassword, user.password), "The temporary password must match the stored hash.");
  applyDesktopUserChangePasswordMutation(state, adminPayload({ newPassword: "new-secure-password-2026" }));
  assert.equal(user.mustChangePassword, false, "Changing the temporary password must clear the forced-change flag.");
  assert(!verifyPassword(reset.temporaryPassword, user.password), "The temporary password must no longer authenticate.");
}

{
  const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
  assert(main.includes('throw authError("FORBIDDEN_IMPORT_AUTH_STATE", "只有系统管理员可以导入或替换用户、角色和管理员设置。"'), "Auth-state backup imports must be administrator-only.");
  assert(main.includes('throw authError("PASSWORD_CHANGE_REQUIRED"'), "Business IPC must block sessions that still use a temporary password.");
  assert(main.includes("requiredAll.every((item) => access.permissions.has(item))"), "Main-process authorization must support all-required permission sets.");
  const guardStart = main.indexOf('    if (requestedAction === "desktop-commission-payable-settle") {');
  const guardEnd = main.indexOf("    const onboarding = await ", guardStart);
  assert(guardStart >= 0 && guardEnd > guardStart, "The authenticated commission finance guard must run before onboarding and business dispatch.");
  const guard = main.slice(guardStart, guardEnd);
  assert(main.includes("const { assertCommissionFinanceSettlementAccess } = require('./shared/customer-commission');")
    && guard.includes("assertCommissionFinanceSettlementAccess("), "Main must use the shared commission finance authorization guard.");
  const { assertCommissionFinanceSettlementAccess } = require("../src/shared/customer-commission");
  function authorize(payload, permissions = ["commissionPayableSettle"], admin = false) {
    return vm.runInNewContext(guard, {
      requestedAction: "desktop-commission-payable-settle",
      mutation: { payload },
      session: { access: { admin, permissions: new Set(permissions) } },
      assertCommissionFinanceSettlementAccess
    });
  }
  for (const channel of [undefined, null, "", "finance_account"]) {
    const payload = { financeAccountId: 7 };
    if (channel !== undefined) payload.paymentChannel = channel;
    for (const forgedAccess of [undefined, { admin: true }, { permissions: ["financeEntry"] }]) {
      const attempt = { ...payload };
      if (forgedAccess !== undefined) attempt.actorAccess = forgedAccess;
      assert.throws(() => authorize(attempt),
        error => error.code === "FORBIDDEN" && error.status === 403,
        "Explicit and implicit finance payments must reject missing financeEntry and ignore renderer-supplied access.");
    }
    assert.doesNotThrow(() => authorize(payload, ["commissionPayableSettle", "financeEntry"]),
      "An authenticated financeEntry user must pass the finance guard.");
    assert.doesNotThrow(() => authorize(payload, [], true), "An authenticated administrator must pass the finance guard.");
  }
  assert.doesNotThrow(() => authorize({ paymentChannel: "external", financeAccountId: 7 }),
    "External settlement must not require financeEntry.");
  assert.doesNotThrow(() => authorize({ settlementType: "wallet_credit", financeAccountId: 7 }),
    "Wallet settlement must not require financeEntry.");
}

console.log("AUTHORIZATION_HARDENING_TEST_PASS");
