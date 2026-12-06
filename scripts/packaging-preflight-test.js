const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const cwd = path.resolve(__dirname, "..");
const rootPackagePath = path.join(cwd, "package.json");
const nativePackagePath = path.join(cwd, "vendor", "native-sqlite", "package.json");
const nativeLockPath = path.join(cwd, "vendor", "native-sqlite", "package-lock.json");
const mobileSecurityPackagePath = path.join(cwd, "vendor", "mobile-security", "package.json");
const nativeNodePath = path.join(cwd, "vendor", "native-sqlite", "node_modules", "better-sqlite3", "build", "Release", "better_sqlite3.node");
const electronCliPath = path.join(cwd, "vendor", "test-runner", "node_modules", "electron", "cli.js");
const electronAbiPath = path.join(cwd, "vendor", "test-runner", "node_modules", "electron", "abi_version");
const probePath = path.join(cwd, "scripts", "native-sqlite-electron-probe.js");
const portablePackageScriptPath = path.join(cwd, "scripts", "package-portable.js");
const updatePackagePath = path.join(cwd, "vendor", "update-runtime", "package.json");
const builderPackagePath = path.join(cwd, "vendor", "builder-runtime", "package.json");
const updateNodePath = path.join(cwd, "vendor", "update-runtime", "node_modules", "electron-updater", "out", "AppUpdater.js");
const cloudflaredPreparationPath = path.join(cwd, "scripts", "prepare-cloudflared.js");

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function assert(condition, message, detail = null) {
  if (condition) return;
  const suffix = detail ? ` ${JSON.stringify(detail)}` : "";
  throw new Error(`${message}${suffix}`);
}

function assertThrows(action, pattern, message) {
  let thrown = null;
  try {
    action();
  } catch (error) {
    thrown = error;
  }
  assert(thrown && pattern.test(String(thrown.message || thrown)), message);
}

function scriptValue(pkg, name) {
  return String(pkg.scripts?.[name] || "");
}

const rootPackage = readJson(rootPackagePath);
const nativePackage = readJson(nativePackagePath);
const nativeLock = readJson(nativeLockPath);
const mobileSecurityPackage = readJson(mobileSecurityPackagePath);
const updatePackage = readJson(updatePackagePath);
const builderPackage = readJson(builderPackagePath);
const storeJs = fs.readFileSync(path.join(cwd, "src", "store.js"), "utf8");
const preloadJs = fs.readFileSync(path.join(cwd, "src", "preload.js"), "utf8");
const mainJs = fs.readFileSync(path.join(cwd, "src", "main.js"), "utf8");
const portablePackageJs = fs.readFileSync(portablePackageScriptPath, "utf8");
const nsisBuildJs = fs.readFileSync(path.join(cwd, "scripts", "build-nsis.js"), "utf8");
const installerNsh = fs.readFileSync(path.join(cwd, "build", "installer.nsh"), "utf8");
const builderConfig = readJson(path.join(cwd, "electron-builder.json"));
const shortcutWorkingDirectoryScript = path.join(cwd, "build", "set-shortcut-working-directory.vbs");
const publishReleaseJs = fs.readFileSync(path.join(cwd, "scripts", "publish-release.js"), "utf8");
const releaseEndpointPreflightJs = fs.readFileSync(path.join(cwd, "scripts", "release-endpoint-preflight.js"), "utf8");
const { releasePublishHeaders, validateReleasePublishEndpoint } = require("./release-request-headers");
const releaseGatewaySource = fs.readFileSync(path.join(cwd, "cloud", "release-gateway", "src", "index.js"), "utf8");
const releaseGatewayTestSource = fs.readFileSync(path.join(cwd, "cloud", "release-gateway", "test", "release-gateway-test.js"), "utf8");
const unsignedProductionReleaseJs = fs.readFileSync(path.join(cwd, "scripts", "release-production-unsigned.js"), "utf8");
const promoteReleaseJs = fs.readFileSync(path.join(cwd, "scripts", "promote-release-stable.js"), "utf8");
const cloudflaredPreparationJs = fs.readFileSync(cloudflaredPreparationPath, "utf8");
const releaseManifestJs = fs.readFileSync(path.join(cwd, "src", "release-manifest.js"), "utf8");
const releaseWorkflow = fs.readFileSync(path.join(cwd, ".github", "workflows", "release.yml"), "utf8");
const ciWorkflow = fs.readFileSync(path.join(cwd, ".github", "workflows", "ci.yml"), "utf8");
const responsiveMenuTestSources = ["smoke-test.js", "full-test.js", "rate-settings-test.js", "merchandising-format-test.js"]
  .map((name) => ({ name, source: fs.readFileSync(path.join(cwd, "scripts", name), "utf8") }));
