const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const output = path.join(root, "build", "generated", "launcher");
const appOutput = path.join(output, "resources", "app");
const candidates = [
  path.join(root, "vendor", "test-runner", "node_modules", "electron", "dist"),
  path.join(root, "vendor", "builder-runtime", "node_modules", "electron", "dist")
];
const electronDist = candidates.find((candidate) => fs.existsSync(path.join(candidate, "electron.exe")));
if (!electronDist) throw new Error("缺少可用于构建 BusinessManagerLauncher.exe 的 Electron 运行时，请先安装测试或构建运行时。");

fs.rmSync(output, { recursive: true, force: true });
fs.cpSync(electronDist, output, { recursive: true, force: true });
fs.renameSync(path.join(output, "electron.exe"), path.join(output, "BusinessManagerLauncher.exe"));
fs.rmSync(path.join(output, "resources", "default_app.asar"), { force: true });
fs.mkdirSync(appOutput, { recursive: true });
for (const name of ["package.json", "launcher.js"]) {
  fs.copyFileSync(path.join(root, "launcher-src", name), path.join(appOutput, name));
}
fs.copyFileSync(path.join(root,'src','shared','update-data-contract.js'),path.join(appOutput,'update-data-contract.js'));
fs.copyFileSync(path.join(root,'src','shared','installed-launcher.js'),path.join(appOutput,'installed-launcher.js'));
fs.copyFileSync(path.join(root,'src','shared','maintenance-journal.js'),path.join(appOutput,'maintenance-journal.js'));
fs.writeFileSync(path.join(output, "launcher-manifest.json"), `${JSON.stringify({
  formatVersion: 1,
  moneyMigrationProtocol: 3,
  maxDataSchemaVersion: 19,
  protocolResources: Object.fromEntries(['launcher.js','maintenance-journal.js','update-data-contract.js','installed-launcher.js'].map(name=>[name,require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(appOutput,name))).digest('hex')])),
  launcherSha256: require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(appOutput,'launcher.js'))).digest('hex'),
  product: "BusinessManager",
  runtime: "electron",
  source: "launcher-src/launcher.js"
}, null, 2)}\n`, "utf8");
console.log(`BusinessManagerLauncher prepared at ${output}`);
