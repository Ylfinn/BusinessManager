'use strict';
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
if (!process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  });
  process.exit(result.status ?? 1);
}
const argument = (name, fallback) => process.argv.find(value => value.startsWith('--' + name + '='))?.slice(name.length + 3) ?? fallback;
const sanity = process.argv.includes('--sanity'), templatesOnly = process.argv.includes('--templates-only');
const orders = Number(argument('orders', sanity ? 128 : 100000));
const tiers = require('./fixtures/scale-tiers.cjs');
assert(Number.isSafeInteger(orders) && orders >= 32 && (sanity ? orders <= 2000 : tiers.isScaleTier(orders)), 'Use an agreed 100000/200000 tier, or explicit --sanity with 32..2000 orders');
assert(!templatesOnly || sanity, '--templates-only is a diagnostic sanity run');
const root = path.resolve(argument('output-root', path.join(__dirname, '../dist/scale-200k-temp', 'scale-' + orders + '-' + Date.now().toString(36))));
assert(!fs.existsSync(root), 'The output directory must be new; existing ledgers are never overwritten');
fs.mkdirSync(root, { recursive: true });
const available = fs.statfsSync(root), freeBytes = Number(available.bavail) * Number(available.bsize);
assert(sanity || freeBytes >= tiers.minimumFreeBytes(orders), 'Insufficient isolated disk space for this tier; include full backup and restore workspace in the measured capacity plan');
const dataRoot = path.join(root, 'data');
for (const name of ['data', 'chrome', 'roaming', 'local', 'evidence']) fs.mkdirSync(path.join(root, name));
Object.assign(process.env, { BUSINESS_MANAGER_USER_DATA: dataRoot, BUSINESS_MANAGER_NEW_LEDGER_V2: '1',
  BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0', BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE: '0',
  BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '0', BUSINESS_MANAGER_V2_RUNTIME_TEST: '0', BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1',
  APPDATA: path.join(root, 'roaming'), LOCALAPPDATA: path.join(root, 'local') });
const fixture = require('./fixtures/scale-native-ledger.cjs');
const options = { orders, batchSize: Number(argument('batch-size', 1000)), customers: Number(argument('customers', sanity ? 12 : 1000)),
  representatives: Number(argument('representatives', sanity ? 3 : 20)), goodsPerCurrency: Number(argument('goods-per-currency', sanity ? 10 : 250)),
  longPayments: Number(argument('long-payments', sanity ? 32 : 1024)), hotDayOrders: Number(argument('hot-day-orders', sanity ? Math.floor(orders / 3) : Math.min(99999, Math.floor(orders * 0.9)))),
  initialStock: 100000000, startDate: argument('start-date', '2019-01-01'), anchorDate: argument('anchor-date', new Date().toISOString().slice(0, 10)) };
for (const [key, minimum, maximum] of [['batchSize', 1, 10000], ['customers', 2, 20000], ['representatives', 1, 500], ['goodsPerCurrency', 5, 10000], ['longPayments', 1, 4096], ['hotDayOrders', 1, 99999]]) {
  assert(Number.isSafeInteger(options[key]) && options[key] >= minimum && options[key] <= maximum, 'Invalid option ' + key);
}
assert.equal(options.goodsPerCurrency % 5, 0, 'Goods per currency must be a multiple of five');
const manifestPath = path.join(root, 'fixture.json');
const report = { format: 1, kind: 'native-v2-scale-fixture', status: 'building', qualification: sanity ? 'author-sanity-not-scale-gate' : 'fixture-only-not-performance-acceptance',
  root, dataRoot, databaseFile: path.join(dataRoot, 'business-manager.sqlite'), options, freeBytesBefore: freeBytes,
  contract: { databaseSchemaVersion: 19, businessBackupVersion: 10, snapshotVersion: 4, amountFormatVersion: 2, orderPricingVersion: 2 },
  startedAt: new Date().toISOString(), sourceHashesBefore: fixture.sourceHashes(), events: [] };
const progress = event => { report.events.push({ at: new Date().toISOString(), ...event }); fixture.writeJson(manifestPath, report); console.log(JSON.stringify(event)); };
(async () => {
  try {
    const metadata = await fixture.createTemplates(dataRoot, options, progress);
    fixture.writeJson(path.join(root, 'templates.json'), metadata);
    report.credentials = metadata.credentials;
    report.longOrderNo = metadata.longOrderNo; report.longOrderId = metadata.longOrderId;
    report.initialStock = options.initialStock;
    report.bytesAfterTemplates = fs.statSync(report.databaseFile).size;
    if (templatesOnly) { report.status = 'templates-only'; return; }
    report.expansion = fixture.expandTemplates(report.databaseFile, metadata, options, progress);
    report.rebuild = await fixture.rebuild(dataRoot, progress);
    assert.equal(report.rebuild.counts.orders, orders);
    report.databaseBytes = fs.statSync(report.databaseFile).size;
    report.capacityEstimate = { bytesPerAdditionalOrder: (report.databaseBytes - report.bytesAfterTemplates) / Math.max(1, orders - metadata.templates.length),
      note: 'Author extrapolation from this fixture only. SSD reserve and formal measurements remain required; no scale acceptance is implied.' };
    report.status = 'generated-awaiting-independent-sql-verification';
  } catch (error) { report.status = 'failed'; report.error = { code: error.code, message: error.message, stack: error.stack }; throw error; }
  finally {
    report.completedAt = new Date().toISOString(); report.sourceHashesAfter = fixture.sourceHashes();
    fixture.writeJson(manifestPath, report); console.log('SCALE_FIXTURE_MANIFEST', manifestPath);
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