const approvedUnsignedReleaseNotes = "完善客户佣金、资金日记账、销售工资、商品批量维护和今日报表；统一商品完整名称与偶数尺寸规则，修复依赖及更新发布校验。Windows 未签名版本，安装时可能显示“未知发布者”。";

function bareNpmBatchLines(workflow) {
  return workflow.split(/\r?\n/).filter((line) => /^\s+npm\.cmd\b/i.test(line) || /^\s*run:\s*npm\.cmd\b/i.test(line));
}

const normalTestPlan = JSON.parse(require('child_process').execFileSync(process.execPath, [path.join(cwd, 'scripts/run-all-tests.js'), '--list'], {
  cwd, encoding: 'utf8', windowsHide: true
}));
const normalLauncher = normalTestPlan.find(step => step.name === 'update-launcher');
assert(normalLauncher?.args.includes('--unit-only') && normalLauncher.args.includes('--installer-helper-separate'), 'Ordinary full regression must not rebuild a launcher distribution.');
assert(normalTestPlan.some(step => step.name === 'update-installer-helper'), 'The independent installer helper checks must remain in ordinary regression.');
assert(scriptValue(rootPackage, 'test:update-launcher').includes('--unit-only'), 'The standalone ordinary launcher test must also avoid packaging.');
assert(scriptValue(rootPackage, 'test:release').split(/\s*&&\s*/).includes('node scripts/update-launcher-test.js --installer-helper-separate'), 'Explicit release validation must execute the full packaged launcher assertions, not merely prepare its files.');

