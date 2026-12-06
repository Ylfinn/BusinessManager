const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const { PINNED_CLOUDFLARED, verifyFile } = require("./prepare-cloudflared");

const cwd = path.resolve(__dirname, "..");
const distRoot = path.join(cwd, "dist");
const portableRoot = path.join(distRoot, "BusinessManager-Portable");
const appRoot = path.join(portableRoot, "resources", "app");
const resourcesRoot = path.join(portableRoot, "resources");
const electronDist = path.join(cwd, "vendor", "test-runner", "node_modules", "electron", "dist");
const sourcePackage = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
const MAX_PORTABLE_BYTES = 520 * 1024 * 1024;
const cloudflaredSource = path.join(cwd, "build", "cloudflared", "cloudflared.exe");

function prepareCloudflared() {
  const result = spawnSync(process.execPath, [path.join(__dirname, "prepare-cloudflared.js")], {
    cwd,
    env: process.env,
    stdio: "inherit",
    windowsHide: true
  });
  assert(result.status === 0, "无法准备已校验的 cloudflared Windows 运行时。", { status: result.status });
  assert(fs.existsSync(cloudflaredSource), "cloudflared Windows 运行时不存在。", { cloudflaredSource });
}

function assert(condition, message, detail = null) {
  if (condition) return;
  const suffix = detail ? ` ${JSON.stringify(detail)}` : "";
  throw new Error(`${message}${suffix}`);
}

function ensureInside(parent, target) {
  const parentPath = path.resolve(parent);
  const targetPath = path.resolve(target);
  assert(targetPath === parentPath || targetPath.startsWith(`${parentPath}${path.sep}`), "Refusing to write outside the intended package directory.", { parentPath, targetPath });
}

function copyDir(source, target, options = {}) {
  assert(fs.existsSync(source), `Missing package source: ${source}`);
  fs.cpSync(source, target, {
    recursive: true,
    force: true,
    filter: (src) => {
      const name = path.basename(src);
      if (options.excludeNames?.has(name)) return false;
      return true;
    }
  });
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function sourceHash(relativePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(path.join(cwd, relativePath))).digest("hex");
}

function copyAppSources() {
  fs.mkdirSync(appRoot, { recursive: true });
  const dataContract=require('../src/shared/update-data-contract').contractForMode(process.env.BUSINESS_MANAGER_BUILD_MODE||'v2');
  const config=JSON.parse(fs.readFileSync(path.join(cwd,'src','release-config.json'),'utf8'));
  writeJson(path.join(resourcesRoot,'update-data-contract.json'),dataContract);
  writeJson(path.join(resourcesRoot,'business-manager-release.json'),{...config,dataContract});
  copyDir(path.join(cwd, "src"), path.join(appRoot, "src"));
  copyDir(path.join(cwd, "database"), path.join(appRoot, "database"));
  fs.mkdirSync(path.join(appRoot, "vendor"), { recursive: true });
  copyDir(path.join(cwd, "vendor", "native-sqlite"), path.join(appRoot, "vendor", "native-sqlite"));
  copyDir(path.join(cwd, "vendor", "sqljs"), path.join(appRoot, "vendor", "sqljs"));
  copyDir(path.join(cwd, "vendor", "ai-runtime"), path.join(appRoot, "vendor", "ai-runtime"));
  copyDir(path.join(cwd, "vendor", "mobile-security"), path.join(appRoot, "vendor", "mobile-security"));
  copyDir(path.join(cwd, "vendor", "qr-runtime"), path.join(appRoot, "vendor", "qr-runtime"));
  copyDir(path.join(cwd, "vendor", "update-runtime"), path.join(appRoot, "vendor", "update-runtime"));
  copyDir(path.join(cwd, "vendor", "ui-motion"), path.join(appRoot, "vendor", "ui-motion"));
  fs.mkdirSync(path.join(resourcesRoot, "cloudflared"), { recursive: true });
  fs.copyFileSync(cloudflaredSource, path.join(resourcesRoot, "cloudflared", "cloudflared.exe"));
  writeJson(path.join(appRoot, "package.json"), {
    name: sourcePackage.name,
    version: sourcePackage.version,
    description: sourcePackage.description,
    main: sourcePackage.main
  });
}

