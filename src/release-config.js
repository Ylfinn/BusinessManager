const fs = require("fs");
const path = require("path");

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (_error) {
    return null;
  }
}

function resolveBundledPath(value, app, fallbackParts = []) {
  const raw = String(value || "").trim();
  if (raw && path.isAbsolute(raw)) return raw;
  if (raw) {
    const base = app?.isPackaged ? (process.resourcesPath || "") : path.resolve(__dirname, "..");
    return path.resolve(base, raw);
  }
  if (app?.isPackaged && fallbackParts.length) return path.join(process.resourcesPath || "", ...fallbackParts);
  return "";
}

function loadReleaseConfig(app) {
  const packagedPath = path.join(process.resourcesPath || "", "business-manager-release.json");
  const sourcePath = path.join(__dirname, "release-config.json");
  const overridePath = process.env.BUSINESS_MANAGER_RELEASE_CONFIG || "";
  const packaged=app?.isPackaged?readJson(packagedPath):null;
  const raw = readJson(overridePath) || packaged || readJson(sourcePath) || {};
  const contract=require('./shared/update-data-contract');
  let dataContract;
  if(app?.isPackaged){
    dataContract=contract.normalizeDataContract(readJson(path.join(process.resourcesPath||'','update-data-contract.json')));
    const configured=contract.normalizeDataContract(packaged?.dataContract);
    if(JSON.stringify(configured)!==JSON.stringify(dataContract))throw Object.assign(new Error('安装物与运行配置的数据契约不一致，请使用完整且兼容的安装包。'),{code:'UPDATE_DATA_CONTRACT_INVALID'});
  }else dataContract=contract.normalizeDataContract(raw.dataContract||contract.contractForMode());
  const cloud = raw.cloud && typeof raw.cloud === "object" ? raw.cloud : {};
  const updates = raw.updates && typeof raw.updates === "object" ? raw.updates : {};
  return Object.freeze({
    dataContract: Object.freeze(dataContract),
    cloud: Object.freeze({
      required: cloud.required === true,
      apiBaseUrl: String(cloud.apiBaseUrl || "").replace(/\/$/, ""),
      licenseSigningKeyId: String(cloud.licenseSigningKeyId || ""),
      licenseSigningPublicJwk: cloud.licenseSigningPublicJwk || null,
      backupKeyId: String(cloud.backupKeyId || ""),
      backupPublicJwk: cloud.backupPublicJwk || null,
      maxBackupOriginalBytes: Number.isSafeInteger(Number(cloud.maxBackupOriginalBytes)) && Number(cloud.maxBackupOriginalBytes) > 0
        ? Math.min(Number(cloud.maxBackupOriginalBytes), 32 * 1024 * 1024 * 1024) : 32 * 1024 * 1024 * 1024,
      dashboardLiveToken: String(cloud.dashboardLiveToken || ""),
      dashboardEnabled: cloud.dashboardEnabled !== false,
      cloudflaredPath: resolveBundledPath(cloud.cloudflaredPath, app, ["cloudflared", "cloudflared.exe"]),
      cloudflaredVersion: String(cloud.cloudflaredVersion || ""),
      cloudflaredSha256: String(cloud.cloudflaredSha256 || "").toLowerCase()
    }),
    updates: Object.freeze({
      enabled: updates.enabled === true,
      feedUrl: String(updates.feedUrl || "").replace(/\/$/, ""),
      metadataUrl: String(updates.metadataUrl || "").replace(/\/$/, ""),
      channel: updates.channel === "internal" ? "internal" : "stable",
      manifestPublicKeyJwk: updates.manifestPublicKeyJwk || null
    })
  });
}

module.exports = { loadReleaseConfig };
