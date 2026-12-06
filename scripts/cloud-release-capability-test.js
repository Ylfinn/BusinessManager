const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module');
const { Miniflare } = require('./miniflare-test-runtime');
const { unstable_splitSqlQuery: split } = require('../cloud/worker/node_modules/wrangler');
const { releaseCapabilityHeaders } = require('./release-request-headers');
const { contractForMode } = require('../src/shared/update-data-contract');
const root = path.resolve(__dirname, '..');
function loadTs(file) {
  const code = require('../cloud/worker/node_modules/esbuild').transformSync(fs.readFileSync(file, 'utf8'), { loader: 'ts', format: 'cjs' }).code;
  const module = new Module(file); module.filename = file; module._compile(code, file); return module.exports;
}
(async () => {
  const mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("isolated")}}', compatibilityDate: '2026-07-19', d1Databases: ['DB'] });
  try {
    const DB = await mf.getD1Database('DB');
    for (const file of ['0001_initial.sql', '0004_seller_console.sql', '0006_release_semver.sql', '0021_release_data_contract.sql']) for (const sql of split(fs.readFileSync(path.join(root, 'cloud/worker/migrations', file), 'utf8'))) await DB.prepare(sql).run();
    const { handleReleases } = await import('../cloud/worker/src/releases.js');
    const { parseSemVer, semVerPrecedence } = await import('../cloud/worker/src/semver.js');
    for (const [version, mode] of [['0.1.25', 'bridge'], ['0.1.26', 'v2-compat'], ['0.1.27', 'v2']]) {
      await DB.prepare(`INSERT INTO release(id,version,channel,platform,arch,notes,minimum_supported_version,mandatory,manifest_key,installer_key,sha512,signature,file_size,published_at,version_valid,version_precedence,data_contract_json,legacy_signature)
        VALUES(?,?,'stable','win32','x64','','',0,?,?,'test','test',4,?,1,?,?,'test')`)
        .bind(version, version, `releases/stable/v${version}/fixture/latest.yml`, `releases/stable/v${version}/fixture/BusinessManager-Setup-${version}.exe`, new Date().toISOString(), semVerPrecedence(parseSemVer(version)), JSON.stringify(contractForMode(mode))).run();
    }
    for (const [mode, expected] of [['bridge', '0.1.25'], ['v2-compat', '0.1.26'], ['v2', '0.1.27']]) {
      const response = await handleReleases(new Request('https://release.invalid/v1/releases/latest', { headers: releaseCapabilityHeaders(contractForMode(mode)) }), { DB }, '/v1/releases/latest');
      assert.equal((await response.json()).release.version, expected, 'Publisher, promoter and verifier must request the intended executable contract.');
    }
    const legacy = await handleReleases(new Request('https://release.invalid/v1/releases/latest'), { DB }, '/v1/releases/latest');
    assert.equal((await legacy.json()).release.version, '0.1.25', 'Do not widen the capability of old clients.');
    const { handleRequest } = loadTs(path.join(root, 'cloud/site/src/worker.ts'));
    const env = { ENVIRONMENT: 'production', RELEASE_API_BASE_URL: 'https://release.invalid', CANONICAL_ORIGIN: 'https://site.invalid', WINDOWS_RELEASE_TRUST: 'unsigned' };
    const fetcher = (input, options) => handleReleases(new Request(input, options), { DB }, '/v1/releases/latest');
    const summary = await (await handleRequest(new Request('https://site.invalid/api/releases/latest'), env, fetcher)).json();
    assert.equal(summary.release.version, '0.1.27');
    const response = await handleRequest(new Request('https://site.invalid/download/windows'), env, fetcher);
    assert.equal(response.status, 302); assert.match(decodeURIComponent(response.headers.get('location')), /BusinessManager-Setup-0\.1\.27\.exe$/);
  } finally { await mf.dispose(); }
  const { default: gateway } = await import('../cloud/release-gateway/src/index.js');
  let readBytes = 0, canceled = false;
  const body = new ReadableStream({ pull(controller) { readBytes += 32768; controller.enqueue(new Uint8Array(32768)); }, cancel() { canceled = true; } });
  const response = await gateway.fetch(new Request('https://gateway.invalid/v1/releases/publish', { method: 'POST', headers: { 'content-type': 'application/json', 'x-release-token': 'invalid-isolated-token' }, body, duplex: 'half' }), { PUBLISH_API: { fetch() { throw new Error('Oversized body must not reach upstream.'); } } });
  assert.equal(response.status, 413); assert(canceled); assert(readBytes <= 4 * 32768, 'Stop reading at the byte boundary rather than buffering the entire unknown-length request.');
  console.log('CLOUD_RELEASE_CAPABILITY_TEST_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
