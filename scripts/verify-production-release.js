const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { assertSignedReleaseContext, verifyReleaseSignature } = require("../src/update-service");
const { MAX_UPDATE_INSTALLER_BYTES, MAX_UPDATE_MANIFEST_BYTES, assertUpdateManifest } = require("../src/release-manifest");
const { releaseCapabilityHeaders } = require('./release-request-headers');
const fetch = (url, options = {}) => globalThis.fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000), ...options });

const root = path.resolve(__dirname, "..");
const apiBaseUrl = "https://api.falleaf.cc.cd";
const channelArgument = process.argv.find((value) => value.startsWith("--channel="));
const channel = String(channelArgument ? channelArgument.slice("--channel=".length) : "stable").trim();
if (!new Set(["internal", "stable"]).has(channel)) throw new Error("--channel 只支持 internal 或 stable。");
const contractArgument = process.argv.find(value => value.startsWith('--contract='));
const expectedContract = require('../src/shared/update-data-contract').contractForMode(contractArgument
  ? contractArgument.slice('--contract='.length) : process.env.BUSINESS_MANAGER_BUILD_MODE || 'v2');
const capabilityHeaders = releaseCapabilityHeaders(expectedContract);

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function rangeBytes(url, start, end) {
  const response = await fetch(url, { headers: { range: `bytes=${start}-${end}` } });
  assert(response.status === 206, `Range 请求应返回 206，实际为 ${response.status}。`);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert(bytes.length === end - start + 1, "Range 响应长度不正确。");
  assert(response.headers.get("content-range") === `bytes ${start}-${end}/${release.fileSize}`, "Content-Range 不正确。");
  return bytes;
}

async function boundedResponseBuffer(response, limit) {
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

async function downloadInstallerDigest(url, expectedSize) {
  const response = await fetch(url, { headers: { accept: "application/octet-stream" }, signal: AbortSignal.timeout(10 * 60 * 1000) });
  assert(response.ok, `安装包完整下载返回 ${response.status}。`);
  const declared = Number(response.headers.get("content-length") || 0);
  assert(declared === expectedSize, "安装包完整下载 Content-Length 不正确。");
  assert(declared > 0 && declared <= MAX_UPDATE_INSTALLER_BYTES, "安装包完整下载大小超出安全限制。");
  const hash = crypto.createHash("sha512");
  let received = 0;
  if (typeof response.body?.getReader !== "function") {
    const bytes = Buffer.from(await response.arrayBuffer());
    received = bytes.length;
    hash.update(bytes);
  } else {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value || []);
        received += chunk.length;
        if (received > expectedSize || received > MAX_UPDATE_INSTALLER_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error("安装包完整下载大小超出元数据声明。");
        }
        hash.update(chunk);
      }
    } finally {
      reader.releaseLock?.();
    }
  }
  assert(received === expectedSize, "安装包完整下载长度与元数据不一致。");
  return { received, sha512: hash.digest("base64") };
}

let release;

