"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const https = require("https");

const root = path.resolve(__dirname, "..");
const PINNED_CLOUDFLARED = Object.freeze({
  version: "2026.8.3",
  fileName: "cloudflared-windows-amd64.exe",
  url: "https://github.com/cloudflare/cloudflared/releases/download/2026.8.3/cloudflared-windows-amd64.exe",
  sha256: "83e726ed18ea78c5ad5213c4c3a3a27051393950d2bc8ed4de69bec12d14eaae"
});
const outputPath = path.join(root, "build", "cloudflared", "cloudflared.exe");

function assertInsideRoot(filePath) {
  const resolved = path.resolve(filePath);
  const rootPath = path.resolve(root);
  if (resolved !== rootPath && !resolved.startsWith(`${rootPath}${path.sep}`)) {
    throw new Error(`拒绝写入项目目录之外的 cloudflared 路径：${resolved}`);
  }
  return resolved;
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex").toLowerCase();
}

function verifyFile(filePath) {
  if (!fs.existsSync(filePath)) return false;
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size < 1024 * 1024) return false;
  return sha256File(filePath) === PINNED_CLOUDFLARED.sha256;
}

function download(url, target, redirects = 0) {
  if (redirects > 5) return Promise.reject(new Error("cloudflared 下载重定向次数过多。"));
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { "user-agent": "BusinessManager-release-builder" } }, (response) => {
      const status = Number(response.statusCode || 0);
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        response.resume();
        download(new URL(response.headers.location, url).toString(), target, redirects + 1).then(resolve, reject);
        return;
      }
      if (status !== 200) {
        response.resume();
        reject(new Error(`cloudflared 下载失败：HTTP ${status}。`));
        return;
      }
      const temporary = `${target}.${process.pid}.${Date.now()}.download`;
      const stream = fs.createWriteStream(temporary, { mode: 0o600 });
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        stream.destroy();
        try { fs.rmSync(temporary, { force: true }); } catch (_cleanupError) {}
        reject(error);
      };
      response.on("error", fail);
      stream.on("error", fail);
      stream.on("finish", () => {
        if (settled) return;
        settled = true;
        try {
          stream.close((closeError) => {
            try {
              if (closeError) throw closeError;
              if (!verifyFile(temporary)) {
                try { fs.rmSync(temporary, { force: true }); } catch (_cleanupError) {}
                reject(new Error(`cloudflared ${PINNED_CLOUDFLARED.version} SHA-256 校验失败。`));
                return;
              }
              fs.renameSync(temporary, target);
              resolve();
            } catch (error) {
              stream.destroy();
              try { fs.rmSync(temporary, { force: true }); } catch (_cleanupError) {}
              reject(error);
            }
          });
        } catch (error) {
          try { fs.rmSync(temporary, { force: true }); } catch (_cleanupError) {}
          reject(error);
        }
      });
      response.pipe(stream);
    });
    request.on("error", reject);
    request.setTimeout(120000, () => request.destroy(new Error("cloudflared 下载超时。")));
  });
}

async function prepare() {
  const target = assertInsideRoot(outputPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (fs.existsSync(target) && !verifyFile(target)) {
    throw new Error(`已有 cloudflared 文件但 SHA-256 不匹配：${target}`);
  }
  if (!verifyFile(target)) await download(PINNED_CLOUDFLARED.url, target);
  if (!verifyFile(target)) throw new Error("cloudflared 固定版本校验未通过。 ");
  return { ...PINNED_CLOUDFLARED, path: target, size: fs.statSync(target).size };
}

if (require.main === module) {
  prepare()
    .then((result) => console.log(JSON.stringify({ ok: true, cloudflared: result })))
    .catch((error) => { console.error(error.message || error); process.exit(1); });
}

module.exports = { PINNED_CLOUDFLARED, outputPath, prepare, sha256File, verifyFile };
