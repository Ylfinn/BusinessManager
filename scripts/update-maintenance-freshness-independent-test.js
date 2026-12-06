'use strict';
// Offline integration of the actual update service and main update callbacks.
// The default subject is src/update-service.js under the project working dir.
// --source is read-only review/negative control; --fixture-root controls only
// synthetic fixture output. No genuine executable, database or network is used.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), vm = require('node:vm'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const project = path.resolve(process.cwd()), args = process.argv.slice(2);
function argument(name) { const index = args.indexOf(name); if (index < 0) return ''; if (!args[index + 1]) throw new Error(name + ' requires a value'); return args[index + 1]; }
const subjectPath = path.resolve(argument('--source') || path.join(project, 'src/update-service.js'));
const fixtureRoot = path.resolve(argument('--fixture-root') || require('./test-evidence-path').validationPath('update-maintenance-freshness'));
fs.mkdirSync(fixtureRoot, { recursive: true });
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const subjectBytes = fs.readFileSync(subjectPath), subjectSource = subjectBytes.toString('utf8');
assert(Buffer.from(subjectSource, 'utf8').equals(subjectBytes), 'The source must preserve exact UTF-8');
const mainPath = path.join(project, 'src/main.js'), mainBytes = fs.readFileSync(mainPath), mainSource = mainBytes.toString('utf8');
const callbackStart = mainSource.indexOf('async function preflightUpdateDatabase('), callbackEnd = mainSource.indexOf('function markUpdateAttemptHealthy()', callbackStart);
assert(callbackStart >= 0 && callbackEnd > callbackStart, 'Trusted main callback anchors are missing');
const callbackSource = mainSource.slice(callbackStart, callbackEnd);
const productionRequire = createRequire(path.join(project, 'src/update-service.js'));
const requiredDependencies = new Map();
function scopedRequire(name) {
  if (name.includes('vendor') && name.endsWith('electron-updater')) throw new Error('The offline regression has no Electron runtime');
  if (name.startsWith('./')) { const resolved = productionRequire.resolve(name); requiredDependencies.set(resolved, { file: path.relative(project, resolved).replaceAll('\\', '/'), sha256: sha(fs.readFileSync(resolved)) }); }
  return productionRequire(name);
}

