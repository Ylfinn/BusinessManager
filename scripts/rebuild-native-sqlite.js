const path = require("node:path");
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const { electronVersion } = JSON.parse(fs.readFileSync(path.join(root, "electron-builder.json"), "utf8"));
const cli = path.join(root, "vendor/builder-runtime/node_modules/@electron/rebuild/lib/cli.js");
if (!fs.existsSync(cli)) throw new Error("缺少原生模块重建工具，请先安装 vendor/builder-runtime 依赖。");
const result = spawnSync(process.execPath, [cli, "--version", electronVersion, "--module-dir", path.join(root, "vendor/native-sqlite"),
  "--only", "better-sqlite3", "--force", "--build-from-source"], { cwd: root, env: process.env, stdio: "inherit", windowsHide: true });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
