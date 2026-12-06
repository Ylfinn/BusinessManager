const path = require("path");
const STABLE_DATA_DIR_NAME = "business-manager-offline";
const DEVELOPMENT_DATA_DIR_NAME = "business-manager-development";
function businessStorageRoot(app, env = process.env) {
  if (env.BUSINESS_MANAGER_USER_DATA) return path.resolve(env.BUSINESS_MANAGER_USER_DATA);
  const appData = env.APPDATA || (typeof app?.getPath === "function" ? app.getPath("appData") : "");
  if (!appData) throw new Error("无法确定业务数据目录。");
  const directory = app?.isPackaged === false ? DEVELOPMENT_DATA_DIR_NAME : STABLE_DATA_DIR_NAME;
  return path.join(appData, directory);
}
module.exports = { businessStorageRoot, STABLE_DATA_DIR_NAME, DEVELOPMENT_DATA_DIR_NAME };