function removePath(target) {
  if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
}

function prunePortableRuntime() {
  const localesRoot = path.join(portableRoot, "locales");
  if (fs.existsSync(localesRoot)) {
    for (const entry of fs.readdirSync(localesRoot)) {
      if (!["en-US.pak", "zh-CN.pak"].includes(entry)) removePath(path.join(localesRoot, entry));
    }
  }

  const nativeModules = path.join(appRoot, "vendor", "native-sqlite", "node_modules");
  if (fs.existsSync(nativeModules)) {
    for (const entry of fs.readdirSync(nativeModules)) {
      if (!["better-sqlite3", "bindings", "file-uri-to-path"].includes(entry)) removePath(path.join(nativeModules, entry));
    }
  }
  const betterSqlite = path.join(nativeModules, "better-sqlite3");
  for (const entry of ["deps", "src", "binding.gyp", "README.md"]) removePath(path.join(betterSqlite, entry));
  const betterSqliteBuild = path.join(betterSqlite, "build");
  if (fs.existsSync(betterSqliteBuild)) {
    for (const entry of fs.readdirSync(betterSqliteBuild)) {
      if (entry !== "Release") removePath(path.join(betterSqliteBuild, entry));
    }
  }
  const betterSqliteRelease = path.join(betterSqliteBuild, "Release");
  if (fs.existsSync(betterSqliteRelease)) {
    for (const entry of fs.readdirSync(betterSqliteRelease)) {
      if (entry !== "better_sqlite3.node") removePath(path.join(betterSqliteRelease, entry));
    }
  }

  const sqlJsRoot = path.join(appRoot, "vendor", "sqljs", "node_modules", "sql.js");
  for (const entry of ["AUTHORS", "CONTRIBUTING.md", "README.md", "logo.svg"]) removePath(path.join(sqlJsRoot, entry));
  const sqlJsDist = path.join(sqlJsRoot, "dist");
  if (fs.existsSync(sqlJsDist)) {
    for (const entry of fs.readdirSync(sqlJsDist)) {
      if (!["sql-wasm.js", "sql-wasm.wasm"].includes(entry)) removePath(path.join(sqlJsDist, entry));
    }
  }

  const qrRuntimeRoot = path.join(appRoot, "vendor", "qr-runtime");
  const qrRuntimeModules = path.join(qrRuntimeRoot, "node_modules");
  if (fs.existsSync(qrRuntimeModules)) {
    for (const entry of fs.readdirSync(qrRuntimeModules)) {
      if (!["qrcode", "dijkstrajs", "pngjs", "yargs", "yargs-parser", "cliui", "find-up", "locate-path", "p-limit", "p-locate", "path-exists", "require-directory", "string-width", "strip-ansi", "wrap-ansi", "decamelize", "camelcase", "emoji-regex", "is-fullwidth-code-point", "which-module", "y18n"].includes(entry)) removePath(path.join(qrRuntimeModules, entry));
    }
  }

  const removableExtensions = new Set([".map", ".pdb", ".obj", ".iobj", ".ipdb"]);
  const visit = (directory) => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (["test", "tests", "docs", "examples"].includes(entry.name.toLowerCase())) removePath(fullPath);
        else visit(fullPath);
      } else if (removableExtensions.has(path.extname(entry.name).toLowerCase())) {
        removePath(fullPath);
      }
    }
  };
  visit(path.join(appRoot, "vendor"));
}

function directorySize(root) {
  let total = 0;
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(fullPath);
      else total += fs.statSync(fullPath).size;
    }
  };
  visit(root);
  return total;
}

