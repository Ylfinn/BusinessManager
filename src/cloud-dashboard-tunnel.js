"use strict";

const fs = require("fs");
const crypto = require("crypto");
const { spawn } = require("child_process");

function createCloudDashboardTunnel(options = {}) {
  const executable = String(options.executable || "").trim();
  const token = String(options.token || "").trim();
  const expectedSha256 = String(options.sha256 || "").trim().toLowerCase();
  let child = null;
  let stopping = false;
  let verificationError = "";

  function verifyExecutable() {
    if (!expectedSha256) return true;
    try {
      const actual = crypto.createHash("sha256").update(fs.readFileSync(executable)).digest("hex").toLowerCase();
      if (actual === expectedSha256) return true;
      verificationError = "cloudflared SHA-256 校验失败。";
      return false;
    } catch (_error) {
      verificationError = "cloudflared 文件无法校验。";
      return false;
    }
  }

  function status() {
    return { configured: Boolean(executable && token && fs.existsSync(executable) && !verificationError), running: Boolean(child && child.exitCode === null), executable: executable ? "configured" : "missing", verificationError };
  }

  return {
    start() {
      if (!executable || !token || !fs.existsSync(executable) || !verifyExecutable()) return Promise.resolve(status());
      if (child && child.exitCode === null) return Promise.resolve(status());
      stopping = false;
      child = spawn(executable, ["tunnel", "--no-autoupdate", "run", "--token", token], {
        windowsHide: true,
        detached: false,
        stdio: "ignore"
      });
      child.once("exit", () => { if (!stopping) child = null; });
      child.once("error", () => { child = null; });
      return Promise.resolve(status());
    },
    stop() {
      stopping = true;
      if (!child || child.exitCode !== null) { child = null; return Promise.resolve(); }
      const current = child;
      child = null;
      return new Promise((resolve) => {
        current.once("exit", resolve);
        current.kill();
        setTimeout(() => { try { current.kill("SIGKILL"); } catch (_error) {} resolve(); }, 3000).unref?.();
      });
    },
    status
  };
}

module.exports = { createCloudDashboardTunnel };
