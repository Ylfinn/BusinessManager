export const MAX_UPDATE_MANIFEST_BYTES = 64 * 1024;
export const MAX_UPDATE_INSTALLER_BYTES = 512 * 1024 * 1024;

function fail(message) {
  const error = new Error(message);
  error.code = "RELEASE_MANIFEST_INVALID";
  throw error;
}

function scalar(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replaceAll("''", "'");
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try { return JSON.parse(raw); } catch (_error) { fail("更新清单包含无效的引号文本。"); }
  }
  if (/^[!&*]|[{}[\]]/.test(raw)) fail("更新清单包含不支持的 YAML 结构。");
  return raw;
}

function assignOnce(target, key, value) {
  if (Object.prototype.hasOwnProperty.call(target, key)) fail(`更新清单重复声明 ${key}。`);
  target[key] = value;
}

export function parseUpdateManifest(sourceValue) {
  const source = String(sourceValue ?? "").replace(/^\uFEFF/, "");
  const byteLength = new TextEncoder().encode(source).byteLength;
  if (!byteLength || byteLength > MAX_UPDATE_MANIFEST_BYTES) fail("更新清单大小超出限制。");
  if (source.includes("\u0000")) fail("更新清单包含无效字符。");
  const result = { files: [] };
  let filesSeen = false;
  let inFiles = false;
  let currentFile = null;
  for (const line of source.split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.match(/^\s*/)?.[0].length || 0;
    if (/\t/.test(line.slice(0, indent))) fail("更新清单不能使用制表符缩进。");
    const content = line.trim();
    if (indent === 0) {
      currentFile = null;
      const match = content.match(/^([A-Za-z][A-Za-z0-9_-]*):(?:\s*(.*))?$/);
      if (!match) fail("更新清单顶层格式无效。");
      const [, key, rawValue = ""] = match;
      inFiles = key === "files";
      if (inFiles) {
        if (filesSeen) fail("更新清单重复声明 files。");
        filesSeen = true;
        if (rawValue) fail("更新清单 files 必须是列表。");
        continue;
      }
      if (["version", "path", "sha512", "releaseDate"].includes(key)) assignOnce(result, key, scalar(rawValue));
      continue;
    }
    if (!inFiles) continue;
    if (indent === 2 && content.startsWith("- ")) {
      const match = content.slice(2).match(/^([A-Za-z][A-Za-z0-9_-]*):(?:\s*(.*))?$/);
      if (!match) fail("更新清单 files 项格式无效。");
      currentFile = {};
      result.files.push(currentFile);
      assignOnce(currentFile, match[1], scalar(match[2]));
      continue;
    }
    if (indent >= 4 && currentFile) {
      const match = content.match(/^([A-Za-z][A-Za-z0-9_-]*):(?:\s*(.*))?$/);
      if (!match) fail("更新清单 files 字段格式无效。");
      assignOnce(currentFile, match[1], scalar(match[2]));
      continue;
    }
    fail("更新清单 files 缩进无效。");
  }
  if (!filesSeen) fail("更新清单缺少 files 列表。");
  return result;
}

function safeInstallerName(value) {
  const name = String(value || "").trim().replaceAll("\\", "/");
  if (!name || name.includes("/") || !/^[A-Za-z0-9_.-]+\.exe$/i.test(name)) fail("更新清单安装包文件名无效。");
  return name;
}

export function assertUpdateManifest(source, expected = {}) {
  const manifest = parseUpdateManifest(source);
  const version = String(manifest.version || "").trim();
  const manifestPath = safeInstallerName(manifest.path);
  const sha512 = String(manifest.sha512 || "").trim();
  if (!version) fail("更新清单缺少版本号。");
  if (!/^[A-Za-z0-9+/]{86}==$/.test(sha512)) fail("更新清单 SHA-512 无效。");
  const file = manifest.files.find((entry) => String(entry.url || entry.path || "").trim() === manifestPath);
  if (!file) fail("更新清单 files 未包含 path 指定的安装包。");
  const fileName = safeInstallerName(file.url || file.path);
  const fileSize = Number(file.size);
  if (String(file.sha512 || "").trim() !== sha512) fail("更新清单 SHA-512 字段不一致。");
  if (!Number.isSafeInteger(fileSize) || fileSize <= 0 || fileSize > MAX_UPDATE_INSTALLER_BYTES) fail("更新安装包大小超出限制。");
  if (expected.version !== undefined && version !== String(expected.version)) fail("更新清单版本与发布版本不一致。");
  if (expected.installerName !== undefined && fileName !== safeInstallerName(expected.installerName)) fail("更新清单安装包文件名不一致。");
  if (expected.sha512 !== undefined && sha512 !== String(expected.sha512)) fail("更新清单 SHA-512 与发布请求不一致。");
  if (expected.fileSize !== undefined && fileSize !== Number(expected.fileSize)) fail("更新清单安装包大小与发布请求不一致。");
  return { ...manifest, version, path: manifestPath, sha512, file: { ...file, url: fileName, size: fileSize } };
}