assert(scriptValue(rootPackage, "start").includes("electron@43.8.7"), "Development start script should target Electron 43.");
assert(scriptValue(rootPackage, "install:test").includes("electron@43.8.7"), "Test runtime should install Electron 43.");
assert(scriptValue(rootPackage, "install:native-sqlite").includes("better-sqlite3@12.11.1"), "Native SQLite install script should pin better-sqlite3.");
const rebuildSource = fs.readFileSync(path.join(cwd, "scripts", "rebuild-native-sqlite.js"), "utf8");
assert(rebuildSource.includes("@electron/rebuild") && rebuildSource.includes("electronVersion") && rebuildSource.includes('"--only", "better-sqlite3"'), "Native SQLite rebuild should target the configured Electron runtime and only the intended addon.");
assert(scriptValue(rootPackage, "rebuild:native-sqlite").includes("scripts/rebuild-native-sqlite.js"), "Native SQLite rebuild should target Electron 43.");
assert(scriptValue(rootPackage, "audit:native-sqlite").includes("vendor/native-sqlite"), "Native SQLite audit script should exist.");
assert(scriptValue(rootPackage, "audit:mobile-security").includes("vendor/mobile-security"), "Mobile TLS dependency audit script should exist.");
assert(mobileSecurityPackage.dependencies?.selfsigned === "5.5.0", "Mobile TLS package should pin selfsigned 5.5.0.");
assert(mobileSecurityPackage.dependencies?.["@peculiar/x509"] === "1.14.2", "Mobile TLS validation must pin its explicit X509 dependency.");
assert(scriptValue(rootPackage, "package:portable").includes("scripts/package-portable.js"), "Portable package script should exist.");
assert(scriptValue(rootPackage, "test:packaging").includes("packaging-preflight-test.js"), "Packaging preflight npm script should exist.");
assert(scriptValue(rootPackage, "test:portable-gui").includes("portable-gui-smoke-test.js"), "Portable GUI smoke npm script should exist.");
assert(scriptValue(rootPackage, "install:qr-runtime").includes("vendor/qr-runtime") && scriptValue(rootPackage, "audit:qr-runtime").includes("vendor/qr-runtime"), "QR runtime install and audit scripts should exist for reproducible packaging.");
assert(scriptValue(rootPackage, "clean:test-artifacts").includes("clean-test-artifacts.js"), "Test artifact cleanup script should exist.");
assert(scriptValue(rootPackage, "check:test-artifacts").includes("clean-test-artifacts.js --check"), "Test artifact check script should exist.");
assert(scriptValue(rootPackage, "test:stress:large").includes("--orders=50000"), "Large stress test should cover 50,000 orders.");
assert(scriptValue(rootPackage, "test:stress:max").includes("--orders=100000"), "Max stress test should cover 100,000 orders.");
assert(scriptValue(rootPackage, "package:nsis").includes("build-nsis.js"), "NSIS build script should exist.");
assert(scriptValue(rootPackage, "package:nsis:unsigned").includes("--allow-unsigned"), "Unsigned NSIS builds must require an explicit command.");
assert(nsisBuildJs.includes("BUSINESS_MANAGER_ALLOW_UNSIGNED_STABLE") && nsisBuildJs.includes("forceCodeSigning: signedBuild") && nsisBuildJs.includes("CSC_IDENTITY_AUTO_DISCOVERY"), "NSIS builds must default to signing and explicitly disable certificate discovery in unsigned mode.");
assert(publishReleaseJs.includes("Get-AuthenticodeSignature") && publishReleaseJs.includes("拒绝发布未签名安装包"), "Release publication must verify Authenticode and reject unapproved unsigned artifacts.");
assert(releaseEndpointPreflightJs.includes("RELEASE_VERSION_INVALID") && releaseWorkflow.includes("Verify release publish endpoint"), "Release jobs must validate the production publish endpoint before installing and building runtimes.");
const localReleaseHeaders = releasePublishHeaders("publish-token", { environment: {}, requireCloudflareAccess: false });
assert(localReleaseHeaders["x-release-token"] === "publish-token" && !localReleaseHeaders["CF-Access-Client-Id"], "Local release requests must continue to work without Cloudflare Access credentials.");
assert(validateReleasePublishEndpoint("https://api.example.test", "https://gateway.example.workers.dev", { environment: {}, requireDedicatedGateway: false }) === "https://gateway.example.workers.dev", "Release endpoint validation must accept an HTTPS gateway URL.");
const actionsReleaseHeaders = releasePublishHeaders("publish-token", {
  environment: { CLOUDFLARE_ACCESS_CLIENT_ID: "client-id", CLOUDFLARE_ACCESS_CLIENT_SECRET: "client-secret", GITHUB_ACTIONS: "true" }
});
assert(actionsReleaseHeaders["CF-Access-Client-Id"] === "client-id" && actionsReleaseHeaders["CF-Access-Client-Secret"] === "client-secret", "GitHub Actions release requests must include Cloudflare Access service credentials.");
assertThrows(() => releasePublishHeaders("publish-token", {
  environment: { CLOUDFLARE_ACCESS_CLIENT_ID: "client-id" }, requireCloudflareAccess: false
}), /both client ID and client secret/, "Partial Cloudflare Access credentials must be rejected.");
assertThrows(() => releasePublishHeaders("publish-token", {
  environment: { GITHUB_ACTIONS: "true" }
}), /GitHub Actions release publishing requires/, "GitHub Actions must fail before build when Cloudflare Access credentials are missing.");
assertThrows(() => validateReleasePublishEndpoint("https://api.example.test", "https://api.example.test", {
  environment: { GITHUB_ACTIONS: "true" }
}), /dedicated Cloudflare release gateway/, "GitHub Actions must reject publishing directly through the Bot Fight protected API hostname.");
assert(releaseWorkflow.includes("CLOUDFLARE_ACCESS_CLIENT_ID: ${{ secrets.CLOUDFLARE_ACCESS_CLIENT_ID }}")
  && releaseWorkflow.includes("CLOUDFLARE_ACCESS_CLIENT_SECRET: ${{ secrets.CLOUDFLARE_ACCESS_CLIENT_SECRET }}"), "Release workflow must expose both Cloudflare Access service credentials.");