function writePortableDocs() {
  const readme = [
    "BusinessManager Portable",
    "",
    "Run BusinessManager.exe to start the desktop app.",
    "Customer computers do not need Node.js, npm, Visual Studio Build Tools, or better-sqlite3 installed separately.",
    "Business data is stored under the current Windows user data directory in business-manager-offline.",
    "Export a backup from Data Management before moving this software to another computer."
  ].join("\r\n");
  fs.writeFileSync(path.join(portableRoot, "PORTABLE_README.txt"), readme, "utf8");
  writeJson(path.join(portableRoot, "portable-manifest.json"), {
    product: "BusinessManager",
    packageType: "windows-portable",
    appVersion: sourcePackage.version,
    electronVersion: "43.8.7",
    generatedAt: new Date().toISOString(),
    sourceHashes: {
      main: sourceHash("src/main.js"),
      store: sourceHash("src/store.js"),
      renderer: sourceHash("src/renderer/app.js"),
      mobileServer: sourceHash("src/mobile-server.js")
    },
    entry: "BusinessManager.exe",
    appPath: "resources/app",
    nativeSqlite: "resources/app/vendor/native-sqlite/node_modules/better-sqlite3/build/Release/better_sqlite3.node",
    sqljsFallback: "resources/app/vendor/sqljs/node_modules/sql.js",
    aiRuntime: "resources/app/vendor/ai-runtime/node_modules",
    mobileSecurity: "resources/app/vendor/mobile-security/node_modules/selfsigned",
    qrRuntime: "resources/app/vendor/qr-runtime/node_modules/qrcode",
    updateRuntime: "resources/app/vendor/update-runtime/node_modules/electron-updater",
    cloudflared: "resources/cloudflared/cloudflared.exe",
    cloudflaredVersion: PINNED_CLOUDFLARED.version,
    cloudflaredSha256: PINNED_CLOUDFLARED.sha256,
    customerRequiresNode: false,
    customerRequiresNpm: false,
    customerRequiresBuildTools: false
  });
}

function findForbiddenPackageArtifacts(root) {
  if (!fs.existsSync(root)) return [];
  const forbidden = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.name === "output" || entry.name.startsWith(".test-debug") || entry.name.startsWith(".tmp-")) {
        forbidden.push(path.relative(root, fullPath));
        continue;
      }
      if (entry.isDirectory()) visit(fullPath);
    }
  };
  visit(root);
  return forbidden;
}

function verifyPortableFiles() {
  const required = [
    path.join(portableRoot, "BusinessManager.exe"),
    path.join(portableRoot, "resources", "app", "src", "main.js"),
    path.join(portableRoot, "resources", "app", "src", "store.js"),
    path.join(portableRoot, "resources", "app", "database", "schema.sql"),
    path.join(portableRoot, "resources", "app", "vendor", "native-sqlite", "node_modules", "better-sqlite3", "build", "Release", "better_sqlite3.node"),
    path.join(portableRoot, "resources", "app", "vendor", "sqljs", "node_modules", "sql.js", "dist", "sql-wasm.js"),
    path.join(portableRoot, "resources", "app", "vendor", "ai-runtime", "node_modules", "@e965", "xlsx", "xlsx.js"),
    path.join(portableRoot, "resources", "app", "vendor", "ai-runtime", "node_modules", "csv-parse", "dist", "cjs", "sync.cjs"),
    path.join(portableRoot, "resources", "app", "vendor", "ai-runtime", "node_modules", "pdf-parse", "dist", "pdf-parse", "cjs", "index.cjs"),
    path.join(portableRoot, "resources", "app", "vendor", "mobile-security", "node_modules", "selfsigned", "index.js"),
    path.join(portableRoot, "resources", "app", "vendor", "qr-runtime", "node_modules", "qrcode", "lib", "index.js"),
    path.join(portableRoot, "resources", "app", "vendor", "update-runtime", "node_modules", "electron-updater", "out", "AppUpdater.js"),
    path.join(portableRoot, "resources", "cloudflared", "cloudflared.exe"),
    path.join(portableRoot, "portable-manifest.json")
  ];
  const missing = required.filter((filePath) => !fs.existsSync(filePath));
  assert(missing.length === 0, "Portable package is missing required files.", missing);
  assert(verifyFile(path.join(portableRoot, "resources", "cloudflared", "cloudflared.exe")), "Portable package cloudflared SHA-256 verification failed.");
  assert(!fs.existsSync(path.join(appRoot, ".git")), "Portable package must not include the git directory.");
  assert(!fs.existsSync(path.join(appRoot, "vendor", "test-runner")), "Portable package must not include test runner dependencies.");
  const forbiddenArtifacts = findForbiddenPackageArtifacts(appRoot);
  assert(forbiddenArtifacts.length === 0, "Portable package must not include debug or test output artifacts.", forbiddenArtifacts);
}

