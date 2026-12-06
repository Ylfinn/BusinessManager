const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { createCloudService } = require('../src/cloud-service');
const { hashFile } = require('../src/shared/maintenance-journal');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-backup-io-'));
(async () => {
  let aborted = false;
  const cloud = createCloudService({ userDataPath: root, config: { cloud: { apiBaseUrl: 'https://isolated.invalid' } }, fetchImpl: async (_url, { signal }) => {
    await new Promise(resolve => setTimeout(resolve, 350));
    return new Response(new ReadableStream({ start(controller) {
      const timer = setTimeout(() => { controller.enqueue(Buffer.from('complete')); controller.close(); }, 1000);
      signal.addEventListener('abort', () => { aborted = true; clearTimeout(timer); controller.error(signal.reason); }, { once: true });
    } }));
  } });
  const response = await cloud.request('/download', { raw: true, auth: false, timeoutMs: 1000, bodyTimeoutMs: () => 2000 });
  assert.equal(await response.text(), 'complete'); assert.equal(aborted, false, 'The header deadline must be replaced by the independently bounded body budget.');
  const stalled = createCloudService({ userDataPath: root, config: { cloud: { apiBaseUrl: 'https://isolated.invalid' } }, fetchImpl: async (_url, { signal }) => new Response(new ReadableStream({ start(controller) {
    signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
  } })) });
  const hanging = await stalled.request('/download', { raw: true, auth: false, timeoutMs: 1000, bodyTimeoutMs: () => 1000 });
  await assert.rejects(() => hanging.text(), { code: 'CLOUD_REQUEST_TIMEOUT' });
  const file = path.join(root, 'hash-fixture.bin'), bytes = crypto.randomBytes(3 * 1024 * 1024 + 17);
  fs.writeFileSync(file, bytes);
  const expected = crypto.createHash('sha256').update(bytes).digest('hex');
  const originalReadFile = fs.readFileSync, originalRead = fs.readSync;
  let reads = 0, largestBuffer = 0;
  fs.readFileSync = function (name, ...args) {
    if (path.resolve(String(name)).toLowerCase() === file.toLowerCase()) throw new Error('Whole-file allocation is forbidden for database hashes.');
    return originalReadFile.call(this, name, ...args);
  };
  fs.readSync = function (fd, buffer, ...args) { reads += 1; largestBuffer = Math.max(largestBuffer, buffer.byteLength); return originalRead.call(this, fd, buffer, ...args); };
  try { assert.equal(hashFile(file), expected); } finally { fs.readFileSync = originalReadFile; fs.readSync = originalRead; }
  assert(reads >= 4); assert(largestBuffer <= 1024 * 1024, 'The hash working buffer stays constant as the file grows.');
  const originalOpen = fs.openSync; let descriptor;
  fs.openSync = (...args) => (descriptor = originalOpen(...args));
  fs.readSync = () => { throw new Error('isolated-read-failure'); };
  try { assert.throws(() => hashFile(file), /isolated-read-failure/); }
  finally { fs.openSync = originalOpen; fs.readSync = originalRead; }
  assert.throws(() => fs.fstatSync(descriptor), { code: 'EBADF' }, 'Hash failures must close the file descriptor.');
  console.log('CLOUD_BACKUP_IO_TEST_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(() => { fs.rmSync(root, { recursive: true, force: true }); });