assert(releaseWorkflow.includes("BUSINESS_MANAGER_RELEASE_PUBLISH_API_BASE_URL: ${{ secrets.BUSINESS_MANAGER_RELEASE_PUBLISH_API_BASE_URL }}"), "Release workflow must use the dedicated release gateway URL for publishing.");
assert(releaseGatewaySource.includes("PUBLISH_API") && releaseGatewaySource.includes("/v1/releases/publish") && releaseGatewaySource.includes("LATEST_PATH") && releaseGatewaySource.includes("FILES_PREFIX") && releaseGatewaySource.includes("MAX_BODY_BYTES"), "Release gateway must expose only bounded publish and protected internal-read routes through a service binding.");
assert(releaseGatewayTestSource.includes("RELEASE_GATEWAY_TEST_PASS"), "Release gateway must have a focused forwarding and boundary test.");
assert(scriptValue(rootPackage, "release:production:unsigned:build").endsWith(" build") && scriptValue(rootPackage, "release:production:unsigned:publish").endsWith(" publish"), "Production unsigned build and publish must remain separate explicit commands.");
assert(scriptValue(rootPackage, "release:production:unsigned:promote").includes("promote-release-stable.js"), "Production release must expose the explicit internal-to-stable promotion command.");
assert(unsignedProductionReleaseJs.includes('new Set(["build", "publish"])') && unsignedProductionReleaseJs.includes("bootstrap.githubSecrets") && !unsignedProductionReleaseJs.includes("console.log(releaseEnv"), "Production unsigned release orchestration must validate its mode and keep secrets out of output.");
assert(promoteReleaseJs.includes("channel: \"stable\"") && promoteReleaseJs.includes("policy = promotionPolicy(internal)") && promoteReleaseJs.includes('sha512: String(internal.sha512)'), "Stable promotion must reuse verified internal files and preserve or explicitly validate the release policy before signing.");
assert(promoteReleaseJs.includes("useReleaseGatewayRead") && promoteReleaseJs.includes("readUrlForKey") && promoteReleaseJs.includes("releasePublishHeaders(publishToken)"), "GitHub stable promotion must read the verified internal build through the protected release gateway instead of the Bot Fight protected public hostname.");
assert(releaseManifestJs.includes("64 * 1024") && releaseManifestJs.includes("512 * 1024 * 1024") && publishReleaseJs.includes("assertUpdateManifest"), "Release publication must strictly bound and verify latest.yml and the NSIS installer.");
assert(releaseWorkflow.includes("inputs.windows_signing == 'unsigned'") && releaseWorkflow.includes("tag releases remain signed-only"), "Manual unsigned releases must stay explicit while tag releases remain signed-only.");
assert(releaseWorkflow.includes("options: [build_publish, promote_stable]") && releaseWorkflow.includes("Promote verified internal build to stable without rebuilding"), "Release workflow must promote a verified internal artifact without rebuilding it.");
assert(releaseWorkflow.includes(approvedUnsignedReleaseNotes)
  && releaseWorkflow.includes("BUSINESS_MANAGER_RELEASE_NOTES: ${{ inputs.release_notes"), `The v${rootPackage.version} workflow must carry the approved public release notes.`);
