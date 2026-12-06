const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const root = path.resolve(__dirname, "..");
const { captureSource, assertSource } = require('./release-source-snapshot');
const buildSource = captureSource(root);
const builderCli = path.join(root, "vendor", "builder-runtime", "node_modules", "electron-builder", "out", "cli", "cli.js");
const allowUnsigned = process.argv.includes("--allow-unsigned")
  || process.env.BUSINESS_MANAGER_ALLOW_UNSIGNED_STABLE === "1";
const publisherName = String(process.env.BUSINESS_MANAGER_WINDOWS_PUBLISHER_NAME || "").trim();
const signedBuild = !allowUnsigned;
const isolatedTestGuid = String(process.env.BUSINESS_MANAGER_NSIS_TEST_GUID || "").trim();
const buildVersion = String(process.env.BUSINESS_MANAGER_BUILD_VERSION || '').trim();
if (buildVersion && !/^\d+\.\d+\.\d+$/.test(buildVersion)) throw new Error('构建版本必须是明确的三段版本号。');

const cloudflaredPreparation = spawnSync(process.execPath, [path.join(__dirname, "prepare-cloudflared.js")], {
  cwd: root,
  env: process.env,
  stdio: "inherit",
  windowsHide: true
});
if (cloudflaredPreparation.status !== 0) process.exit(cloudflaredPreparation.status || 1);
const cloudflaredPath = path.join(root, "build", "cloudflared", "cloudflared.exe");
if (!fs.existsSync(cloudflaredPath)) throw new Error("缺少已校验的 cloudflared Windows 运行时。");

const launcher = spawnSync(process.execPath, [path.join(__dirname, "prepare-launcher.js")], {
  cwd: root,
  env: process.env,
  stdio: "inherit",
  windowsHide: true
});
if (launcher.status !== 0) process.exit(launcher.status || 1);

if (signedBuild && !publisherName) {
  throw new Error("签名构建缺少 BUSINESS_MANAGER_WINDOWS_PUBLISHER_NAME；如需明确构建未签名版本，请使用 --allow-unsigned。");
}

const generatedReleaseConfig = path.join(root, "build", "generated", "business-manager-release.json");
const canReuseGeneratedConfig = allowUnsigned
  && fs.existsSync(generatedReleaseConfig)
  && !String(process.env.BUSINESS_MANAGER_CLOUD_API_BASE_URL || "").trim();
if (canReuseGeneratedConfig) {
  console.warn("未提供正式构建环境变量；未签名本地构建复用现有 build/generated/business-manager-release.json。正式发布仍必须由发布环境重新生成配置。");
} else {
  const prepare = spawnSync(process.execPath, [path.join(__dirname, "prepare-release-config.js")], {
    cwd: root,
    env: process.env,
    stdio: "inherit",
    windowsHide: true
  });
  if (prepare.status !== 0) process.exit(prepare.status || 1);
}
if (!fs.existsSync(builderCli)) throw new Error("缺少 electron-builder，请先运行 npm.cmd run install:builder-runtime。");

const buildContract=require('../src/shared/update-data-contract').contractForMode(process.env.BUSINESS_MANAGER_BUILD_MODE||'v2');
const releaseConfig=JSON.parse(fs.readFileSync(generatedReleaseConfig,'utf8'));
releaseConfig.dataContract=buildContract;
fs.writeFileSync(generatedReleaseConfig,JSON.stringify(releaseConfig,null,2)+'\n');
fs.writeFileSync(path.join(root,'build','generated','update-data-contract.json'),JSON.stringify(buildContract,null,2)+'\n');

