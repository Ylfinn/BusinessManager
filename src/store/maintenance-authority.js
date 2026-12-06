"use strict";
const { AsyncLocalStorage } = require("node:async_hooks");
const { ownsExclusiveLease } = require("./database-maintenance-lease");
const scope = new AsyncLocalStorage();
function currentLease(databasePath) {
  const lease = scope.getStore()?.lease;
  return ownsExclusiveLease(lease, databasePath) ? lease : null;
}
function withMaintenanceAuthority(databasePath, lease, action, assertContext = () => {}) {
  if (!ownsExclusiveLease(lease, databasePath) || typeof action !== "function") throw Object.assign(new Error("维护操作缺少可信排他权限。"), { code: "DATABASE_MAINTENANCE_BUSY" });
  return scope.run({ lease, assertContext }, action);
}
function assertContext() { scope.getStore()?.assertContext(); }
module.exports = { currentLease, withMaintenanceAuthority, assertContext };
