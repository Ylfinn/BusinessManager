'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { createUpdateService, releaseSignaturePayload, MAX_UPDATE_METADATA_BYTES } = require('../src/update-service');
const contract = require('../src/shared/update-data-contract').contractForMode('v2');
const pair = crypto.generateKeyPairSync('ed25519'), publicJwk = pair.publicKey.export({ format: 'jwk' });
const source = path.join(__dirname, '../src/update-service.js');
const hashSource = () => crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
const sourceHashBefore = hashSource(), cases = [];
const release = {
  version: '9.9.9', channel: 'internal', platform: process.platform, arch: process.arch,
  notes: '中文更新说明'.repeat(3333), minimumSupportedVersion: '', mandatory: false,
  sha512: crypto.createHash('sha512').update('isolated installer bytes').digest('base64'), fileSize: 24,
  publishedAt: new Date().toISOString(), manifestUrl: 'https://isolated.invalid/latest.yml',
  installerUrl: 'https://isolated.invalid/BusinessManager-Setup-9.9.9.exe', dataContract: contract
};
release.signature = crypto.sign(null, Buffer.from(releaseSignaturePayload(release)), pair.privateKey).toString('base64url');
const manifest = `version: ${release.version}\nfiles:\n  - url: BusinessManager-Setup-9.9.9.exe\n    sha512: ${release.sha512}\n    size: ${release.fileSize}\npath: BusinessManager-Setup-9.9.9.exe\nsha512: ${release.sha512}\n`;

class Updater extends EventEmitter {
  setFeedURL() {}
  async checkForUpdates() {
    this.feedChecks = (this.feedChecks || 0) + 1;
    return { isUpdateAvailable: true, updateInfo: { version: release.version,
      files: [{ url: 'BusinessManager-Setup-9.9.9.exe', sha512: release.sha512, size: release.fileSize }] } };
  }
}
function appFor(fetchImpl, options = {}) {
  const updater = new Updater();
  const service = createUpdateService({
    app: { isPackaged: true, getVersion: () => '1.0.0' }, autoUpdater: updater, dataSchemaCapability: () => 19,
    config: { updates: { enabled: true, channel: 'internal', feedUrl: 'https://isolated.invalid/feed',
      metadataUrl: 'https://isolated.invalid/latest', manifestPublicKeyJwk: publicJwk } }, fetchImpl, ...options
  });
  service.initialize();
  return { service, updater };
}
function streamed(bytes, declared) {
  let offset = 0;
  const observation = { bytesRead: 0, pulls: 0, cancelled: false };
  const stream = new ReadableStream({
    pull(controller) {
      observation.pulls += 1;
      if (offset === bytes.length) { controller.close(); return; }
      const end = Math.min(bytes.length, offset + 4096);
      controller.enqueue(bytes.subarray(offset, end));
      observation.bytesRead += end - offset; offset = end;
    }, cancel() { observation.cancelled = true; }
  }, { highWaterMark: 0 });
  return { observation, response: new Response(stream, { headers: declared === undefined ? {} : { 'content-length': String(declared) } }) };
}
const metadata = value => Buffer.from(JSON.stringify(value));
function exactBytes(size) {
  const start = '{"available":false,"padding":"', end = '"}';
  return Buffer.from(start + 'x'.repeat(size - Buffer.byteLength(start + end)) + end);
}
async function checkCase(name, bytes, declared, expectedCode = null, available = false) {
  const transport = streamed(bytes, declared);
  const { service, updater } = appFor(async input => new URL(input).pathname.endsWith('latest.yml')
    ? new Response(manifest) : transport.response);
  let result, error;
  try { result = await service.check(); } catch (failure) { error = failure; }
  if (expectedCode) {
    assert.equal(error?.code, expectedCode, name);
    assert.equal(updater.feedChecks || 0, 0, 'Invalid metadata must not reach the updater feed.');
  } else {
    assert.equal(error, undefined, name); assert.equal(result.available, available);
    if (available) {
      assert.equal(result.release.notes, release.notes, 'Signed Chinese notes must remain exact.');
      assert.equal(result.release.signature, release.signature);
      assert.deepEqual(result.release.dataContract, contract);
    }
  }
  if (expectedCode === 'UPDATE_INTEGRITY_ERROR') {
    assert.equal(transport.observation.cancelled, true, 'Rejecting oversized input must cancel its body.');
    assert(transport.observation.bytesRead <= MAX_UPDATE_METADATA_BYTES + 4096);
    if (Number(declared) > MAX_UPDATE_METADATA_BYTES) assert.equal(transport.observation.bytesRead, 0);
  }
  cases.push({ name, passed: true, expectedCode, ...transport.observation });
}
async function interruptCase(timeout) {
  let firstChunk;
  const first = new Promise(resolve => { firstChunk = resolve; });
  const { service, updater } = appFor(async (_url, { signal }) => new Response(new ReadableStream({
    start(controller) {
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      controller.enqueue(Buffer.from('{"available":'));
      firstChunk();
    }
  })), { requestTimeoutMs: timeout ? 30 : 1000 });
  const checking = service.check();
  if (timeout) await assert.rejects(checking, { code: 'UPDATE_REQUEST_TIMEOUT' });
  else {
    await first; await service.cancel();
    assert.equal((await checking).phase, 'idle');
  }
  assert.equal(updater.feedChecks || 0, 0);
  cases.push({ name: timeout ? 'stalled-metadata-times-out' : 'cancel-during-metadata-read', passed: true });
}

