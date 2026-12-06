const fs = require("fs");
const path = require("path");
const Module = require("module");
const { uniqueTestDir, removeDir } = require("./test-paths");

const testUserData = uniqueTestDir("test-user-data-admin-recovery");
removeDir(testUserData);
fs.mkdirSync(testUserData, { recursive: true });
process.env.BUSINESS_MANAGER_USER_DATA = testUserData;
process.env.APPDATA = path.join(testUserData, "appdata");
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = "1";

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") {
    return { app: { getPath() { return testUserData; } } };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const seed = require("../src/shared/seed-data");
const { applyMobileDefaults, hashPassword, verifyPassword } = require("../src/shared/mobile-order");
const {
  loadState,
  saveState,
  getSqliteStorePath,
  relationalTableCounts,
  queryAdminRecoveryStatus,
  setupInitialAdminSecurityInDatabase,
  recoverAdminPasswordInDatabase,
  updateAdminRecoveryInDatabase,
  regenerateAdminRecoveryCodeInDatabase,
  clearAdminRecoveryRecordsInDatabase
} = require("../src/store");

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function assert(condition, message, detail = null) {
  if (condition) return;
  throw new Error(`${message}${detail ? ` ${JSON.stringify(detail)}` : ""}`);
}

async function expectError(task, code) {
  try {
    await task();
  } catch (error) {
    assert(error.code === code, `Expected ${code}, got ${error.code || error.message}`);
    return error;
  }
  throw new Error(`Expected ${code} error.`);
}

