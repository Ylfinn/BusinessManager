const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const projectRoot = path.resolve(__dirname, "..");

function assertInstallerWiring() {
  const installer = fs.readFileSync(path.join(projectRoot, "build", "installer.nsh"), "utf8");
  const body = (name) => {
    const match = installer.match(new RegExp(`Function ${name}\\r?\\n([\\s\\S]*?)FunctionEnd`));
    assert(match, `Missing installer function ${name}`);
    return match[1];
  };
  assert.match(body("BMPrepareIncomingHelper"), /File \/oname=launcher\.js "\$\{PROJECT_DIR\}\\launcher-src\\launcher\.js"/);
  assert.match(body("BMPrepareIncomingHelper"), /File \/oname=installer-helper\.ps1/);
  assert.match(body("BMStagePreviousInstall"), /-Action discover -InstallRoot "\$BMRoot"/);
  assert(!/BusinessManagerLauncher\.exe" --discover-source/.test(installer), "The installer must not execute the installed discovery entry point.");
  assert.match(installer, /Call BMPrepareIncomingHelper\s+Call BMResolveRoot\s+Call BMValidateLauncherTrees\s+Call BMStopRunningUpdateProcesses\s+Call BMStagePreviousInstall/);
  assert.match(installer,/!macro customInit[\s\S]*?UPDATE_TEST_STAGE_ROOT[\s\S]*?SetErrorLevel 22[\s\S]*?Call BMPrepareIncomingHelper/,'isolated artifacts must reject ordinary installation before any target change');
  assert.match(body("BMResolveRoot"), /-Action resolve-root/);
  assert.match(installer, /!macro customCheckAppRunning\s+Call BMStopRunningUpdateProcesses\s+!macroend/, "Replace electron-builder's process-name fallback too.");
  assert.match(body("BMStopRunningUpdateProcesses"), /-Action stop -InstallRoot "\$BMRoot"/);
  assert(!/taskkill|\/IM\s+BusinessManager/i.test(installer), "Installer must never terminate by image name.");
  const task = body("BMInstallDashboardTask");
  assert.match(task, /ReadEnvStr \$R0 "BUSINESS_MANAGER_NSIS_TEST_MODE"\s+\$\{If\} "\$R0" == "1"[\s\S]*?Return\s+\$\{EndIf\}/);
  assert(task.indexOf("Return") < task.indexOf("schtasks.exe"), "Test mode must return before touching the production task.");
  assert.equal((installer.match(/schtasks\.exe/g) || []).length, 1, "All task mutations must stay behind the test-mode guard.");
  assert(!/\bRMDir\s+\/r\b/i.test(installer), "NSIS recursive removal can follow nested junctions; cleanup must use the verified helper.");
  assert.match(body("BMValidateLauncherTrees"), /-Action validate-launchers -InstallRoot "\$BMRoot"/);
  assert.match(body("BMInstallStableLauncher"), /Call BMValidateLauncherTrees/);
  for (const directory of ['launcher.next', 'launcher.previous']) assert(installer.includes(`!insertmacro BMCleanLauncherDirectory "${directory}"`));
  for (const kind of ['stage', 'probe']) assert(installer.includes(`!insertmacro BMCleanInstallerWorkspace "${kind}"`));
}

function writeJson(target, value) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(value), "utf8");
}

function fixtureSlot(root, version) {
  const slot = path.join(root, "versions", version);
  writeJson(path.join(slot, "resources", "app", "package.json"), {});
  fs.writeFileSync(path.join(slot, "BusinessManager.exe"), "fixture-only; do not execute", "utf8");
  return slot;
}

function processAlive(child) {
  return child.exitCode === null && child.signalCode === null;
}

async function holdProcess(executable, extraArgument = "") {
  const child = spawn(executable, ["-e", "process.stdout.write('READY\\n'); setInterval(() => {}, 1000);", extraArgument], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NODE_OPTIONS: "", ELECTRON_RUN_AS_NODE: "1" }
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error("Isolated process did not start.")); }, 10_000);
    const finish = (error) => { clearTimeout(timer); error ? reject(error) : resolve(); };
    child.once("error", finish);
    child.once("exit", (code) => finish(new Error(`Isolated process exited before ready: ${code}`)));
    child.stdout.once("data", () => finish());
  });
  return child;
}