(async () => {
  assert.equal(MAX_UPDATE_METADATA_BYTES, 256 * 1024);
  await checkCase('empty-update', metadata({ available: false }));
  await checkCase('complete-signed-Chinese-notes-and-data-contract', metadata({ available: true, release }), undefined, null, true);
  await checkCase('exact-limit', exactBytes(MAX_UPDATE_METADATA_BYTES), MAX_UPDATE_METADATA_BYTES);
  await checkCase('declared-over-limit', metadata({ available: false }), MAX_UPDATE_METADATA_BYTES + 1, 'UPDATE_INTEGRITY_ERROR');
  await checkCase('undeclared-over-limit', exactBytes(MAX_UPDATE_METADATA_BYTES + 8 * 4096), undefined, 'UPDATE_INTEGRITY_ERROR');
  await checkCase('underdeclared-over-limit', exactBytes(MAX_UPDATE_METADATA_BYTES + 8 * 4096), 12, 'UPDATE_INTEGRITY_ERROR');
  await checkCase('invalid-declaration-still-bounds-stream', exactBytes(MAX_UPDATE_METADATA_BYTES + 8 * 4096), 'not-a-number', 'UPDATE_INTEGRITY_ERROR');
  await checkCase('actual-limit-plus-one', exactBytes(MAX_UPDATE_METADATA_BYTES + 1), undefined, 'UPDATE_INTEGRITY_ERROR');
  await checkCase('large-metadata-reproduction', exactBytes(8 * 1024 * 1024), undefined, 'UPDATE_INTEGRITY_ERROR');
  await checkCase('invalid-signature-with-valid-size', metadata({ available: true, release: { ...release, signature: 'invalid' } }), undefined, 'UPDATE_SIGNATURE_INVALID');
  await checkCase('truncated-JSON', Buffer.from('{"available":'), undefined, 'UPDATE_METADATA_INVALID');
  await interruptCase(false);
  await interruptCase(true);
  let attempt = 0;
  const { service } = appFor(async () => ++attempt === 1
    ? streamed(exactBytes(MAX_UPDATE_METADATA_BYTES + 1)).response : Response.json({ available: false }));
  await assert.rejects(service.check(), { code: 'UPDATE_INTEGRITY_ERROR' });
  assert.equal((await service.check()).phase, 'idle', 'An oversize failure must release the operation for retry.');
  cases.push({ name: 'bounded-retry-after-oversize', passed: true });
  const sourceHashAfter = hashSource(); assert.equal(sourceHashAfter, sourceHashBefore);
  const report = { generatedAt: new Date().toISOString(), passed: true, limit: MAX_UPDATE_METADATA_BYTES,
    source: 'src/update-service.js', sourceHashBefore, sourceHashAfter, cases };
  const reportArg = process.argv.indexOf('--report');
  if (reportArg !== -1) fs.writeFileSync(path.resolve(process.argv[reportArg + 1]), JSON.stringify(report, null, 2) + '\n');
  console.log(`UPDATE_METADATA_SIZE_TEST_PASS ${cases.length} cases`);
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
