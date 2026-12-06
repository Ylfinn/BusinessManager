'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), assert = require('node:assert/strict');
const { Miniflare } = require('./miniflare-test-runtime');
const { unstable_splitSqlQuery } = require('../cloud/worker/node_modules/wrangler');
const root = path.resolve(__dirname, '..'), baseline = process.argv.includes('--capture-baseline');
const sourceFiles = ['cloud/worker/src/seller-console.js', 'cloud/worker/src/backups.js'];
const sources = () => Object.fromEntries(sourceFiles.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex')]));
const sourceHashesBefore = sources();
const observations = [];

(async () => {
  const mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("isolated")}}', compatibilityDate: '2026-07-19', d1Databases: ['DB'] });
  try {
    const DB = await mf.getD1Database('DB');
    for (const name of fs.readdirSync(path.join(root, 'cloud/worker/migrations')).filter(name => name.endsWith('.sql')).sort()) {
      for (const sql of unstable_splitSqlQuery(fs.readFileSync(path.join(root, 'cloud/worker/migrations', name), 'utf8'))) await DB.prepare(sql).run();
    }
    const needle = 'Cloud跨境商品经营客户授权设备完整名称搜索Tag';
    const now = new Date().toISOString();
    assert(Buffer.byteLength('%' + needle + '%') > 50);
    const insert = async (table, values) => {
      const keys = Object.keys(values);
      await DB.prepare('INSERT INTO ' + table + '(' + keys.join(',') + ') VALUES(' + keys.map(() => '?').join(',') + ')').bind(...keys.map(key => values[key])).run();
    };
    await insert('account', { id: 'a', username: needle, username_key: needle, auth_salt: 'local', password_hash: 'local', recovery_hash: 'local', status: 'active', created_at: now, updated_at: now, unlicensed_expires_at: '2099-01-01' });
    await insert('account_license', { account_id: 'a', perpetual: 1, updated_at: now });
    await insert('license_plan', { id: 'p', name: needle, description: needle, duration_unit: 'month', created_by: 'local', created_at: now, updated_at: now });
    await insert('license_batch', { id: 'batch', client_request_id: 'local-search-case', name: needle, label: needle, plan_id: 'p', quantity: 1, snapshot_json: '{}', created_by: 'local', reason: 'local', created_at: now });
    await insert('license_key', { id: 'key', key_hash: 'local-hash', label: needle, duration_unit: 'month', batch_id: 'batch', key_hint: 'BM-local-key', status: 'redeemed', redeemed_by_account_id: 'a', redeemed_at: now, created_at: now });
    await insert('device', { id: 'd', account_id: 'a', install_id: 'local-install', name: needle, activated_at: now, last_seen_at: now });
    await insert('cloud_backup', { id: 'b', account_id: 'a', device_id: 'd', local_date: '2026-10-14', app_version: 'local', schema_version: 19, original_bytes: 1, stored_bytes: 1, chunk_count: 1, wrapped_key: 'local', key_version: 'local', manifest_json: '{}', object_prefix: 'local/prefix', created_at: now });
    await insert('seller_audit', { id: 's', seller_email: 'local', action: 'local', account_id: 'a', reason: needle, detail_json: '{}', created_at: now });
    const { handleSellerConsole } = await import('../cloud/worker/src/seller-console.js');
    const { handleBackups } = await import('../cloud/worker/src/backups.js');
    const env = { DB, ENVIRONMENT: 'development', SELLER_TEST_TOKEN: 'isolated-search-token' };
    const routes = [
      ['/v1/seller/license-plans', 'plans'], ['/v1/seller/license-key-batches', 'batches'],
      ['/v1/seller/license-keys', 'keys'], ['/v1/seller/accounts', 'accounts'],
      ['/v1/seller/devices', 'devices'], ['/v1/seller/audit', 'audit'], ['/v1/seller/backups', 'backups'],
      ['/v1/seller/backups?groupBy=account', 'groups']
    ];
    for (const [route, key] of routes) {
      for (const search of baseline ? [needle] : [needle, 'cLoUd', 'Cloud%Tag', '', 'no-matching-record']) {
        const url = new URL(route, 'https://isolated.invalid'); url.searchParams.set('search', search);
        let payload, error;
        try {
          const request = new Request(url, { headers: { 'x-seller-test-token': env.SELLER_TEST_TOKEN } });
          const response = await (url.pathname.includes('/backups') ? handleBackups : handleSellerConsole)(request, env, url.pathname);
          payload = await response.json();
        } catch (failure) { error = failure.message; }
        if (!baseline) {
          assert.equal(error, undefined, route + ': ' + search);
          assert(Array.isArray(payload[key]));
          assert.equal(payload[key].length > 0, search !== 'no-matching-record', route + ': search result');
        }
        observations.push({ route, search, searchBytes: Buffer.byteLength(search), error: error || null, count: payload?.[key]?.length ?? null });
      }
    }
    if (baseline) assert(observations.some(row => row.error?.includes('LIKE or GLOB pattern too complex')), 'The current real D1 implementation must reproduce the failure.');
    else {
      const { cloudSearchTerm } = await import('../cloud/worker/src/text-search.js');
      for (const search of ['x'.repeat(48), 'x'.repeat(49), '汉'.repeat(16), '汉'.repeat(17), 'Cloud%Tag', 'Cloud_Tag']) {
        const term = cloudSearchTerm(search);
        const row = await DB.prepare(`SELECT ${term.sql('value')} AS matches FROM (SELECT ? AS value)`).bind(term.value, search).first();
        assert.equal(row.matches, 1);
        observations.push({ boundarySearchBytes: Buffer.byteLength(search), sql: term.sql('value'), matched: true });
      }
    }
    const sourceHashesAfter = sources(); assert.deepEqual(sourceHashesAfter, sourceHashesBefore);
    const report = { at: new Date().toISOString(), baseline, passed: !baseline, remoteWritesPerformed: false, sourceHashesBefore, sourceHashesAfter, observations };
    const reportArg = process.argv.indexOf('--report');
    if (reportArg !== -1) fs.writeFileSync(path.resolve(process.argv[reportArg + 1]), JSON.stringify(report, null, 2) + '\n');
    console.log(`${baseline ? 'CLOUD_SEARCH_SIZE_BASELINE' : 'CLOUD_SEARCH_SIZE_TEST_PASS'} ${observations.length} cases`);
  } finally { await mf.dispose(); }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
