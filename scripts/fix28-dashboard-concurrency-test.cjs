'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const native = process.argv.includes('--native');
const builtin = process.argv.includes('--builtin');
if (native && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit', timeout: 120000
  });
  if (child.error) console.error(child.error);
  process.exit(child.status ?? 1);
}
process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = builtin ? '1' : '0';
let fixture, service, failure;
const checks = [];

async function main() {
  const dashboard = require('../src/cloud-dashboard');
  const originalQuery = dashboard.queryDashboardModule;
  try {
    fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'NGN', native: native || builtin });
    const { store, readTable } = fixture;
    const actor = { actor: 'admin', actorUsername: 'admin', actorId: 1 };
    const action = (name, payload) => store.mutateActionInDatabase('desktop-' + name, { ...payload, ...actor });
    await action('sales-rep-save', { name: 'Concurrent rep', baseSalary: '0', commissionRate: 0 });
    await action('customer-save', { name: 'Concurrent buyer', salesRep: 'Concurrent rep' });
    const category = await action('goods-category-save', { name: 'Concurrent item' });
    const goods = await action('goods-save', { categoryId: category.id, name: 'Item', size: '8', color: 'NATURE', originalPrice: '100', stock: 10 });
    const order = (await store.mutateDesktopOrderCreateInDatabase({ ...actor, customer: 'Concurrent buyer', items: [{ goodsId: goods.id, quantity: 2 }] })).order;
    const pay = () => store.mutateOrderPaymentInDatabase({ ...actor, orderNo: order.orderNo, cashAmount: '100', collection: true });
    await pay();
    const backup = await store.queryBusinessBackupSnapshot();
    const baseline = await store.queryCloudDashboardSnapshot({ kind: 'query', module: 'dailySales', filters: { startDate: order.date.slice(0, 10), endDate: order.date.slice(0, 10), currencyCode: 'NGN' } });
    let releaseWriter;
    const writer = new Promise(resolve => { releaseWriter = resolve; }).then(pay);
    let interleaved = false;
    dashboard.queryDashboardModule = async options => {
      if (!interleaved) {
        interleaved = true;
        releaseWriter();
        await writer;
      }
      return originalQuery(options);
    };
    const token = crypto.randomBytes(24).toString('hex');
    let restoreAfterSnapshot = false, current = true;
    service = require('../src/cloud-dashboard-live-server').createCloudDashboardLiveServer({ host: '127.0.0.1', port: 0, token,
      isCurrent: () => current, queryLedgerGeneration: () => store.queryLedgerGeneration(),
      queryCloudDashboardSnapshot: async options => {
        const snapshot = await store.queryCloudDashboardSnapshot(options);
        if (restoreAfterSnapshot) {
          restoreAfterSnapshot = false;
          await store.importStateAndAiSnapshot(null, null, null, backup.snapshot);
        }
        return snapshot;
      }
    });
    const endpoint = await service.start();
    const url = `http://127.0.0.1:${endpoint.port}/remote/dashboard/query/dailySales?startDate=${order.date.slice(0, 10)}&endDate=${order.date.slice(0, 10)}&currencyCode=NGN`;
    const query = async () => {
      const response = await fetch(url, { headers: { 'x-dashboard-live-token': token, 'x-dashboard-money-format': '2' }, signal: AbortSignal.timeout(15000) });
      return { status: response.status, body: await response.json() };
    };
    const during = await query();
    assert.equal(during.status, 200, JSON.stringify(during));
    assert(interleaved);
    assert.equal(during.body.localRevision, baseline.localRevision);
    assert.equal(during.body.data.rows[0].paidAmount, '100.00');
    assert.equal(during.body.businessTimeZone, 'Africa/Lagos');
    assert.equal(during.body.referenceDate, baseline.referenceDate);
    assert.equal(readTable('order_payment').reduce((sum, row) => sum + row.cash_amount, 0), 20000);
    const after = await query();
    assert.equal(after.status, 200);
    assert(after.body.localRevision > during.body.localRevision);
    assert.equal(after.body.data.rows[0].paidAmount, '200.00');
    assert.equal(after.body.ledgerGeneration, during.body.ledgerGeneration);
    checks.push({ case: 'writer-commits-between-revision-and-amount', before: baseline.localRevision, during: during.body.localRevision, after: after.body.localRevision,
      amounts: [during.body.data.rows[0].paidAmount, after.body.data.rows[0].paidAmount], driver: require('../src/store/sqlite-driver').nativeDriverStatus().driver });
    restoreAfterSnapshot = true;
    const replaced = await query();
    assert.equal(replaced.status, 409, JSON.stringify(replaced));
    assert.equal(replaced.body.error.code, 'DASHBOARD_GENERATION_CHANGED');
    checks.push({ case: 'restore-after-snapshot', code: replaced.body.error.code });
    current = false;
    const revoked = await query();
    assert.equal(revoked.status, 409);
    assert.equal(revoked.body.error.code, 'DASHBOARD_RUNTIME_STALE');
    checks.push({ case: 'runtime-revoked', code: revoked.body.error.code });
  } catch (error) { failure = error; }
  finally {
    dashboard.queryDashboardModule = originalQuery;
    try { await service?.stop(); await fixture?.store.closeStoreWorkerConnections(); }
    catch (error) { failure ||= error; }
    if (fixture) fs.writeFileSync(path.join(fixture.root, 'dashboard-concurrency.json'), JSON.stringify({ passed: !failure, checks, error: failure?.stack }, null, 2));
  }
  if (failure) throw failure;
  console.log(JSON.stringify({ root: fixture.root, checks }));
  console.log('FIX28_DASHBOARD_CONCURRENCY_PASS');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