async function runCase(spec) {
  const dir = path.join(fixtureRoot, spec.name), installerPath = path.join(dir, 'signed-fixture-installer.exe'), maintenanceStatePath = path.join(dir, 'update-maintenance-state.json');
  fs.mkdirSync(dir, { recursive: true });
  const installer = Buffer.from('SYNTHETIC SIGNED BYTE FIXTURE: NO EXECUTABLE CODE\n' + spec.name, 'utf8');
  fs.writeFileSync(installerPath, installer);
  const subjectModule = { exports: {} };
  vm.runInNewContext(subjectSource, { module: subjectModule, exports: subjectModule.exports, require: scopedRequire, __dirname: path.join(project, 'src'), process, Buffer, URL, AbortController, AbortSignal, setTimeout, clearTimeout, setImmediate, global: {} }, { filename: subjectPath });
  const api = subjectModule.exports;
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519'), publicJwk = publicKey.export({ format: 'jwk' });
  let runningVersion = '0.1.30';
  const release = { version: spec.targetVersion || '0.1.31', channel: 'stable', platform: process.platform, arch: process.arch, notes: 'Synthetic formerly signed maintenance release', minimumSupportedVersion: '', mandatory: false, sha512: crypto.createHash('sha512').update(installer).digest('base64'), fileSize: installer.length, publishedAt: '2026-10-01T00:00:00.000Z', manifestUrl: 'https://offline.invalid/stable/latest.yml', installerUrl: 'https://offline.invalid/stable/signed-fixture-installer.exe' };
  release.signature = crypto.sign(null, Buffer.from(api.releaseSignaturePayload(release)), privateKey).toString('base64url');
  assert(api.verifyReleaseSignature(release, publicJwk));
  const persisted = { version: 1, phase: 'maintenance-required', downloadedFile: installerPath, release, sourceCompatibility: { classification: 'manual-repair-required', sourceAppVersion: '0.1.28', sourceSchemaVersion: 18 }, maintenance: { required: true, pendingCount: 1, pendingMigrationKeys: ['synthetic-association'] }, savedAt: '2026-10-01T01:00:00.000Z' };
  fs.writeFileSync(path.join(dir, 'original-fixture-state.json'), JSON.stringify({ persisted, publicJwk }, null, 2));
  if (spec.mode !== 'fresh') fs.writeFileSync(maintenanceStatePath, JSON.stringify(persisted));
  const counters = { beginExit: 0, waits: 0, health: 0, backup: 0, stop: 0, spawn: 0, quit: 0, fetch: 0 }, phases = [];
  let pending = null;
  const app = { isPackaged: true, getVersion: () => runningVersion, getPath: () => dir, quit: () => { counters.quit += 1; } };
  const callbacks = {
    crypto, path, app, require: scopedRequire, process, setImmediate,
    inspectCurrentUpdateSource: async () => ({ classification: spec.classification || 'manual-repair-required', sourceAppVersion: runningVersion, sourceSchemaVersion: 18, sourceDataFormat: 'relational', databaseQuickCheck: 'ok', pendingMigrationKeys: spec.classification === 'pass' ? [] : ['synthetic-association'], pendingRepairCounts: { returnAssociations: spec.classification === 'pass' ? 0 : 1 } }),
    updateInstallRoot: () => path.join(dir, 'install'), readPendingUpdate: () => null,
    versionLabel: value => String(value), sourceInstallPath: () => path.join(dir, 'installed-current'),
    versionSlotPath: (root, version) => path.join(root, 'versions', version),
    copyLegacyInstallToSlot: () => {}, markVersionSlot: () => {},
    writePendingUpdate: (_root, marker) => { pending = marker; }, pruneUpdateBackups: () => {},
    getSqliteStorePath: () => path.join(dir, 'synthetic-current.sqlite'),
    spawn: (_file, _args, _options) => { counters.spawn += 1; const child = new EventEmitter(); child.unref = () => {}; setImmediate(() => child.emit('spawn')); return child; }
  };
  vm.runInNewContext(callbackSource + '\nglobalThis.updateCallbacks = { preflightUpdateDatabase, prepareUpdateAttempt, launchUpdateInstaller };', callbacks, { filename: mainPath });
  class Updater extends EventEmitter {
    setFeedURL() {}
    async checkForUpdates() { return { isUpdateAvailable: true, updateInfo: { version: release.version, files: [{ url: release.installerUrl, sha512: release.sha512, size: release.fileSize }] } }; }
    async downloadUpdate() { return [installerPath]; }
  }
  const manifest = 'version: ' + release.version + '\nfiles:\n  - url: signed-fixture-installer.exe\n    sha512: ' + release.sha512 + '\n    size: ' + release.fileSize + '\npath: signed-fixture-installer.exe\nsha512: ' + release.sha512 + '\nreleaseDate: 2026-10-01T00:00:00.000Z\n';
  const service = api.createUpdateService({
    app, maintenanceStatePath, autoUpdater: new Updater(), config: { updates: { enabled: true, feedUrl: 'https://offline.invalid', metadataUrl: 'https://offline.invalid/releases/latest', manifestPublicKeyJwk: publicJwk } },
    fetchImpl: async (url) => { counters.fetch += 1; const value = String(url); if (value.startsWith('https://offline.invalid/releases/latest?')) return new Response(JSON.stringify({ available: true, release }), { headers: { 'content-type': 'application/json' } }); assert.equal(value, release.manifestUrl, 'Only controlled manifest/metadata reads are permitted'); return new Response(manifest, { headers: { 'content-type': 'text/yaml' } }); },
    createLocalBackup: async () => { counters.backup += 1; return { path: path.join(dir, 'synthetic-before-update.sqlite') }; },
    databaseHealthCheck: async () => { counters.health += 1; return { ok: true }; },
    preflightUpdate: callbacks.updateCallbacks.preflightUpdateDatabase, prepareUpdateAttempt: callbacks.updateCallbacks.prepareUpdateAttempt, launchInstaller: callbacks.updateCallbacks.launchUpdateInstaller,
    beginInstallExit: async () => { counters.beginExit += 1; }, waitForWrites: async () => { counters.waits += 1; }, stopMobileServer: async () => { counters.stop += 1; }, cancelInstallExit: async () => {}, isQuitInProgress: () => true,
    onStatus: status => phases.push(status.phase)
  });
  const restored = service.initialize();
  const restoredSummary = { phase: restored.phase, available: restored.available, downloaded: restored.downloaded, version: restored.release?.version };
  let failure = null, returned = null;
  try {
    if (spec.mode === 'fresh') { await service.check(); await service.download(); }
    if (spec.changeRunningVersion) runningVersion = spec.changeRunningVersion;
    if (spec.changeReleaseVersion && restored.release) restored.release.version = spec.changeReleaseVersion;
    if (spec.action === 'install') returned = await service.install();
    else if (service.status().phase === 'maintenance-required') returned = await service.enterMaintenance();
    else returned = await service.install();
  } catch (error) { failure = { code: error.code || '', message: error.message }; }
  const final = service.status(), existingInstaller = fs.existsSync(installerPath), hasMaintenanceState = fs.existsSync(maintenanceStatePath);
  let passed;
  if (spec.expected === 'discard') passed = !restored.available && !restored.downloaded && restored.phase === 'idle' && !hasMaintenanceState && existingInstaller && counters.beginExit === 0 && counters.backup === 0 && counters.spawn === 0;
  else if (spec.expected === 'reject') passed = Boolean(failure && failure.code === 'UPDATE_RELEASE_NOT_NEWER' && counters.beginExit === 0 && counters.health === 0 && counters.backup === 0 && counters.spawn === 0 && !final.available && !final.downloaded && !hasMaintenanceState && existingInstaller);
  else if (spec.expected === 'manual-required') passed = returned?.phase === 'maintenance-required' && counters.beginExit === 0 && counters.health === 0 && counters.backup === 0 && counters.spawn === 0 && hasMaintenanceState && existingInstaller;
  else passed = returned?.phase === 'installing' && counters.spawn === 1 && counters.quit === 1 && counters.beginExit === 1 && counters.health === 1 && counters.backup === 1 && pending?.targetVersion === release.version && api.compareVersions(pending.targetVersion, pending.fromVersion) > 0 && !hasMaintenanceState && existingInstaller;
  const result = { name: spec.name, passed, expected: spec.expected, spec, restored: restoredSummary, final: { phase: final.phase, available: final.available, downloaded: final.downloaded, version: final.release?.version }, runningVersion, failure, counters: { ...counters }, phases: phases.slice(), pending: pending && { fromVersion: pending.fromVersion, targetVersion: pending.targetVersion, state: pending.state }, installerPreserved: existingInstaller, ownMaintenanceStatePresent: hasMaintenanceState, originalFixtureStatePreserved: fs.existsSync(path.join(dir, 'original-fixture-state.json')), fixtureSha256: sha(fs.readFileSync(path.join(dir, 'original-fixture-state.json'))) };
  await service.cancelInstall();
  return result;
}

