const fs = require("fs");
const path = require("path");
const { PINNED_CLOUDFLARED } = require("./prepare-cloudflared");

const root = path.resolve(__dirname, "..");

function required(name) {
  const value = String(process.env[name] || "").trim();
  if (!value) throw new Error(`正式构建缺少环境变量 ${name}。`);
  return value;
}

function jwkFromBase64(name) {
  const value = required(name);
  try {
    return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch (_error) {
    throw new Error(`${name} 必须是 base64url 编码的 JWK JSON。`);
  }
}

function httpsUrl(name) {
  const value = required(name).replace(/\/$/, "");
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error(`${name} 必须使用 HTTPS。`);
  return value;
}

const apiBaseUrl = httpsUrl("BUSINESS_MANAGER_CLOUD_API_BASE_URL");
// A single verified installer is promoted from internal to stable without being
// rebuilt. Keep the embedded default on stable; internal entitlement can still
// select the internal channel at runtime through cloudChannel().
const channel = process.env.BUSINESS_MANAGER_DEFAULT_UPDATE_CHANNEL === "internal" ? "internal" : "stable";
const config = {
  dataContract: require('../src/shared/update-data-contract').contractForMode(process.env.BUSINESS_MANAGER_BUILD_MODE || 'v2'),
  cloud: {
    required: true,
    apiBaseUrl,
    licenseSigningKeyId: required("BUSINESS_MANAGER_LICENSE_SIGNING_KEY_ID"),
    licenseSigningPublicJwk: jwkFromBase64("BUSINESS_MANAGER_LICENSE_SIGNING_PUBLIC_JWK_B64"),
    backupKeyId: required("BUSINESS_MANAGER_BACKUP_KEY_ID"),
    backupPublicJwk: jwkFromBase64("BUSINESS_MANAGER_BACKUP_PUBLIC_JWK_B64"),
    dashboardEnabled: true,
    cloudflaredPath: "cloudflared/cloudflared.exe",
    cloudflaredVersion: PINNED_CLOUDFLARED.version,
    cloudflaredSha256: PINNED_CLOUDFLARED.sha256
  },
  updates: {
    enabled: true,
    feedUrl: `${apiBaseUrl}/v1/releases/feed`,
    metadataUrl: `${apiBaseUrl}/v1/releases/latest`,
    channel,
    manifestPublicKeyJwk: jwkFromBase64("BUSINESS_MANAGER_RELEASE_SIGNING_PUBLIC_JWK_B64")
  }
};

const output = path.join(root, "build", "generated", "business-manager-release.json");
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, `${JSON.stringify(config, null, 2)}\n`, "utf8");
console.log(output);
