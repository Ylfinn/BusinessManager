const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const root = path.resolve(__dirname, "..");
const bootstrapPath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(root, "secrets", "cloud-bootstrap-2026-07-20T18-24-30-677Z.json");
const repository = process.env.GITHUB_REPOSITORY || "Ylfinn/MPcopy";

if (!fs.existsSync(bootstrapPath)) throw new Error("未找到 Cloudflare bootstrap 密钥文件。");
const bootstrap = JSON.parse(fs.readFileSync(bootstrapPath, "utf8"));
const githubSecrets = bootstrap.githubSecrets || {};
const workerSecrets = bootstrap.workerSecrets || {};
const accessClientId = String(process.env.CLOUDFLARE_ACCESS_CLIENT_ID || githubSecrets.CLOUDFLARE_ACCESS_CLIENT_ID || "").trim();
const accessClientSecret = String(process.env.CLOUDFLARE_ACCESS_CLIENT_SECRET || githubSecrets.CLOUDFLARE_ACCESS_CLIENT_SECRET || "").trim();

if (!accessClientId || !accessClientSecret) {
  throw new Error("Cloudflare Access service credentials are required. Provide both CLOUDFLARE_ACCESS_CLIENT_ID and CLOUDFLARE_ACCESS_CLIENT_SECRET without printing their values.");
}

const secrets = {
  BUSINESS_MANAGER_CLOUD_API_BASE_URL: "https://api.falleaf.cc.cd",
  BUSINESS_MANAGER_RELEASE_PUBLISH_API_BASE_URL: String(process.env.BUSINESS_MANAGER_RELEASE_PUBLISH_API_BASE_URL || githubSecrets.BUSINESS_MANAGER_RELEASE_PUBLISH_API_BASE_URL || "").trim(),
  BUSINESS_MANAGER_LICENSE_SIGNING_KEY_ID: githubSecrets.BUSINESS_MANAGER_LICENSE_SIGNING_KEY_ID,
  BUSINESS_MANAGER_LICENSE_SIGNING_PUBLIC_JWK_B64: githubSecrets.BUSINESS_MANAGER_LICENSE_SIGNING_PUBLIC_JWK_B64,
  BUSINESS_MANAGER_BACKUP_KEY_ID: githubSecrets.BUSINESS_MANAGER_BACKUP_KEY_ID,
  BUSINESS_MANAGER_BACKUP_PUBLIC_JWK_B64: githubSecrets.BUSINESS_MANAGER_BACKUP_PUBLIC_JWK_B64,
  BUSINESS_MANAGER_RELEASE_SIGNING_PUBLIC_JWK_B64: githubSecrets.BUSINESS_MANAGER_RELEASE_SIGNING_PUBLIC_JWK_B64,
  BUSINESS_MANAGER_RELEASE_SIGNING_PRIVATE_JWK_B64: githubSecrets.BUSINESS_MANAGER_RELEASE_SIGNING_PRIVATE_JWK_B64,
  BUSINESS_MANAGER_RELEASE_PUBLISH_TOKEN: workerSecrets.RELEASE_PUBLISH_TOKEN,
  BUSINESS_MANAGER_RELEASE_BUCKET: "business-manager-releases",
  CLOUDFLARE_ACCESS_CLIENT_ID: accessClientId,
  CLOUDFLARE_ACCESS_CLIENT_SECRET: accessClientSecret,
  CLOUDFLARE_ACCOUNT_ID: "a1e3ef0db1ddaf96ab81489e29a0e804"
};

if (!secrets.BUSINESS_MANAGER_RELEASE_PUBLISH_API_BASE_URL) {
  throw new Error("Cloudflare release gateway URL is required. Provide BUSINESS_MANAGER_RELEASE_PUBLISH_API_BASE_URL without printing secret values.");
}

if (process.env.BUSINESS_MANAGER_CLOUDFLARE_API_TOKEN) {
  secrets.CLOUDFLARE_API_TOKEN = process.env.BUSINESS_MANAGER_CLOUDFLARE_API_TOKEN;
}

for (const [name, value] of Object.entries(secrets)) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`缺少 GitHub Actions 密钥来源：${name}`);
}

for (const [name, value] of Object.entries(secrets)) {
  const result = spawnSync("gh", ["secret", "set", name, "--repo", repository], {
    cwd: root,
    env: process.env,
    input: value,
    encoding: "utf8",
    stdio: ["pipe", "inherit", "inherit"],
    windowsHide: true
  });
  if (result.status !== 0) process.exit(result.status || 1);
}

console.log(`已配置 ${Object.keys(secrets).length} 个 GitHub Actions production 密钥（未输出密钥值）。`);
console.log("Windows stable 发布仍需：WINDOWS_CSC_LINK、WINDOWS_CSC_KEY_PASSWORD、BUSINESS_MANAGER_WINDOWS_PUBLISHER_NAME。");