let watchdog;
Promise.race([(async () => {
  const specs = [
    { name: 'old-cached-maintenance-discarded', targetVersion: '0.1.29', expected: 'discard' },
    { name: 'same-cached-maintenance-discarded', targetVersion: '0.1.30', expected: 'discard' },
    { name: 'running-version-changes-after-initialize', changeRunningVersion: '0.1.32', expected: 'reject' },
    { name: 'release-version-changes-after-initialize', changeReleaseVersion: '0.1.29', expected: 'reject', note: 'Controlled privileged state drift after initialization, not a renderer parameter or a claim of reachable renderer mutation.' },
    { name: 'higher-manual-repair-requires-consent', action: 'install', expected: 'manual-required' },
    { name: 'higher-explicit-maintenance-can-launch', expected: 'install' },
    { name: 'higher-normal-check-download-install', mode: 'fresh', classification: 'pass', action: 'install', expected: 'install' }
  ];
  const cases = []; for (const spec of specs) cases.push(await runCase(spec));
  const result = { kind: 'independent-update-maintenance-freshness-regression', generatedAt: new Date().toISOString(), total: cases.length, passed: cases.filter(row => row.passed).length, cases, subjectPath, fixtureRoot, sourceHashes: { subjectBefore: sha(subjectBytes), subjectLoaded: sha(subjectBytes), subjectAfter: sha(fs.readFileSync(subjectPath)), mainBefore: sha(mainBytes), mainAfter: sha(fs.readFileSync(mainPath)), mainCallbackSha256: sha(Buffer.from(callbackSource)), testScriptSha256: sha(fs.readFileSync(__filename)) }, fixtureDependencies: [...requiredDependencies.values()], watchdogMs: 10000, networkRequestsPerformed: false, executableLaunched: false, realBusinessDataRead: false, productionWritten: false, guiExecuted: false, releaseApproval: false, acceptanceEvidence: false, limitations: 'Actual service and main callback bodies, with signed synthetic fixtures, native hash/own files and controlled database/slot/spawn/metadata adapters. No genuine installer, migration, rollback, business data, user GUI or cloud account was used.' };
  fs.writeFileSync(path.join(fixtureRoot, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
  assert.equal(result.sourceHashes.subjectAfter, result.sourceHashes.subjectLoaded, 'Subject changed during the test');
  assert.equal(result.sourceHashes.mainBefore, result.sourceHashes.mainAfter, 'Main callback source changed during the test');
  assert.equal(result.passed, result.total, 'All update-freshness regressions must pass');
})(), new Promise((_, reject) => { watchdog = setTimeout(() => reject(new Error('Update-maintenance freshness regression exceeded its 10-second watchdog')), 10000); })]).catch(error => { console.error(error.stack || error); process.exitCode = 1; }).finally(() => clearTimeout(watchdog));