function runInstallerCleanupTests() {
  assertInstallerWiring();
  if (process.platform !== 'win32') return { staticOnly: true };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-installer-cleanup-'));
  const checkedRoot = path.resolve(root) + path.sep, links = new Set(), checks = [];
  const helper = path.join(projectRoot, 'launcher-src', 'installer-helper.ps1');
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const safe = file => { const resolved = path.resolve(file); assert(resolved.startsWith(checkedRoot)); return resolved; };
  const put = (file, contents) => { safe(file); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, contents); };
  function seedLauncher(directory) { put(path.join(directory, 'BusinessManagerLauncher.exe'), 'fixture; never executed'); put(path.join(directory, 'resources/app/launcher.js'), 'fixture'); }
  function layout(name) {
    const base = safe(path.join(root, name)), installation = path.join(base, "公司 [A] $root's app"), temp = path.join(base, 'temp'), stage = path.join(base, 'stage');
    fs.mkdirSync(temp, { recursive: true }); fs.mkdirSync(stage, { recursive: true });
    const invoke = (action, args = []) => spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper,
      '-Action', action, '-InstallRoot', installation, ...args], { encoding: 'utf8', windowsHide: true, timeout: 30_000,
      env: { ...process.env, TEMP: temp, TMP: temp, BUSINESS_MANAGER_UPDATE_TEST_STAGE_ROOT: stage } });
    return { base, installation, temp, stage, invoke };
  }
  const unlinkJunction = file => { safe(file); if (fs.lstatSync(file).isSymbolicLink()) fs.rmdirSync(file); links.delete(file); };
  try {
    for (const kind of ['launcher', 'launcher.next', 'launcher.previous', 'stage', 'probe']) for (const nested of [false, true]) {
      const fixture = layout(kind + (nested ? '-nested' : '-root')), { base, installation, temp, stage, invoke } = fixture;
      if (kind !== 'launcher' || nested) seedLauncher(path.join(installation, 'launcher'));
      const directory = kind === 'stage' ? path.join(stage, 'program') : kind === 'probe'
        ? path.join(temp, 'business-manager-update-probe-bootstrap-test') : path.join(installation, kind);
      const external = path.join(base, 'outside-cleanup'); seedLauncher(external);
      const sentinel = path.join(external, 'keep.txt'); put(sentinel, 'KEEP EXTERNAL');
      const link = nested ? path.join(directory, 'nested/resources') : directory;
      if (nested) put(path.join(directory, '000-preserve-before-link.txt'), 'KEEP INTERNAL');
      fs.mkdirSync(path.dirname(link), { recursive: true }); safe(link); safe(external);
      fs.symlinkSync(external, link, 'junction'); links.add(link); assert(fs.lstatSync(link).isSymbolicLink());
      const action = kind === 'stage' || kind === 'probe' ? 'cleanup-workspace' : kind === 'launcher' ? 'validate-launchers' : 'cleanup-launcher';
      const args = action === 'cleanup-workspace' ? ['-WorkspaceKind', kind, '-WorkspacePath', directory, '-AttemptId', 'bootstrap-test'] : action === 'cleanup-launcher' ? ['-LauncherDirectory', kind] : [];
      const run = invoke(action, args);
      assert.equal(run.status, 1, kind + ' ' + nested + ': nested/root links must be rejected: ' + (run.stderr || run.stdout));
      assert.equal(fs.readFileSync(sentinel, 'utf8'), 'KEEP EXTERNAL');
      assert.equal(fs.readFileSync(path.join(external, 'resources/app/launcher.js'), 'utf8'), 'fixture');
      if (nested) assert.equal(fs.readFileSync(path.join(directory, '000-preserve-before-link.txt'), 'utf8'), 'KEEP INTERNAL', 'Entire-tree preflight must precede any deletion.');
      assert(fs.lstatSync(link).isSymbolicLink(), 'Reject without even deleting the link.');
      unlinkJunction(link); assert.equal(fs.readFileSync(sentinel, 'utf8'), 'KEEP EXTERNAL');
      checks.push(`${kind}:${nested ? 'nested' : 'root'}-junction-rejected-without-deletion`);
    }
    for (const kind of ['launcher.next', 'launcher.previous', 'stage', 'probe']) {
      const { base, installation, temp, stage, invoke } = layout('valid-' + kind); seedLauncher(path.join(installation, 'launcher'));
      const directory = kind === 'stage' ? path.join(stage, 'program') : kind === 'probe'
        ? path.join(temp, 'business-manager-update-probe-bootstrap-test') : path.join(installation, kind);
      put(path.join(directory, 'nested/a.txt'), 'remove fixture'); fs.mkdirSync(path.join(directory, 'empty'));
      const sentinel = path.join(base, 'outside/keep.txt'); put(sentinel, 'KEEP');
      const action = kind.startsWith('launcher.') ? 'cleanup-launcher' : 'cleanup-workspace';
      const args = action === 'cleanup-launcher' ? ['-LauncherDirectory', kind] : ['-WorkspaceKind', kind, '-WorkspacePath', directory, '-AttemptId', kind === 'probe' ? 'bootstrap-test' : ''];
      if (action === 'cleanup-workspace') {
        assert.equal(invoke(action, ['-WorkspaceKind', kind, '-WorkspacePath', path.dirname(sentinel), '-AttemptId', 'bootstrap-test']).status, 1);
        assert.equal(fs.readFileSync(sentinel, 'utf8'), 'KEEP');
      }
      const run = invoke(action, args); assert.equal(run.status, 0, run.stderr || run.stdout);
      assert(!fs.existsSync(directory)); assert.equal(fs.readFileSync(sentinel, 'utf8'), 'KEEP');
      assert(fs.existsSync(path.join(installation, 'launcher/BusinessManagerLauncher.exe')));
      assert.equal(invoke(action, args).status, 0, 'Repeated cleanup of a missing directory is harmless.');
      checks.push(`${kind}:valid-tree-cleaned-and-repeated`);
    }
    const { installation, invoke } = layout('recovery-only'); seedLauncher(path.join(installation, 'launcher.previous'));
    for (const active of ['absent', 'partial']) {
      if (active === 'partial') put(path.join(installation, 'launcher/BusinessManagerLauncher.exe'), 'incomplete active fixture');
      assert.equal(invoke('cleanup-launcher', ['-LauncherDirectory', 'launcher.previous']).status, 1);
      assert.equal(fs.readFileSync(path.join(installation, 'launcher.previous/resources/app/launcher.js'), 'utf8'), 'fixture');
      checks.push(`${active}-active-launcher-preserves-recovery-copy`);
    }
    assert.notEqual(invoke('cleanup-launcher', ['-LauncherDirectory', '..\\outside']).status, 0);
    assert.notEqual(invoke('cleanup-workspace', ['-WorkspaceKind', 'probe', '-AttemptId', 'bootstrap-..\\outside']).status, 0);
    return { staticOnly: false, checks };
  } finally {
    // Remove only the test-created junction entries before normal fixture cleanup.
    for (const link of links) { try { unlinkJunction(link); } catch {} }
    const noLinks = directory => { for (const entry of fs.readdirSync(directory, { withFileTypes: true })) { assert(!entry.isSymbolicLink(), 'Do not recursively clean a linked fixture.'); if (entry.isDirectory()) noLinks(path.join(directory, entry.name)); } };
    noLinks(root);
    assert(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runInstallerHelperTests() {
  assertInstallerWiring();
  if (process.platform !== "win32") return { staticOnly: true };
  const cleanup = runInstallerCleanupTests();
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-installer-helper-"));
  const processes = [];
  try {
    const installation = path.join(testRoot, "公司 [A] $root's app");
    const incoming = path.join(testRoot, "incoming");
    fs.mkdirSync(incoming, { recursive: true });
    for (const file of ["launcher.js", "installer-helper.ps1"]) {
      fs.copyFileSync(path.join(projectRoot, "launcher-src", file), path.join(incoming, file));
    }
    for(const file of ['maintenance-journal.js','update-data-contract.js','installed-launcher.js'])fs.copyFileSync(path.join(projectRoot,'src','shared',file),path.join(incoming,file));
    const previous = fixtureSlot(installation, "0.1.20");
    const current = fixtureSlot(installation, "0.1.21");
    fixtureSlot(installation, "0.1.22");
    writeJson(path.join(installation, "current.json"), { version: "0.1.21", slot: current });
    const completedMarker = { state: "committed", fromVersion: "0.1.20", previousSlot: previous, targetVersion: "0.1.21", candidateSlot: current };
    writeJson(path.join(installation, "pending-update.json"), completedMarker);
    const installedLauncher = path.join(installation, "launcher", "BusinessManagerLauncher.exe");
    fs.mkdirSync(path.dirname(installedLauncher), { recursive: true });
    fs.copyFileSync(process.execPath, installedLauncher);
    writeJson(path.join(installation, "launcher", "resources", "app", "package.json"), { main: "launcher.js" });
    fs.writeFileSync(path.join(installation, "launcher", "resources", "app", "launcher.js"), "throw new Error('Installed discovery must not run');\n");
    const manifest = path.join(incoming, "source.ini");
    const environment = { ...process.env, NODE_OPTIONS: "", BUSINESS_MANAGER_USER_DATA: path.join(testRoot, "data"), APPDATA: path.join(testRoot, "appdata") };
    const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const invoke = (action, installRoot = installation, extra = []) => spawnSync(powershell, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(incoming, "installer-helper.ps1"),
      "-Action", action, "-InstallRoot", installRoot, "-ManifestPath", manifest, "-TargetVersion", "0.1.22", ...extra
    ], { cwd: incoming, env: environment, encoding: "utf8", windowsHide: true, timeout: 30_000 });
    const discovery = invoke("discover");
    assert.equal(discovery.status, 0, discovery.stderr || discovery.stdout);
    const manifestBytes = fs.readFileSync(manifest);
    assert.equal(manifestBytes.readUInt16LE(0), 0xfeff, "NSIS manifest must preserve Unicode install paths.");
    const manifestText = manifestBytes.subarray(2).toString("utf16le");
    assert(manifestText.includes(`sourceInstallPath=${current}\n`), manifestText);
    assert(manifestText.includes("sourceOrigin=current\n"), manifestText);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(installation, "pending-update.json"), "utf8")), completedMarker, "Discovery must be read-only.");
    const pointerFile=path.join(installation,'current.json'),pointerBefore=fs.readFileSync(pointerFile);
    for(const badVersion of ['..\\..\\outside-business-folder','0.1.20']){
      writeJson(pointerFile,{version:badVersion,slot:current});
      assert.notEqual(invoke('discover').status,0,'invalid or mismatched version cannot be skipped in favor of another pointer');
    }
    fs.writeFileSync(pointerFile,pointerBefore);
    const stage=path.join(testRoot,'stage');writeJson(path.join(stage,'resources','app','package.json'),{version:'0.1.18'});fs.writeFileSync(path.join(stage,'BusinessManager.exe'),'staged-program');
    const rollback=path.join(installation,'versions','0.1.18');
    const stageArgs=['-SourceStage',stage,'-SourceInstall',installation,'-SourceVersion','0.1.18','-DestinationSlot',rollback];
    const staged=invoke('stage-previous',installation,stageArgs);assert.equal(staged.status,0,staged.stderr||staged.stdout);
    assert.equal(JSON.parse(fs.readFileSync(path.join(rollback,'.business-manager-slot.json'),'utf8')).version,'0.1.18');
    assert.equal(invoke('stage-previous',installation,stageArgs).status,0,'same verified prior payload is reused');
    fs.writeFileSync(path.join(rollback,'BusinessManager.exe'),'different-user-file');
    assert.notEqual(invoke('stage-previous',installation,stageArgs).status,0);
    assert.equal(fs.readFileSync(path.join(rollback,'BusinessManager.exe'),'utf8'),'different-user-file','unknown differing contents are never deleted');
    const outside=path.join(testRoot,'outside-business-folder');fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'keep.txt'),'KEEP');
    assert.notEqual(invoke('stage-previous',installation,['-SourceStage',stage,'-SourceInstall',installation,'-SourceVersion','..\\..\\outside-business-folder','-DestinationSlot',outside]).status,0);
    assert.equal(fs.readFileSync(path.join(outside,'keep.txt'),'utf8'),'KEEP');
    const flatNumeric=path.join(testRoot,"versions","0.1.24");fs.mkdirSync(flatNumeric,{recursive:true});
    assert.equal(invoke("resolve-root",flatNumeric).status,0);
    assert(fs.readFileSync(manifest).subarray(2).toString("utf16le").includes(`path=${flatNumeric}`));
    assert.equal(invoke("resolve-root",current).status,0);
    assert(fs.readFileSync(manifest).subarray(2).toString("utf16le").includes(`path=${installation}`));
    const registered=path.join(testRoot,'registered install');fs.mkdirSync(registered);
    const future=path.join(registered,'versions','0.1.22');
    assert.equal(invoke('resolve-root',future,['-RegisteredRoot',registered]).status,0);
    assert(fs.readFileSync(manifest).subarray(2).toString('utf16le').includes(`path=${registered}\r\n`),'prospective update slot must use its exact registered root');
    assert.equal(invoke('resolve-root',flatNumeric,['-RegisteredRoot',registered]).status,0);
    assert(fs.readFileSync(manifest).subarray(2).toString('utf16le').includes(`path=${flatNumeric}\r\n`),'unrelated flat versions path must remain untouched');

    // Exercise the same current script using the parent's verified old Electron
    // runtime, without starting its application or touching its data directory.
    const oldApp = process.env.BUSINESS_MANAGER_UPDATE_SOURCE_APP;
    if (oldApp) {
      const oldRuntime = path.join(oldApp, "BusinessManager.exe");
      assert(fs.existsSync(oldRuntime), "The supplied old runtime must exist.");
      const oldRuntimeResult = spawnSync(oldRuntime, [path.join(incoming, "launcher.js"), "--discover-source", manifest, "0.1.22", installation], {
        cwd: incoming, env: { ...environment, ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8", windowsHide: true, timeout: 20_000
      });
      assert.equal(oldRuntimeResult.status, 0, oldRuntimeResult.stderr || oldRuntimeResult.stdout);
      assert(fs.readFileSync(manifest, "utf8").includes(`sourceInstallPath=${current}\n`));
    }
    fs.renameSync(path.join(incoming, "launcher.js"), path.join(incoming, "launcher.saved.js"));
    assert.equal(invoke("discover").status, 1, "Missing incoming code must fail rather than run installed logic.");
    fs.renameSync(path.join(incoming, "launcher.saved.js"), path.join(incoming, "launcher.js"));
    assert.equal(invoke("stop", path.parse(installation).root).status, 1, "A drive root must never be accepted for process termination.");

    const processRoots = [path.join(installation, "versions", "running"), `${installation}-other`, path.join(testRoot, "unrelated")];
    for (const directory of processRoots) {
      fs.mkdirSync(directory, { recursive: true });
      const executable = path.join(directory, "BusinessManager.exe");
      fs.copyFileSync(process.execPath, executable);
      processes.push(await holdProcess(executable, installation));
    }
    assert.equal(invoke("check").status, 10, "The check must detect this installation's running process.");
    assert(processes.every(processAlive), "The check must not terminate anything.");
    const stopped = invoke("stop");
    assert.equal(stopped.status, 0, stopped.stderr || stopped.stdout);
    const stoppedPids = JSON.parse(stopped.stdout.trim()).stoppedPids;
    assert.deepEqual(stoppedPids, [processes[0].pid]);
    if (processAlive(processes[0])) await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Stopped process exit was not delivered.")), 5000);
      processes[0].once("exit", () => { clearTimeout(timer); resolve(); });
    });
    assert(!processAlive(processes[0]), "Only the matched installation process should exit.");
    assert(processAlive(processes[1]) && processAlive(processes[2]), "Same-name and same-prefix installations must remain running.");
    assert.equal(invoke("check").status, 0, "Unrelated same-name processes must not block installation.");
    return { staticOnly: false, oldRuntimeChecked: Boolean(oldApp), stoppedPids, cleanup };
  } finally {
    await Promise.all(processes.map(async (child) => {
      if (!processAlive(child)) return;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await exited;
    }));
    assert(path.resolve(testRoot).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

module.exports = { assertInstallerWiring, runInstallerHelperTests, runInstallerCleanupTests };
if (require.main === module) {
  (process.argv.includes("--static-only") ? Promise.resolve(assertInstallerWiring()) : process.argv.includes('--cleanup-only') ? Promise.resolve().then(runInstallerCleanupTests) : runInstallerHelperTests())
    .then((result) => console.log("UPDATE_INSTALLER_HELPER_TEST_PASS", JSON.stringify(result || { staticOnly: true })))
    .catch((error) => { console.error(error); process.exitCode = 1; });
}
