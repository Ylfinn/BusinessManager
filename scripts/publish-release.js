const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { releaseSignaturePayload } = require("../src/update-service");
const { MAX_UPDATE_INSTALLER_BYTES, MAX_UPDATE_MANIFEST_BYTES, assertUpdateManifest } = require("../src/release-manifest");
const { internalPublicationChannel, releaseCapabilityHeaders, releasePublishHeaders, validateReleasePublishEndpoint } = require("./release-request-headers");
const { validateReleaseEvidence } = require('./release-evidence');

const root = path.resolve(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const releaseVersion = String(process.env.BUSINESS_MANAGER_RELEASE_VERSION || pkg.version).trim();
if (!/^\d+\.\d+\.\d+$/.test(releaseVersion)) throw new Error('发布版本必须是明确的三段版本号。');
if (process.env.GITHUB_REF_TYPE === "tag" && process.env.GITHUB_REF_NAME !== `v${releaseVersion}`) {
  throw new Error(`Git tag ${process.env.GITHUB_REF_NAME} must match release version v${releaseVersion}.`);
}
const dist = process.env.BUSINESS_MANAGER_RELEASE_ARTIFACT_ROOT
  ? path.resolve(root, process.env.BUSINESS_MANAGER_RELEASE_ARTIFACT_ROOT, releaseVersion) : path.join(root, "dist", "nsis");
const channel = internalPublicationChannel(process.env);
const apiBaseUrl = String(process.env.BUSINESS_MANAGER_CLOUD_API_BASE_URL || "").replace(/\/$/, "");
const publishApiBaseUrl = String(process.env.BUSINESS_MANAGER_RELEASE_PUBLISH_API_BASE_URL || apiBaseUrl).replace(/\/$/, "");
const bucket = String(process.env.BUSINESS_MANAGER_RELEASE_BUCKET || "").trim();
const publishToken = String(process.env.BUSINESS_MANAGER_RELEASE_PUBLISH_TOKEN || "").trim();
const privateJwkValue = String(process.env.BUSINESS_MANAGER_RELEASE_SIGNING_PRIVATE_JWK_B64 || "").trim();
if (!apiBaseUrl || !publishApiBaseUrl || !bucket || !publishToken || !privateJwkValue) throw new Error("缺少更新发布环境变量。");
validateReleasePublishEndpoint(apiBaseUrl, publishApiBaseUrl);

function authenticodeStatus(filePath) {
  if (process.platform !== "win32") throw new Error("Windows 安装包发布必须在 Windows 上验证 Authenticode 状态。");
  const command = [
    "$signature = Get-AuthenticodeSignature -LiteralPath $env:BUSINESS_MANAGER_AUTHENTICODE_PATH",
    "$subject = if ($signature.SignerCertificate) { $signature.SignerCertificate.Subject } else { '' }",
    "[pscustomobject]@{ status = [string]$signature.Status; subject = [string]$subject } | ConvertTo-Json -Compress"
  ].join("; ");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    cwd: root,
    // Codex/PowerShell 7 may prepend its module directory to PSModulePath.
    // Windows PowerShell then loads incompatible type data and reports the
    // Authenticode cmdlet as Unknown. Restrict this child to the native
    // Windows PowerShell module paths so NotSigned/Valid remain authoritative.
    env: {
      ...process.env,
      PSModulePath: [
        `${process.env.SystemRoot || "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\Modules`,
        `${process.env.ProgramFiles || "C:\\Program Files"}\\WindowsPowerShell\\Modules`
      ].join(";"),
      BUSINESS_MANAGER_AUTHENTICODE_PATH: filePath
    },
    encoding: "utf8",
    windowsHide: true
  });
  if (result.status !== 0) throw new Error(`无法验证 Windows 安装包签名：${String(result.stderr || "").trim()}`);
  const line = String(result.stdout || "").trim().split(/\r?\n/).filter(Boolean).at(-1) || "{}";
  return JSON.parse(line);
}

const installer = `BusinessManager-Setup-${releaseVersion}.exe`;
const manifest = fs.existsSync(path.join(dist, "latest.yml")) ? "latest.yml" : "";
if (!installer || !manifest) throw new Error("未找到 NSIS 安装包或 latest.yml。");
const blockmap = fs.existsSync(path.join(dist, `${installer}.blockmap`)) ? `${installer}.blockmap` : "";
const installerPath = path.join(dist, installer);
if (!fs.existsSync(installerPath)) throw new Error(`未找到当前版本安装包：${installer}`);
const installerContract=require('./installer-data-contract').readInstallerContract(installerPath,releaseVersion).dataContract;
const manifestPath = path.join(dist, manifest);
const manifestBytes = fs.readFileSync(manifestPath);
if (manifestBytes.length > MAX_UPDATE_MANIFEST_BYTES) throw new Error(`latest.yml 超过 ${MAX_UPDATE_MANIFEST_BYTES} 字节限制。`);
const installerStat = fs.statSync(installerPath);
if (!installerStat.isFile() || installerStat.size <= 0 || installerStat.size > MAX_UPDATE_INSTALLER_BYTES) {
  throw new Error(`安装包大小必须在 1–${MAX_UPDATE_INSTALLER_BYTES} 字节之间。`);
}
const manifestInfo = assertUpdateManifest(manifestBytes, { version: releaseVersion, installerName: installer });
const signature = authenticodeStatus(installerPath);
const windowsCodeSigned = signature.status === "Valid";
const allowUnsigned = process.env.BUSINESS_MANAGER_ALLOW_UNSIGNED_STABLE === "1";
if (!windowsCodeSigned && signature.status !== "NotSigned") {
  throw new Error(`Windows 安装包签名状态异常：${signature.status || "Unknown"}。`);
}
if (!windowsCodeSigned && !allowUnsigned) {
  throw new Error("拒绝发布未签名安装包；只有明确设置 BUSINESS_MANAGER_ALLOW_UNSIGNED_STABLE=1 才能发布。");
}
if (windowsCodeSigned && allowUnsigned) {
  throw new Error("构建结果已包含有效 Windows 签名，但发布策略声明为未签名，请统一发布状态后重试。");
}
console.log(windowsCodeSigned
  ? `Windows Authenticode 验证通过：${signature.subject || "可信发布者"}`
  : `已确认安装包未签名，并已显式批准发布未签名 ${channel} 版本。`);
