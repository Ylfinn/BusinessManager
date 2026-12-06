const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { internalPublicationChannel } = require('./release-request-headers');

const root = path.resolve(__dirname, "..");
const mode = String(process.argv[2] || "").trim();
const bootstrapPath = process.argv[3]
  ? path.resolve(process.argv[3])
  : path.join(root, "secrets", "cloud-bootstrap-2026-07-20T18-24-30-677Z.json");

if (!new Set(["build", "publish"]).has(mode)) {
  throw new Error("请明确指定 build 或 publish；该脚本不会自动连续执行 production 发布。");
}
const channel = internalPublicationChannel(process.env);
if (!fs.existsSync(bootstrapPath)) throw new Error("未找到 production bootstrap 密钥文件。");

const bootstrap = JSON.parse(fs.readFileSync(bootstrapPath, "utf8"));
const githubSecrets = bootstrap.githubSecrets || {};
const workerSecrets = bootstrap.workerSecrets || {};

function required(source, name) {
  const value = String(source[name] || "").trim();
  if (!value) throw new Error(`production bootstrap 缺少 ${name}。`);
  return value;
}

const releaseEnv = {
  ...process.env,
  BUSINESS_MANAGER_UPDATE_CHANNEL: channel,
  BUSINESS_MANAGER_DEFAULT_UPDATE_CHANNEL: "stable",
  BUSINESS_MANAGER_ALLOW_UNSIGNED_STABLE: "1",
  BUSINESS_MANAGER_CLOUD_API_BASE_URL: "https://api.falleaf.cc.cd",
  BUSINESS_MANAGER_LICENSE_SIGNING_KEY_ID: required(githubSecrets, "BUSINESS_MANAGER_LICENSE_SIGNING_KEY_ID"),
  BUSINESS_MANAGER_LICENSE_SIGNING_PUBLIC_JWK_B64: required(githubSecrets, "BUSINESS_MANAGER_LICENSE_SIGNING_PUBLIC_JWK_B64"),
  BUSINESS_MANAGER_BACKUP_KEY_ID: required(githubSecrets, "BUSINESS_MANAGER_BACKUP_KEY_ID"),
  BUSINESS_MANAGER_BACKUP_PUBLIC_JWK_B64: required(githubSecrets, "BUSINESS_MANAGER_BACKUP_PUBLIC_JWK_B64"),
  BUSINESS_MANAGER_RELEASE_SIGNING_PUBLIC_JWK_B64: required(githubSecrets, "BUSINESS_MANAGER_RELEASE_SIGNING_PUBLIC_JWK_B64"),
  BUSINESS_MANAGER_RELEASE_SIGNING_PRIVATE_JWK_B64: required(githubSecrets, "BUSINESS_MANAGER_RELEASE_SIGNING_PRIVATE_JWK_B64"),
  BUSINESS_MANAGER_RELEASE_PUBLISH_TOKEN: required(workerSecrets, "RELEASE_PUBLISH_TOKEN"),
  BUSINESS_MANAGER_RELEASE_BUCKET: "business-manager-releases",
  BUSINESS_MANAGER_RELEASE_NOTES: process.env.BUSINESS_MANAGER_RELEASE_NOTES
    || "修复订单、退货、收款关联及分币种佣金；补齐跨月退货与整单首笔计佣，新增完整业务备份和管理员历史检查工作台。移动下单支持断网结果确认，修复分类、重购及账号切换；优化经营后台实时刷新、分页和云备份中断恢复。历史金额由管理员预览确认，不随升级自动修改。Windows 未签名版本，安装时可能显示“未知发布者”。"
};

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    env: releaseEnv,
    stdio: "inherit",
    windowsHide: true
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}

if (mode === "build") {
  const output = path.resolve(root, "dist", "nsis");
  const expected = path.join(root, "dist", "nsis");
  if (output !== expected) throw new Error(`构建输出路径异常：${output}`);
  fs.rmSync(output, { recursive: true, force: true });
  run(process.execPath, [path.join(root, "scripts", "build-nsis.js"), "--allow-unsigned"]);
} else {
  run(process.execPath, [path.join(root, "scripts", "publish-release.js")]);
}
