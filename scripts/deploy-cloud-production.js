const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const root = path.resolve(__dirname, "..");
const workerRoot = path.join(root, "cloud", "worker");
const wrangler = path.join(workerRoot, "node_modules", "wrangler", "bin", "wrangler.js");
const bootstrapPath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(root, "secrets", "cloud-bootstrap-2026-07-20T18-24-30-677Z.json");

const expectedSecretNames = [
  "PASSWORD_PEPPER",
  "RECOVERY_PEPPER",
  "AUTH_TOKEN_PEPPER",
  "LICENSE_KEY_PEPPER",
  "RESTORE_TOKEN_PEPPER",
  "LICENSE_SIGNING_PRIVATE_JWK_B64",
  "LICENSE_SIGNING_PUBLIC_JWK_B64",
  "BACKUP_PRIVATE_JWK_B64",
  "BACKUP_PRIVATE_JWKS_B64",
  "BACKUP_PUBLIC_JWK_B64",
  "RELEASE_PUBLISH_TOKEN"
];

if (!fs.existsSync(wrangler)) throw new Error("缺少 Wrangler，请先在 cloud/worker 执行 npm install。");
if (!fs.existsSync(bootstrapPath)) throw new Error("未找到 Cloudflare production bootstrap 密钥文件。");

const bootstrap = JSON.parse(fs.readFileSync(bootstrapPath, "utf8"));
const workerSecrets = bootstrap && bootstrap.workerSecrets;
if (!workerSecrets || typeof workerSecrets !== "object" || Array.isArray(workerSecrets)) {
  throw new Error("bootstrap 文件缺少 workerSecrets。");
}

const actualNames = Object.keys(workerSecrets).sort();
const expectedNames = [...expectedSecretNames].sort();
if (
  actualNames.length !== expectedNames.length ||
  actualNames.some((name, index) => name !== expectedNames[index]) ||
  expectedSecretNames.some((name) => typeof workerSecrets[name] !== "string" || !workerSecrets[name].trim())
) {
  throw new Error("production Worker 密钥集合不完整或包含未批准字段。");
}

const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-production-secrets-"));
const secretsFile = path.join(tempDirectory, "worker-secrets.json");

try {
  fs.writeFileSync(secretsFile, JSON.stringify(workerSecrets), { encoding: "utf8", mode: 0o600 });
  const result = spawnSync(
    process.execPath,
    [
      wrangler,
      "deploy",
      "--env",
      "production",
      "--secrets-file",
      secretsFile,
      "--tag",
      "production-bootstrap",
      "--message",
      "Initial production API deployment"
    ],
    { cwd: workerRoot, env: process.env, stdio: "inherit", windowsHide: true }
  );
  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(tempDirectory, { recursive: true, force: true });
}