assert(bareNpmBatchLines(ciWorkflow).length === 0, "Windows CI batch steps must use `call npm.cmd` so later commands are not skipped.");
assert(bareNpmBatchLines(releaseWorkflow).length === 0, "Windows release batch steps must use `call npm.cmd` so every install and verification command runs.");
assert(!ciWorkflow.includes("windows-latest") && ciWorkflow.includes("runs-on: windows-2022"), "Windows CI must pin the supported Windows 2022 image so node-gyp does not break when GitHub advances windows-latest.");
assert(!releaseWorkflow.includes("windows-latest") && releaseWorkflow.includes("runs-on: windows-2022"), "Windows release builds must pin the supported Windows 2022 image for reproducible native module compilation.");
responsiveMenuTestSources.forEach(({ name, source }) => {
  assert(source.includes("responsive-sidebar-open") && source.includes("#sidebarToggle"), `${name} must open the compact sidebar before navigating through menu items.`);
});
assert(responsiveMenuTestSources.find(({ name }) => name === "full-test.js")?.source.includes("page.setViewportSize({ width: 1560, height: 960 })"), "The full desktop functional test must use the default comfortable viewport; compact and scaled layouts belong to the display matrix.");
assert(scriptValue(rootPackage, "install:update-runtime").includes("electron-updater@6.8.9"), "Update runtime should be pinned.");
assert(scriptValue(rootPackage, "install:builder-runtime").includes("electron-builder@26.15.3"), "Builder runtime should be pinned.");
assert(scriptValue(rootPackage, "prepare:cloudflared").includes("prepare-cloudflared.js"), "cloudflared preparation script should be exposed for reproducible packaging.");
assert(cloudflaredPreparationJs.includes("2026.8.3") && cloudflaredPreparationJs.includes("83e726ed18ea78c5ad5213c4c3a3a27051393950d2bc8ed4de69bec12d14eaae") && cloudflaredPreparationJs.includes("SHA-256"), "cloudflared packaging must pin and verify a SHA-256 checksum.");
assert(String(updatePackage.dependencies?.["electron-updater"] || "") === "6.8.9", "Vendored electron-updater version should be pinned.");
assert(String(builderPackage.dependencies?.["electron-builder"] || "") === "26.15.3", "Vendored electron-builder version should be pinned.");
assert(fs.existsSync(path.join(cwd, "electron-builder.json")), "NSIS electron-builder configuration should exist.");
assert(fs.existsSync(shortcutWorkingDirectoryScript), "Shortcut working-directory repair script should be present.");
assert(builderConfig.extraResources?.some((entry) => entry.from === "build/set-shortcut-working-directory.vbs" && entry.to === "set-shortcut-working-directory.vbs"), "NSIS resources must include the shortcut working-directory repair script.");
assert(builderConfig.extraResources?.some((entry) => entry.from === "build/cloudflared/cloudflared.exe" && entry.to === "cloudflared/cloudflared.exe"), "NSIS resources must include the verified cloudflared runtime.");
assert(installerNsh.includes("set-shortcut-working-directory.vbs") && installerNsh.includes("cscript.exe") && installerNsh.includes("\"$BMRoot\""), "NSIS must repair and verify shortcut targets and root working directory.");
require("./update-installer-helper-test").assertInstallerWiring();
assert(installerNsh.includes("BMSuppressDefaultUninstaller") && installerNsh.includes('DeleteRegValue SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "UninstallString"') && installerNsh.includes("version-slot cleanup"), "NSIS version-slot updates must bypass the destructive legacy uninstaller.");
assert(fs.existsSync(path.join(cwd, "assets", "app-icon.png")) && fs.statSync(path.join(cwd, "assets", "app-icon.png")).size > 1024, "Windows release must include the branded application icon.");
assert(fs.existsSync(updateNodePath), "Vendored electron-updater runtime should be present for packaging.");
assert(fs.existsSync(path.join(cwd, "scripts", "prepare-release-config.js")) && fs.existsSync(path.join(cwd, "scripts", "publish-release.js")), "Release configuration and publication scripts should exist.");
assert(mainJs.includes("createUpdateService") && preloadJs.includes("checkForUpdates") && preloadJs.includes("installUpdate"), "Desktop update service should be exposed through narrow IPC.");