const builderConfig = JSON.parse(fs.readFileSync(path.join(root, "electron-builder.json"), "utf8"));
if (buildVersion) builderConfig.extraMetadata = { ...(builderConfig.extraMetadata || {}), version: buildVersion };
if (isolatedTestGuid) {
  if (!allowUnsigned || !/^\{?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}?$/i.test(isolatedTestGuid)) {
    throw new Error("隔离 NSIS 测试 GUID 无效，且只允许用于明确的未签名测试构建。");
  }
  builderConfig.appId = "com.businessmanager.desktop.update-e2e";
  builderConfig.productName = "BusinessManagerUpdateE2E";
  builderConfig.directories = { ...(builderConfig.directories || {}), output: "dist/nsis-update-e2e" };
  if (process.env.BUSINESS_MANAGER_NSIS_TEST_OUTPUT) {
    const name = process.env.BUSINESS_MANAGER_NSIS_TEST_OUTPUT;
    if (!/^audit26-[a-z0-9-]+$/.test(name)) throw new Error('隔离安装物输出目录必须使用 audit26- 前缀且不能包含路径分隔符。');
    builderConfig.directories.output = path.join('dist', name);
  }
  builderConfig.win = { ...(builderConfig.win || {}), executableName: "BusinessManager", artifactName: "BusinessManagerUpdateE2E-Setup-${version}.${ext}" };
  builderConfig.nsis = { ...(builderConfig.nsis || {}), guid: isolatedTestGuid };
  const testVersion=process.env.BUSINESS_MANAGER_NSIS_TEST_VERSION;
  if(testVersion){
    if(!/^\d+\.\d+\.\d+$/.test(testVersion))throw new Error('隔离构建版本必须是明确的三段版本号。');
    builderConfig.extraMetadata={...(builderConfig.extraMetadata||{}),version:testVersion};
  }
}
builderConfig.extraResources=[...(builderConfig.extraResources||[]),{from:'build/generated/update-data-contract.json',to:'update-data-contract.json'}];
builderConfig.win = {
  ...(builderConfig.win || {}),
  forceCodeSigning: signedBuild,
  verifyUpdateCodeSignature: signedBuild
};
if (signedBuild) builderConfig.win.publisherName = [publisherName];
else delete builderConfig.win.publisherName;

const generatedBuilderConfig = path.join(root, "build", "generated", "electron-builder-release.json");
fs.mkdirSync(path.dirname(generatedBuilderConfig), { recursive: true });
fs.writeFileSync(generatedBuilderConfig, `${JSON.stringify(builderConfig, null, 2)}\n`, "utf8");

const buildEnv = signedBuild ? process.env : {
  ...process.env,
  CSC_LINK: "",
  WIN_CSC_LINK: "",
  CSC_KEY_PASSWORD: "",
  WIN_CSC_KEY_PASSWORD: "",
  CSC_IDENTITY_AUTO_DISCOVERY: "false"
};
console.log(signedBuild
  ? `正在构建 Windows 可信签名版本，发布者：${publisherName}`
  : "正在构建已明确批准的 Windows 未签名版本；安装时可能显示“未知发布者”。");

const result = spawnSync(process.execPath, ["--require", path.join(__dirname, "builder-preload.js"), builderCli, "--config", generatedBuilderConfig, "--win", "nsis", "--x64", "--publish", "never"], {
  cwd: root,
  env: buildEnv,
  stdio: "inherit",
  windowsHide: true
});
if(result.status===0){
  const version=builderConfig.extraMetadata?.version||JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8')).version;
  const output=path.resolve(root,builderConfig.directories.output),installer=path.join(output,builderConfig.win.artifactName.replace('${version}',version).replace('${ext}','exe'));
  const bundled=JSON.parse(fs.readFileSync(path.join(output,'win-unpacked','resources','update-data-contract.json'),'utf8'));
  if(JSON.stringify(bundled)!==JSON.stringify(buildContract))throw new Error('构建后数据契约与安装目标不一致。');
  assertSource(buildSource,captureSource(root));
  require('./installer-data-contract').recordInstallerContract(installer,version,bundled,buildSource);
}
process.exit(result.status ?? 1);
