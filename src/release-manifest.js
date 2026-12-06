const path = require("path");

const MAX_UPDATE_MANIFEST_BYTES = 64 * 1024;
const MAX_UPDATE_INSTALLER_BYTES = 512 * 1024 * 1024;

function manifestError(message) {
  const error = new Error(message);
  error.code = "UPDATE_MANIFEST_INVALID";
  return error;
}

function scalar(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replaceAll("''", "'");
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try { return JSON.parse(raw); } catch (_error) { throw manifestError("更新清单包含无效的引号文本。"); }
  }
  if (/^[!&*]|[{}[\]]/.test(raw)) throw manifestError("更新清单包含不支持的 YAML 结构。");
  return raw;
}

function assignOnce(target, key, value, label = key) {
  if (Object.prototype.hasOwnProperty.call(target, key)) throw manifestError(`更新清单重复声明 ${label}。`);
  target[key] = value;
}

function parseUpdateManifest(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ""), "utf8");
  if (!buffer.length || buffer.length > MAX_UPDATE_MANIFEST_BYTES) {
    throw manifestError(`更新清单大小必须在 1–${MAX_UPDATE_MANIFEST_BYTES} 字节之间。`);
  }
  const source = buffer.toString("utf8");
  if (source.includes("\u0000")) throw manifestError("更新清单包含无效字符。");
  const result = { files: [] };
  let filesSeen = false;
  let inFiles = false;
  let currentFile = null;
  for (const line of source.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.match(/^\s*/)?.[0].length || 0;
    if (/\t/.test(line.slice(0, indent))) throw manifestError("更新清单不能使用制表符缩进。");
    const content = line.trim();
    if (indent === 0) {
      currentFile = null;
      const match = content.match(/^([A-Za-z][A-Za-z0-9_-]*):(?:\s*(.*))?$/);
      if (!match) throw manifestError("更新清单顶层格式无效。");
      const [, key, rawValue = ""] = match;
      inFiles = key === "files";
      if (inFiles) {
        if (filesSeen) throw manifestError("更新清单重复声明 files。");
        filesSeen = true;
        if (rawValue) throw manifestError("更新清单 files 必须是列表。");
        continue;
      }
      if (["version", "path", "sha512", "releaseDate"].includes(key)) assignOnce(result, key, scalar(rawValue));
      continue;
    }
    if (!inFiles) continue;
    if (indent === 2 && content.startsWith("- ")) {
      const match = content.slice(2).match(/^([A-Za-z][A-Za-z0-9_-]*):(?:\s*(.*))?$/);
      if (!match) throw manifestError("更新清单 files 项格式无效。");
      currentFile = {};
      result.files.push(currentFile);
      assignOnce(currentFile, match[1], scalar(match[2]), `files.${match[1]}`);
      continue;
    }
    if (indent >= 4 && currentFile) {
      const match = content.match(/^([A-Za-z][A-Za-z0-9_-]*):(?:\s*(.*))?$/);
      if (!match) throw manifestError("更新清单 files 字段格式无效。");
      assignOnce(currentFile, match[1], scalar(match[2]), `files.${match[1]}`);
      continue;
    }
    throw manifestError("更新清单 files 缩进无效。");
  }
  if (!filesSeen) throw manifestError("更新清单缺少 files 列表。");
  return result;
}

function safeInstallerName(value) {
  const name = String(value || "").trim().replaceAll("\\", "/");
  if (!name || name.includes("/") || name === "." || name === ".." || path.basename(name) !== name || !/^[A-Za-z0-9_.-]+\.exe$/i.test(name)) {
    throw manifestError("更新清单安装包文件名无效。");
  }
  return name;
}

function assertUpdateManifest(input, expected = {}) {
  const manifest = input && typeof input === "object" && Array.isArray(input.files) ? input : parseUpdateManifest(input);
  const version = String(manifest.version || "").trim();
  const manifestPath = safeInstallerName(manifest.path);
  const sha512 = String(manifest.sha512 || "").trim();
  const shaBytes = Buffer.from(sha512, "base64");
  if (!version) throw manifestError("更新清单缺少版本号。");
  if (shaBytes.length !== 64 || shaBytes.toString("base64") !== sha512) throw manifestError("更新清单 SHA-512 无效。");
  const file = manifest.files.find((entry) => String(entry.url || entry.path || "").trim() === manifestPath);
  if (!file) throw manifestError("更新清单 files 未包含 path 指定的安装包。");
  const fileName = safeInstallerName(file.url || file.path);
  const fileSha512 = String(file.sha512 || "").trim();
  const fileSize = Number(file.size);
  if (fileName !== manifestPath) throw manifestError("更新清单安装包文件名不一致。");
  if (fileSha512 !== sha512) throw manifestError("更新清单顶层与 files 的 SHA-512 不一致。");
  if (!Number.isSafeInteger(fileSize) || fileSize <= 0 || fileSize > MAX_UPDATE_INSTALLER_BYTES) {
    throw manifestError(`更新安装包大小必须在 1–${MAX_UPDATE_INSTALLER_BYTES} 字节之间。`);
  }
  if (expected.version !== undefined && version !== String(expected.version)) throw manifestError("更新清单版本与发布版本不一致。");
  if (expected.installerName !== undefined && fileName !== safeInstallerName(expected.installerName)) throw manifestError("更新清单安装包文件名与发布文件不一致。");
  if (expected.sha512 !== undefined && sha512 !== String(expected.sha512)) throw manifestError("更新清单 SHA-512 与发布文件不一致。");
  if (expected.fileSize !== undefined && fileSize !== Number(expected.fileSize)) throw manifestError("更新清单安装包大小与发布文件不一致。");
  return { ...manifest, version, path: manifestPath, sha512, file: { ...file, url: fileName, sha512: fileSha512, size: fileSize } };
}

module.exports = {
  MAX_UPDATE_INSTALLER_BYTES,
  MAX_UPDATE_MANIFEST_BYTES,
  assertUpdateManifest,
  parseUpdateManifest,
  safeInstallerName
};
