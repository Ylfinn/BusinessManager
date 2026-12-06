const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {
  assertSignedReleaseContext,
  releaseSignaturePayload,
  verifyReleaseSignature
} = require("../src/update-service");
const {
  MAX_UPDATE_INSTALLER_BYTES,
  MAX_UPDATE_MANIFEST_BYTES,
  assertUpdateManifest
} = require("../src/release-manifest");
const { releaseCapabilityHeaders, releasePublishHeaders, validateReleasePublishEndpoint } = require("./release-request-headers");
const { parseSemVer } = require("../cloud/worker/src/semver.js");
const { validateReleaseEvidence } = require('./release-evidence');

const root = path.resolve(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const releaseVersion = String(process.env.BUSINESS_MANAGER_RELEASE_VERSION || pkg.version).trim();
if (!/^\d+\.\d+\.\d+$/.test(releaseVersion)) throw new Error('发布版本必须是明确的三段版本号。');
const expectedContract = require('../src/shared/update-data-contract').contractForMode(process.env.BUSINESS_MANAGER_BUILD_MODE || 'v2');
const bootstrapPath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(root, "secrets", "cloud-bootstrap-2026-07-20T18-24-30-677Z.json");
const bootstrap = fs.existsSync(bootstrapPath) ? JSON.parse(fs.readFileSync(bootstrapPath, "utf8")) : {};
const githubSecrets = bootstrap.githubSecrets || {};
const workerSecrets = bootstrap.workerSecrets || {};

function required(source, name) {
  const value = String(process.env[name] || source[name] || "").trim();
  if (!value) throw new Error(`production bootstrap 缺少 ${name}。`);
  return value;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function promotionPolicy(internal, environment = process.env) {
  const supplied = name => Object.prototype.hasOwnProperty.call(environment, name);
  const choose = (name, fallback) => supplied(name) ? environment[name] : fallback;
  const minimum = choose('BUSINESS_MANAGER_MINIMUM_SUPPORTED_VERSION', internal.minimumSupportedVersion ?? '');
  assert(typeof minimum === 'string', '最低支持版本必须是有效的 SemVer 或空字符串。');
  const minimumSupportedVersion = minimum.trim();
  assert(minimumSupportedVersion.length <= 40 && (!minimumSupportedVersion || parseSemVer(minimumSupportedVersion)),
    '最低支持版本必须是有效的 SemVer，且不得超过 40 个字符。');
  const rawMandatory = choose('BUSINESS_MANAGER_MANDATORY_UPDATE', internal.mandatory === undefined ? false : internal.mandatory);
  let mandatory;
  if (typeof rawMandatory === 'boolean') mandatory = rawMandatory;
  else if (supplied('BUSINESS_MANAGER_MANDATORY_UPDATE') && typeof rawMandatory === 'string') {
    const value = rawMandatory.trim().toLowerCase();
    assert(['', '0', '1', 'false', 'true'].includes(value), '强制更新策略必须是布尔值或 0/1。');
    mandatory = value === '1' || value === 'true';
  } else throw new Error('强制更新策略必须是布尔值。');
  const notes = choose('BUSINESS_MANAGER_RELEASE_NOTES', internal.notes ?? '');
  assert(typeof notes === 'string' && notes.length <= 20000, '发布说明必须是字符串，且不得超过 20000 个字符。');
  return { minimumSupportedVersion, mandatory, notes };
}

function httpsBaseUrl(value, label) {
  const normalized = String(value || "").trim().replace(/\/$/, "");
  const parsed = new URL(normalized);
  if (parsed.protocol !== "https:") throw new Error(`${label} 必须使用 HTTPS。`);
  return normalized;
}

const apiBaseUrl = httpsBaseUrl(process.env.BUSINESS_MANAGER_CLOUD_API_BASE_URL || "https://api.falleaf.cc.cd", "公共更新 API");
const publishApiBaseUrl = httpsBaseUrl(process.env.BUSINESS_MANAGER_RELEASE_PUBLISH_API_BASE_URL || apiBaseUrl, "发布 API");
const publishToken = String(process.env.BUSINESS_MANAGER_RELEASE_PUBLISH_TOKEN || workerSecrets.RELEASE_PUBLISH_TOKEN || "").trim();
if (!publishToken) throw new Error("production 发布缺少 BUSINESS_MANAGER_RELEASE_PUBLISH_TOKEN。");
const publicJwk = JSON.parse(Buffer.from(required(githubSecrets, "BUSINESS_MANAGER_RELEASE_SIGNING_PUBLIC_JWK_B64"), "base64url").toString("utf8"));
const privateJwk = JSON.parse(Buffer.from(required(githubSecrets, "BUSINESS_MANAGER_RELEASE_SIGNING_PRIVATE_JWK_B64"), "base64url").toString("utf8"));
validateReleasePublishEndpoint(apiBaseUrl, publishApiBaseUrl);
const useReleaseGatewayRead = publishApiBaseUrl !== apiBaseUrl;
const releaseReadHeaders = useReleaseGatewayRead
  ? { ...releasePublishHeaders(publishToken), accept: "application/json" }
  : { accept: "application/json", ...releaseCapabilityHeaders(expectedContract) };

async function fetchWithTimeout(url, options = {}, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(url, { redirect: 'error', ...options, signal: controller.signal });
  } catch (error) {
    clearTimeout(timer);
    throw error;
  }
  if (!response.body) { clearTimeout(timer); return response; }
  const reader = response.body.getReader();
  return new Response(new ReadableStream({
    async pull(output) {
      try {
        const { done, value } = await reader.read();
        if (done) { clearTimeout(timer); reader.releaseLock(); output.close(); }
        else output.enqueue(value);
      } catch (error) { clearTimeout(timer); try { reader.releaseLock(); } catch {} output.error(error); }
    },
    async cancel(reason) { clearTimeout(timer); await reader.cancel(reason).catch(() => {}); try { reader.releaseLock(); } catch {} }
  }), response);
}

function releaseKeyFromUrl(value, expectedPrefix) {
  const url = new URL(String(value || ""));
  const apiOrigin = new URL(apiBaseUrl).origin;
  assert(url.protocol === "https:" && url.origin === apiOrigin, "internal 发布文件地址不在可信更新域名内。");
  const marker = "/v1/releases/files/";
  const index = url.pathname.indexOf(marker);
  assert(index >= 0, "internal 发布文件地址不是可信 R2 文件地址。");
  const key = decodeURIComponent(url.pathname.slice(index + marker.length));
  assert(key.startsWith(expectedPrefix) && !key.includes("..") && !key.includes("\\"), "internal 发布文件键不属于当前版本的可信目录。");
  return key;
}

function urlForKey(key) {
  return `${apiBaseUrl}/v1/releases/files/${encodeURIComponent(key)}`;
}

function readUrlForKey(key) {
  const base = useReleaseGatewayRead ? publishApiBaseUrl : apiBaseUrl;
  return `${base}/v1/releases/files/${encodeURIComponent(key)}`;
}

async function readBoundedResponse(response, limit) {
  const declared = Number(response.headers.get("content-length") || 0);
  assert(!declared || declared <= limit, `响应正文超过 ${limit} 字节限制。`);
  if (typeof response.body?.getReader !== "function") {
    const buffer = Buffer.from(await response.arrayBuffer());
    assert(buffer.length <= limit, `响应正文超过 ${limit} 字节限制。`);
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value || []);
      total += chunk.length;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new Error(`响应正文超过 ${limit} 字节限制。`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total);
}

(async () => {
  const evidence = await validateReleaseEvidence({ indexPath: process.env.BUSINESS_MANAGER_RELEASE_EVIDENCE,
    repository: root, phase: 'stable', version: releaseVersion });
  const internalResponse = await fetchWithTimeout(`${useReleaseGatewayRead ? publishApiBaseUrl : apiBaseUrl}/v1/releases/latest?channel=internal&platform=win32&arch=x64`, {
    headers: releaseReadHeaders
  });
  assert(internalResponse.ok, `internal 元数据读取失败：HTTP ${internalResponse.status}`);
  const internalPayload = await internalResponse.json();
  const internal = internalPayload?.release;
  assert(internalPayload?.available && internal, "没有可提升的 internal 版本。");
  assert(String(internal.version) === releaseVersion, `internal 版本 ${internal.version} 与当前发布版本 ${releaseVersion} 不一致。`);
  assert(internal.sha512 === evidence.sha512 && Number(internal.fileSize) === evidence.fileSize,
    'internal 安装包与完成安装、升级、恢复验收的构建哈希不同。');
  assert(JSON.stringify(internal.dataContract) === JSON.stringify(expectedContract), 'internal 数据契约与本次桥接、过渡或目标构建类型不一致。');
  assert(verifyReleaseSignature(internal, publicJwk), "internal 元数据签名无效，拒绝提升。");
  assertSignedReleaseContext(internal, {
    channel: "internal",
    platform: "win32",
    arch: "x64",
    config: {
      feedUrl: `${apiBaseUrl}/v1/releases/feed`,
      metadataUrl: `${apiBaseUrl}/v1/releases/latest`
    }
  });
  const policy = promotionPolicy(internal);

  const expectedPrefix = `releases/internal/v${releaseVersion}/`;
  const manifestKey = releaseKeyFromUrl(internal.manifestUrl, expectedPrefix);
  const installerKey = releaseKeyFromUrl(internal.installerUrl, expectedPrefix);
  const installerName = `BusinessManager-Setup-${releaseVersion}.exe`;
  assert(path.posix.basename(manifestKey) === "latest.yml", "internal 清单文件名必须是 latest.yml。");
  assert(path.posix.basename(installerKey) === installerName, "internal 安装包文件名与版本不一致。");
  assert(path.posix.dirname(manifestKey) === path.posix.dirname(installerKey), "internal 清单与安装包不属于同一次构建。");

  const manifestResponse = await fetchWithTimeout(readUrlForKey(manifestKey), { headers: releaseReadHeaders });
  assert(manifestResponse.ok, `internal latest.yml 读取失败：HTTP ${manifestResponse.status}`);
  const manifestBuffer = await readBoundedResponse(manifestResponse, MAX_UPDATE_MANIFEST_BYTES);
  const manifestInfo = assertUpdateManifest(manifestBuffer, {
    version: releaseVersion,
    installerName,
    sha512: internal.sha512,
    fileSize: internal.fileSize
  });

  const installerResponse = await fetchWithTimeout(readUrlForKey(installerKey), { headers: releaseReadHeaders }, 10 * 60 * 1000);
  assert(installerResponse.ok, `internal 安装包读取失败：HTTP ${installerResponse.status}`);
  const declaredSize = Number(installerResponse.headers.get("content-length") || 0);
  assert(declaredSize === Number(internal.fileSize), "internal 安装包大小与元数据不一致。");
  assert(declaredSize > 0 && declaredSize <= MAX_UPDATE_INSTALLER_BYTES, "internal 安装包大小超出安全限制。");
  const hash = crypto.createHash("sha512");
  let received = 0;
  if (typeof installerResponse.body?.getReader !== "function") {
    const installerBytes = Buffer.from(await installerResponse.arrayBuffer());
    received = installerBytes.length;
    hash.update(installerBytes);
  } else {
    const reader = installerResponse.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value || []);
        received += chunk.length;
        if (received > MAX_UPDATE_INSTALLER_BYTES || received > declaredSize) {
          await reader.cancel().catch(() => {});
          throw new Error("internal 安装包响应大小超出清单声明。");
        }
        hash.update(chunk);
      }
    } finally {
      reader.releaseLock?.();
    }
  }
  assert(received === Number(internal.fileSize) && received === Number(manifestInfo.file.size), "internal 安装包实际大小与清单不一致。");
  assert(hash.digest("base64") === String(internal.sha512), "internal 安装包实际 SHA-512 与签名元数据不一致。");

  const release = {
    version: releaseVersion,
    channel: "stable",
    platform: "win32",
    arch: "x64",
    ...policy,
    sha512: String(internal.sha512),
    fileSize: received,
    publishedAt: new Date().toISOString(),
    manifestUrl: urlForKey(manifestKey),
    installerUrl: urlForKey(installerKey),
    ...(internal.dataContract?{dataContract:internal.dataContract}:{})
  };
  const privateKey = crypto.createPrivateKey({ key: privateJwk, format: "jwk" });
  release.signature = crypto.sign(privateJwk.kty === "OKP" ? null : "sha256", Buffer.from(releaseSignaturePayload(release), "utf8"), privateKey).toString("base64url");
  if(release.dataContract?.mode==='bridge')release.legacySignature=crypto.sign(privateJwk.kty==='OKP'?null:'sha256',Buffer.from(releaseSignaturePayload({...release,dataContract:undefined}),'utf8'),privateKey).toString('base64url');
  assert(verifyReleaseSignature(release, publicJwk), "stable 元数据本地签名校验失败。");

  const response = await fetchWithTimeout(`${publishApiBaseUrl}/v1/releases/publish`, {
    method: "POST",
    headers: releasePublishHeaders(publishToken),
    body: JSON.stringify({
      ...release,
      manifestKey,
      installerKey,
      reason: `Promote verified internal v${releaseVersion} to stable without rebuilding`
    })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error?.message || `stable 提升失败：HTTP ${response.status}`);
  console.log(JSON.stringify({ ok: true, promoted: true, version: releaseVersion, channel: "stable", reused: { manifestKey, installerKey } }));
})().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