assert(!rootPackage.dependencies?.["better-sqlite3"] && !rootPackage.devDependencies?.["better-sqlite3"], "better-sqlite3 should stay vendored, not installed as a root dependency.");
assert(String(nativePackage.dependencies?.["better-sqlite3"] || "").includes("12.11.1"), "vendor/native-sqlite should depend on better-sqlite3 12.11.1.");
assert(nativeLock.packages?.["node_modules/better-sqlite3"]?.version === "12.11.1", "Native SQLite package-lock should lock better-sqlite3 12.11.1.");
assert(fs.existsSync(nativeNodePath) && fs.statSync(nativeNodePath).size > 1024 * 1024, "Electron-built better_sqlite3.node should exist for packaging.", { nativeNodePath });
assert(fs.existsSync(electronCliPath), "Electron test runtime should be installed for native probe.", { electronCliPath });
assert(fs.existsSync(electronAbiPath) && fs.readFileSync(electronAbiPath, "utf8").trim() === "148", "Electron 43 ABI should be present for native module verification.");
assert(storeJs.includes("vendor\", \"native-sqlite\", \"node_modules\", \"better-sqlite3\""), "Store should load better-sqlite3 from the vendored native-sqlite runtime.");
assert(storeJs.includes("preferred: \"native\"") && storeJs.includes("active: native ? \"native\" : \"sqljs\""), "Store should prefer native SQLite and retain sql.js fallback.");
assert(preloadJs.includes("checkDatabaseHealth"), "Preload should expose database health checks for support and diagnostics.");
assert(portablePackageJs.includes("BusinessManager-Portable") && portablePackageJs.includes("BusinessManager.exe"), "Portable package script should create the expected Windows portable folder and executable name.");
assert(portablePackageJs.includes("sourceHashes") && portablePackageJs.includes("sourceHash(\"src/main.js\")"), "Portable manifest should record current source hashes so stale packages cannot pass GUI verification.");
assert(portablePackageJs.includes("vendor\", \"native-sqlite\"") && portablePackageJs.includes("vendor\", \"sqljs\""), "Portable package should include native SQLite and sql.js fallback runtimes.");
assert(portablePackageJs.includes("vendor\", \"mobile-security\""), "Portable package should include the mobile HTTPS certificate runtime.");
assert(portablePackageJs.includes('vendor", "qr-runtime"') && portablePackageJs.includes('qrcode", "lib", "index.js"'), "Portable package should include the standards-compliant QR runtime.");
assert(portablePackageJs.includes("vendor\", \"test-runner\"") && portablePackageJs.includes("must not include test runner"), "Portable package verification should reject bundled test-runner dependencies.");
assert(portablePackageJs.includes("customerRequiresNode: false") && portablePackageJs.includes("customerRequiresBuildTools: false"), "Portable manifest should state customers do not need Node/npm/build tools.");
assert(portablePackageJs.includes("resourcesRoot") && portablePackageJs.includes("cloudflared.exe") && portablePackageJs.includes("verifyFile"), "Portable package must include the verified cloudflared runtime.");
assert(portablePackageJs.includes("runPortableNativeProbe()") && portablePackageJs.includes("BUSINESS_MANAGER_PACKAGE_PROBE") && portablePackageJs.includes("BUSINESS_MANAGER_USER_DATA") && portablePackageJs.includes("payload.health?.ok === true"), "Portable package script should verify native SQLite and database health with the packaged Electron runtime in isolated probe mode.");
assert(portablePackageJs.includes("payload.backup?.ok === true") && portablePackageJs.includes("prunePortableRuntime()") && portablePackageJs.includes("MAX_PORTABLE_BYTES"), "Portable packaging should verify automatic SQLite backups and prune release-only runtime files within a size budget.");
assert(fs.existsSync(path.join(cwd, "scripts", "clean-test-artifacts.js")), "Test artifact cleanup utility should be present for release preparation.");
assert(fs.existsSync(path.join(cwd, "scripts", "test-paths.js")), "Test path utility should be present for isolated test profiles.");
assert(mainJs.includes("async function runPackageProbeIfRequested()") && mainJs.includes('process.env.BUSINESS_MANAGER_PACKAGE_PROBE !== "1"') && mainJs.includes("databaseEngineStatus()") && mainJs.includes("await saveState(currentState)") && mainJs.includes('const health = await checkedDatabaseHealth({}, "package-probe")') && mainJs.includes("if (await runPackageProbeIfRequested()) return;"), "Main process should support a diagnosed package runtime probe that initializes a clean SQLite profile before opening the app window.");

const probe = spawnSync(process.execPath, [electronCliPath, probePath], {
  cwd,
  encoding: "utf8",
  windowsHide: true,
  timeout: 30 * 1000
});
assert(probe.status === 0, "Electron runtime should load vendored better-sqlite3 successfully.", {
  status: probe.status,
  stdout: probe.stdout.trim(),
  stderr: probe.stderr.trim()
});
const probeLine = probe.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) || "{}";
const probePayload = JSON.parse(probeLine);
assert(probePayload.ok === true && probePayload.electron === "43.8.7" && probePayload.modules === "148", "Electron native SQLite probe should report the expected runtime.", probePayload);

require('./installer-data-contract-test');
console.log("PACKAGING_PREFLIGHT_PASS");