const installerBytes = fs.readFileSync(installerPath);
const uploadBytes = Object.freeze({ manifest: manifestBytes, installer: installerBytes,
  blockmap: blockmap ? fs.readFileSync(path.join(dist, blockmap)) : null });
const sha512 = crypto.createHash("sha512").update(installerBytes).digest("base64");
if (manifestInfo.sha512 !== sha512 || Number(manifestInfo.file.size) !== installerBytes.length) {
  throw new Error("latest.yml 与当前安装包的 SHA-512 或文件大小不一致。");
}

async function checkExistingRelease() {
  const response = await fetch(`${apiBaseUrl}/v1/releases/latest?channel=${channel}&platform=win32&arch=x64`, {
    headers: { accept: "application/json", ...releaseCapabilityHeaders(installerContract) },
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) return null;
  const payload = await response.json().catch(() => ({}));
  const existing = payload?.release;
  if (!existing || String(existing.version) !== releaseVersion) return null;
  if (String(existing.sha512) === sha512 && Number(existing.fileSize) === installerBytes.length
    && JSON.stringify(existing.dataContract) === JSON.stringify(installerContract)) {
    console.log(`版本 ${releaseVersion} ${channel} 已登记且内容哈希一致，跳过重复上传。`);
    return existing;
  }
  throw new Error(`版本 ${releaseVersion} ${channel} 已登记但内容哈希不同；发布记录不可覆盖。`);
}

const buildId = crypto.createHash("sha256").update(installerBytes).digest("hex").slice(0, 16);
const prefix = `releases/${channel}/v${releaseVersion}/${buildId}`;
const keys = {
  manifest: `${prefix}/${manifest}`,
  installer: `${prefix}/${installer}`,
  blockmap: blockmap ? `${prefix}/${blockmap}` : ""
};
const wrangler = path.join(root, "cloud", "worker", "node_modules", "wrangler", "bin", "wrangler.js");
if (!fs.existsSync(wrangler)) throw new Error("缺少 Wrangler，请先在 cloud/worker 执行 npm install。");

const publishedAt = new Date().toISOString();
const encodeKey = (key) => encodeURIComponent(key);
const release = {
  dataContract: installerContract,
  version: releaseVersion,
  channel,
  platform: "win32",
  arch: "x64",
  notes: String(process.env.BUSINESS_MANAGER_RELEASE_NOTES || "").trim(),
  minimumSupportedVersion: String(process.env.BUSINESS_MANAGER_MINIMUM_SUPPORTED_VERSION || "").trim(),
  mandatory: process.env.BUSINESS_MANAGER_MANDATORY_UPDATE === "1",
  sha512,
  fileSize: installerBytes.length,
  publishedAt,
  manifestUrl: `${apiBaseUrl}/v1/releases/files/${encodeKey(keys.manifest)}`,
  installerUrl: `${apiBaseUrl}/v1/releases/files/${encodeKey(keys.installer)}`
};
const privateJwk = JSON.parse(Buffer.from(privateJwkValue, "base64url").toString("utf8"));
const privateKey = crypto.createPrivateKey({ key: privateJwk, format: "jwk" });
const algorithm = privateJwk.kty === "OKP" ? null : "sha256";
release.signature = crypto.sign(algorithm, Buffer.from(releaseSignaturePayload(release), "utf8"), privateKey).toString("base64url");
if(release.dataContract.mode==='bridge')release.legacySignature=crypto.sign(algorithm,Buffer.from(releaseSignaturePayload({...release,dataContract:undefined}),'utf8'),privateKey).toString('base64url');

(async () => {
  await validateReleaseEvidence({ indexPath: process.env.BUSINESS_MANAGER_RELEASE_EVIDENCE, repository: root,
    phase: 'internal', version: releaseVersion, installer: { sha512, fileSize: installerBytes.length, dataContract: installerContract } });
  const existing = await checkExistingRelease();
  if (existing) return;
  for (const [name, key] of Object.entries(keys)) {
    if (!key) continue;
    const upload = spawnSync(process.execPath, [wrangler, "r2", "object", "put", `${bucket}/${key}`, "--pipe", "--remote"], {
      cwd: path.join(root, "cloud", "worker"), env: process.env, input: uploadBytes[name], stdio: ["pipe", "inherit", "inherit"], windowsHide: true
    });
    if (upload.status !== 0) process.exit(upload.status || 1);
  }
  const response = await fetch(`${publishApiBaseUrl}/v1/releases/publish`, {
    method: "POST",
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    headers: releasePublishHeaders(publishToken),
    body: JSON.stringify({ ...release, manifestKey: keys.manifest, installerKey: keys.installer, reason: `GitHub Actions ${process.env.GITHUB_RUN_ID || "manual"}` })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error?.message || `版本发布失败：${response.status}`);
  console.log(JSON.stringify(payload));
})().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