(async () => {
  const healthGet = await fetch(`${apiBaseUrl}/health`);
  const healthHead = await fetch(`${apiBaseUrl}/health`, { method: "HEAD" });
  assert(healthHead.status === healthGet.status, "API 健康检查 HEAD 与 GET 状态不一致。");
  assert(healthHead.headers.get("content-type") === healthGet.headers.get("content-type"), "API 健康检查 HEAD 与 GET 内容类型不一致。");
  assert(await healthHead.text() === "", "API 健康检查 HEAD 不应返回正文。");
  const response = await fetch(`${apiBaseUrl}/v1/releases/latest?channel=${channel}&platform=win32&arch=x64`, {
    headers: { accept: "application/json", ...capabilityHeaders }
  });
  const metadataHead = await fetch(`${apiBaseUrl}/v1/releases/latest?channel=${channel}&platform=win32&arch=x64`, { method: "HEAD", headers: capabilityHeaders });
  assert(metadataHead.status === response.status, `API ${channel} 元数据 HEAD 与 GET 状态不一致。`);
  assert(metadataHead.headers.get("content-type") === response.headers.get("content-type"), `API ${channel} 元数据 HEAD 与 GET 内容类型不一致。`);
  assert(await metadataHead.text() === "", `API ${channel} 元数据 HEAD 不应返回正文。`);
  assert(response.ok, `${channel} API 返回 ${response.status}。`);
  const payload = await response.json();
  assert(payload?.ok === true && payload.available === true && payload.release, `production ${channel} 尚不可用。`);
  release = payload.release;
  assert(JSON.stringify(release.dataContract) === JSON.stringify(expectedContract), '线上安装数据契约与本次桥接、过渡或目标版本不一致。');

  let siteMetadataHead = null;
  if (channel === "stable") {
    const siteMetadataGet = await fetch("https://falleaf.cc.cd/api/releases/latest");
    siteMetadataHead = await fetch("https://falleaf.cc.cd/api/releases/latest", { method: "HEAD" });
    assert(siteMetadataHead.status === siteMetadataGet.status, "官网 stable 摘要 HEAD 与 GET 状态不一致。");
    assert(siteMetadataHead.headers.get("content-type") === siteMetadataGet.headers.get("content-type"), "官网 stable 摘要 HEAD 与 GET 内容类型不一致。");
    assert(siteMetadataHead.headers.get("cache-control") === siteMetadataGet.headers.get("cache-control"), "官网 stable 摘要 HEAD 与 GET 缓存头不一致。");
    assert(await siteMetadataHead.text() === "", "官网 stable 摘要 HEAD 不应返回正文。");
    if (expectedContract.schemaVersion === 19) {
      const siteMetadata = await siteMetadataGet.json();
      assert(siteMetadata.release?.version === release.version, '官网新安装入口未指向当前目标版本。');
      const redirect = await fetch('https://falleaf.cc.cd/download/windows', { redirect: 'manual' });
      assert(redirect.status === 302 && redirect.headers.get('location') === release.installerUrl, '官网新安装下载未指向已核验的目标安装包。');
    }
  }

  const releaseConfig = JSON.parse(fs.readFileSync(path.join(root, "build", "generated", "business-manager-release.json"), "utf8"));
  assertSignedReleaseContext(release, {
    channel,
    platform: "win32",
    arch: "x64",
    config: releaseConfig.updates
  });
  assert(verifyReleaseSignature(release, releaseConfig.updates.manifestPublicKeyJwk), "production 发布元数据签名无效。");

  const dist = path.join(root, "dist", "nsis");
  const packageVersion = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  assert(String(release.version) === String(packageVersion), `production ${channel} 版本 ${release.version} 与本地版本 ${packageVersion} 不一致。`);
  const installerName = `BusinessManager-Setup-${packageVersion}.exe`;
  assert(installerName, "本地未找到用于核对的 NSIS 安装包。");
  const installerPath = path.join(dist, installerName);
  const installer = fs.readFileSync(installerPath);
  assert(installer.length === Number(release.fileSize), "production 文件大小与本地安装包不一致。");
  assert(crypto.createHash("sha512").update(installer).digest("base64") === release.sha512, "production SHA-512 与本地安装包不一致。");

  const head = await fetch(release.installerUrl, { method: "HEAD" });
  assert(head.ok, `安装包 HEAD 返回 ${head.status}。`);
  assert(Number(head.headers.get("content-length")) === installer.length, "安装包 HEAD 长度不正确。");
  assert(head.headers.get("accept-ranges") === "bytes", "安装包未声明断点下载支持。");

  const sampleSize = Math.min(1024, installer.length);
  const first = await rangeBytes(release.installerUrl, 0, sampleSize - 1);
  const lastStart = installer.length - sampleSize;
  const last = await rangeBytes(release.installerUrl, lastStart, installer.length - 1);
  assert(crypto.timingSafeEqual(first, installer.subarray(0, sampleSize)), "安装包首段 Range 内容不一致。");
  assert(crypto.timingSafeEqual(last, installer.subarray(lastStart)), "安装包尾段 Range 内容不一致。");
  const downloaded = await downloadInstallerDigest(release.installerUrl, installer.length);
  assert(downloaded.sha512 === release.sha512, "安装包完整下载 SHA-512 与发布元数据不一致。");

  const manifestResponse = await fetch(release.manifestUrl);
  assert(manifestResponse.ok, `更新清单返回 ${manifestResponse.status}。`);
  const manifest = await boundedResponseBuffer(manifestResponse, MAX_UPDATE_MANIFEST_BYTES);
  assertUpdateManifest(manifest, {
    version: release.version,
    installerName,
    sha512: release.sha512,
    fileSize: release.fileSize
  });

  console.log(JSON.stringify({
    ok: true,
    channel,
    version: release.version,
    fileSize: release.fileSize,
    metadataSignature: "valid",
    healthHead: healthHead.status,
    metadataHead: metadataHead.status,
    siteMetadataHead: siteMetadataHead?.status || null,
    head: head.status,
    range: "first-and-last-1024-match",
    downloadedBytes: downloaded.received,
    downloadedSha512: "match",
    cacheControl: head.headers.get("cache-control")
  }));
})().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