function runPortableNativeProbe() {
  const exePath = path.join(portableRoot, "BusinessManager.exe");
  const probeDataRoot = path.join(distRoot, `.portable-probe-data-${process.pid}-${Date.now()}`);
  fs.rmSync(probeDataRoot, { recursive: true, force: true });
  try {
    const result = spawnSync(exePath, [], {
      cwd: portableRoot,
      env: {
        ...process.env,
        BUSINESS_MANAGER_PACKAGE_PROBE: "1",
        BUSINESS_MANAGER_USER_DATA: probeDataRoot
      },
      encoding: "utf8",
      windowsHide: true,
      timeout: 30 * 1000
    });
    assert(result.status === 0, "Portable Electron runtime could not load vendored native SQLite.", {
      status: result.status,
      error: result.error?.message || "",
      stdout: result.stdout.trim(),
      stderr: result.stderr.trim()
    });
    const probeLine = result.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) || "{}";
    const payload = JSON.parse(probeLine);
    assert(
      payload.ok === true
        && payload.engine?.active === "native"
        && payload.backup?.ok === true
        && Number(payload.backup?.size || 0) > 0
        && payload.health?.ok === true
        && payload.health?.relationalAuthoritative === true
        && Number(payload.health?.schemaVersion || 0) >= 2,
      "Portable runtime probe should initialize a clean SQLite profile and pass database health checks.",
      payload
    );
  } finally {
    fs.rmSync(probeDataRoot, { recursive: true, force: true });
  }
}

function packagePortable() {
  prepareCloudflared();
  ensureInside(distRoot, portableRoot);
  fs.rmSync(portableRoot, { recursive: true, force: true });
  fs.mkdirSync(distRoot, { recursive: true });
  copyDir(electronDist, portableRoot);
  const electronExe = path.join(portableRoot, "electron.exe");
  const appExe = path.join(portableRoot, "BusinessManager.exe");
  assert(fs.existsSync(electronExe), "Electron runtime did not contain electron.exe.");
  fs.renameSync(electronExe, appExe);
  copyAppSources();
  prunePortableRuntime();
  writePortableDocs();
  verifyPortableFiles();
  runPortableNativeProbe();
  const packageBytes = directorySize(portableRoot);
  assert(packageBytes <= MAX_PORTABLE_BYTES, "Portable package exceeds the release size budget.", {
    bytes: packageBytes,
    maxBytes: MAX_PORTABLE_BYTES
  });
  console.log(JSON.stringify({
    ok: true,
    package: portableRoot,
    exe: appExe,
    packageBytes
  }));
  console.log("PORTABLE_PACKAGE_PASS");
}

function verifyOnly() {
  verifyPortableFiles();
  runPortableNativeProbe();
  console.log("PORTABLE_VERIFY_PASS");
}

if (process.argv.includes("--verify")) verifyOnly();
else packagePortable();