(async () => {
  const data = clone(seed);
  applyMobileDefaults(data);
  data.settings.initialAdminSetupRequired = false;
  const systemAdminRoleId = Number(data.settings.systemAdminRoleId || data.roles[0]?.id || 1);
  data.settings.systemAdminRoleId = systemAdminRoleId;
  const admin = data.users.find((user) => Number(user.roleId || systemAdminRoleId) === systemAdminRoleId) || data.users[0];
  admin.roleId = systemAdminRoleId;
  admin.password = hashPassword("InitialAdmin123");
  await saveState(data);

  const answer = "第一位老师";
  const initialCode = "BM-ABCDE-FGHJK-LMNPQ-RSTUV";
  const configured = await setupInitialAdminSecurityInDatabase({
    user: admin,
    settings: data.settings,
    securityQuestion: "您最难忘的一位老师姓名？",
    securityAnswerHash: hashPassword(answer),
    recoveryCodeHash: hashPassword(initialCode),
    audit: { action: "initial-admin-setup", entityType: "users", entityId: admin.id, entityNo: admin.username, summary: "configured", actor: admin.username }
  });
  assert(configured.status.configured, "Initial recovery configuration should be stored.");
  const status = await queryAdminRecoveryStatus(admin.id);
  assert(status.configured && status.question.includes("老师"), "Recovery challenge should return the configured question.", status);

  admin.nickname = `${admin.nickname || admin.username}-updated`;
  const adminRole = data.roles.find((role) => Number(role.id) === systemAdminRoleId);
  if (adminRole) adminRole.name = `${adminRole.name}-updated`;
  await saveState(data);
  const statusAfterProfileSave = await queryAdminRecoveryStatus(admin.id);
  const stateAfterProfileSave = await loadState(false);
  const savedAdmin = stateAfterProfileSave.users.find((user) => Number(user.id) === Number(admin.id));
  assert(statusAfterProfileSave.configured, "Editing an administrator must not delete recovery credentials.", statusAfterProfileSave);
  assert(Number(savedAdmin?.roleId) === systemAdminRoleId, "Editing a role must not clear the administrator role reference.", savedAdmin);

  const firstRotatedCode = "BM-WXYZA-BCDEF-GHJKL-MNPQR";
  const recoveredByAnswer = await recoverAdminPasswordInDatabase({
    userId: admin.id,
    method: "security-answer",
    credential: answer,
    passwordHash: hashPassword("RecoveredAdmin123"),
    recoveryCodeHash: hashPassword(firstRotatedCode),
    audit: { action: "admin-password-recovered", entityType: "users", entityId: admin.id, entityNo: admin.username, summary: "answer", actor: admin.username }
  });
  assert(verifyPassword("RecoveredAdmin123", recoveredByAnswer.user.password), "Security answer recovery should replace the password.");
  assert(!verifyPassword("InitialAdmin123", recoveredByAnswer.user.password), "Old password should stop working after recovery.");

  const secondRotatedCode = "BM-STUVW-XYZAB-CDEFG-HJKLM";
  const recoveredByCode = await recoverAdminPasswordInDatabase({
    userId: admin.id,
    method: "recovery-code",
    credential: firstRotatedCode,
    passwordHash: hashPassword("RecoveredAgain123"),
    recoveryCodeHash: hashPassword(secondRotatedCode),
    audit: { action: "admin-password-recovered", entityType: "users", entityId: admin.id, entityNo: admin.username, summary: "code", actor: admin.username }
  });
  assert(verifyPassword("RecoveredAgain123", recoveredByCode.user.password), "Recovery code should reset the password.");
  await expectError(() => recoverAdminPasswordInDatabase({
    userId: admin.id,
    method: "recovery-code",
    credential: firstRotatedCode,
    passwordHash: hashPassword("ShouldNotApply123"),
    recoveryCodeHash: hashPassword("BM-NOPQR-STUVW-XYZAB-CDEFG")
  }), "ADMIN_RECOVERY_INVALID");

  const updatedCode = "BM-23456-789AB-CDEFG-HJKLM";
  await updateAdminRecoveryInDatabase({
    userId: admin.id,
    securityQuestion: "新的自定义密保问题？",
    securityAnswerHash: hashPassword("新的答案"),
    recoveryCodeHash: hashPassword(updatedCode),
    audit: { action: "admin-recovery-updated", entityType: "users", entityId: admin.id, entityNo: admin.username, summary: "updated", actor: admin.username }
  });
  const updatedStatus = await queryAdminRecoveryStatus(admin.id);
  assert(updatedStatus.question === "新的自定义密保问题？", "Security question update should be visible.", updatedStatus);

  const regeneratedCode = "BM-NPQR2-STUVW-XYZAB-CDEFG";
  await regenerateAdminRecoveryCodeInDatabase({
    userId: admin.id,
    recoveryCodeHash: hashPassword(regeneratedCode),
    audit: { action: "admin-recovery-code-regenerated", entityType: "users", entityId: admin.id, entityNo: admin.username, summary: "regenerated", actor: admin.username }
  });

  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await expectError(() => recoverAdminPasswordInDatabase({
      userId: admin.id,
      method: "security-answer",
      credential: `wrong-${attempt}`,
      passwordHash: hashPassword("NeverApplied123"),
      recoveryCodeHash: hashPassword("BM-ABCDE-23456-FGHIJ-789AB")
    }), "ADMIN_RECOVERY_INVALID");
  }
  const locked = await expectError(() => recoverAdminPasswordInDatabase({
    userId: admin.id,
    method: "security-answer",
    credential: "wrong-5",
    passwordHash: hashPassword("NeverApplied123"),
    recoveryCodeHash: hashPassword("BM-ABCDE-23456-FGHIJ-789AB")
  }), "ADMIN_RECOVERY_LOCKED");
  assert(locked.retryAfter === 900, "Fifth failed attempt should lock recovery for 15 minutes.", { retryAfter: locked.retryAfter });

  const counts = await relationalTableCounts();
  assert(counts.schemaVersion >= 6, "Admin recovery requires relational schema v6.", counts);
  assert(counts.admin_recovery === 1, "Recovery table should contain one administrator record.", counts);
  const sqliteBytes = fs.readFileSync(getSqliteStorePath());
  assert(!sqliteBytes.includes(Buffer.from(answer)), "SQLite must not contain the plaintext security answer.");
  assert(!sqliteBytes.includes(Buffer.from(initialCode)), "SQLite must not contain the plaintext recovery code.");

  await clearAdminRecoveryRecordsInDatabase();
  assert(!(await queryAdminRecoveryStatus(admin.id)).configured, "Recovery reset should clear local recovery records.");
  console.log("ADMIN_RECOVERY_TEST_PASS");
})().finally(() => {
  Module._load = originalLoad;
  removeDir(testUserData);
}).catch((error) => {
  console.error(error?.stack || error?.message || String(error));
  process.exit(1);
});
