const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), zlib = require('node:zlib');
const { Miniflare } = require('./miniflare-test-runtime');
const { unstable_splitSqlQuery: split } = require('../cloud/worker/node_modules/wrangler');
const { CLOUD_CHUNK_BYTES, DEFAULT_MAX_BACKUP_ORIGINAL_BYTES, backupDownloadBudget } = require('../src/cloud-backup');
const GIB = 1024 ** 3;
(async () => {
  assert.equal(CLOUD_CHUNK_BYTES, 8 * 1024 ** 2);
  assert.equal(DEFAULT_MAX_BACKUP_ORIGINAL_BYTES, 32 * GIB);
  assert(Math.ceil((32 * GIB + 12 * 1024 ** 2) / CLOUD_CHUNK_BYTES) < 8192, 'Gzip expansion at 32 GiB must fit the existing chunk-count limit.');
  assert(backupDownloadBudget(32 * GIB) > 5 * 60 * 1000);
  assert(backupDownloadBudget(32 * GIB) <= 12 * 60 * 60 * 1000);
  const mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("isolated")}}', compatibilityDate: '2026-07-19', d1Databases: ['DB'], r2Buckets: ['BACKUPS'] });
  try {
    const DB = await mf.getD1Database('DB'), BACKUPS = await mf.getR2Bucket('BACKUPS');
    const migrationRoot = path.join(__dirname, '../cloud/worker/migrations');
    for (const file of fs.readdirSync(migrationRoot).filter(name => /^\d{4}_.*\.sql$/.test(name)).sort()) for (const sql of split(fs.readFileSync(path.join(migrationRoot, file), 'utf8'))) await DB.prepare(sql).run();
    const { handleBackups, backupCapabilities, cleanupBackups } = await import('../cloud/worker/src/backups.js');
    const { issueSession, hmacSha256 } = await import('../cloud/worker/src/core.js');
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const env = { DB, BACKUPS, AUTH_TOKEN_PEPPER: 'isolated-test-auth', RESTORE_TOKEN_PEPPER: 'isolated-test-restore', BACKUP_KEY_ID: 'backup-v1', BACKUP_PRIVATE_JWK_B64: Buffer.from(JSON.stringify(keys.privateKey.export({ format: 'jwk' }))).toString('base64url') };
    const now = new Date().toISOString();
    await DB.prepare(`INSERT INTO account(id,username,username_key,auth_salt,password_hash,recovery_hash,status,created_at,updated_at,unlicensed_expires_at) VALUES('large','large','large','test','test','test','active',?,?,'2099-01-01')`).bind(now, now).run();
    await DB.prepare(`INSERT INTO account_license(account_id,perpetual,max_devices,cloud_quota_bytes,features_json,updated_at) VALUES('large',1,2,524288000,'["backup"]',?)`).bind(now).run();
    await DB.prepare(`INSERT INTO device(id,account_id,install_id,activated_at,last_seen_at) VALUES('device','large','device',?,?)`).bind(now, now).run();
    const session = await issueSession(env, 'large');
    const call = async (route, { body, headers = {}, method = body ? 'POST' : 'GET' } = {}) => {
      const response = await handleBackups(new Request('https://isolated.invalid' + route, { method,
        headers: { authorization: 'Bearer ' + session.accessToken, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
        ...(body ? { body: Buffer.isBuffer(body) ? body : JSON.stringify(body) } : {}) }), env, route.split('?')[0]);
      return response;
    };
    const capability = await backupCapabilities(env);
    assert.equal(capability.maxOriginalBytes, 32 * GIB); assert.equal(capability.renewableRestore, true);
    const begin = { installId: 'device', localDate: '2026-10-12', originalBytes: 32 * GIB, expectedBytes: 400 * 1024 ** 2, chunkCount: 50, wrappedKey: 'x'.repeat(64), keyVersion: 'backup-v1' };
    assert.equal((await call('/v1/backups/begin', { body: begin })).status, 201);
    await assert.rejects(() => call('/v1/backups/begin', { body: { ...begin, localDate: '2026-10-13', originalBytes: 10 * GIB, expectedBytes: 200 * 1024 ** 2 } }), { code: 'CLOUD_QUOTA_EXCEEDED' });
    await assert.rejects(() => call('/v1/backups/begin', { body: { ...begin, originalBytes: 32 * GIB + 1 } }), { code: 'BACKUP_SIZE_LIMIT_EXCEEDED' });
    await assert.rejects(() => call('/v1/backups/begin', { body: { ...begin, expectedBytes: 1 } }), { code: 'BACKUP_SIZE_LIMIT_EXCEEDED' });
    assert.equal((await DB.prepare("SELECT reserved_bytes FROM account_backup_usage WHERE account_id='large'").first()).reserved_bytes, 400 * 1024 ** 2);
    const plain = Buffer.from('isolated small restore bytes'), compressed = zlib.gzipSync(plain), key = crypto.randomBytes(32), iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv); cipher.setAAD(Buffer.from('BMCLOUD-AES256-GCM-CHUNKED-V1:0'));
    const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]), digest = crypto.createHash('sha256').update(encrypted).digest('base64url');
    const wrappedKey = crypto.publicEncrypt({ key: keys.publicKey, oaepHash: 'sha256', padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, key).toString('base64url');
    const upload = await (await call('/v1/backups/begin', { body: { ...begin, localDate: '2026-10-11', originalBytes: plain.length, expectedBytes: encrypted.length, chunkCount: 1, wrappedKey } })).json();
    await call(`/v1/backups/${upload.uploadId}/chunks/0`, { method: 'PUT', body: encrypted, headers: { 'x-backup-sha256': digest } });
    await call(`/v1/backups/${upload.uploadId}/complete`, { body: { chunks: [{ index: 0, iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), sha256: digest, size: encrypted.length }] } });
    let sequence = 0;
    async function ticket(backupId = upload.uploadId) {
      const token = 'isolated-token-' + (++sequence).toString().padStart(32, '0');
      await DB.prepare(`INSERT INTO restore_token(id,account_id,backup_id,token_hash,purpose,expires_at,created_at,protocol_version) VALUES(?,'large',?,?,'seller-package','2099-01-01',?,3)`).bind('ticket-' + sequence, backupId, await hmacSha256(env.RESTORE_TOKEN_PEPPER, token), now).run();
      return { id: 'ticket-' + sequence, headers: { authorization: 'Bearer ' + token } };
    }
    const legacy = await ticket();
    const backup = await DB.prepare('SELECT * FROM cloud_backup WHERE id=?').bind(upload.uploadId).first();
    await DB.prepare('UPDATE cloud_backup SET original_bytes=? WHERE id=?').bind(2 * GIB, upload.uploadId).run();
    await assert.rejects(() => call('/v1/restores/v3/download', { headers: legacy.headers }), { code: 'BACKUP_CLIENT_UPGRADE_REQUIRED' });
    assert.equal((await DB.prepare('SELECT claimed_at FROM restore_token WHERE id=?').bind(legacy.id).first()).claimed_at, null, 'Capability rejection must not claim or consume the ticket.');
    await assert.rejects(() => call(`/v1/backups/${upload.uploadId}/download?installId=device`), { code: 'BACKUP_CLIENT_UPGRADE_REQUIRED' });
    await DB.prepare('UPDATE cloud_backup SET original_bytes=? WHERE id=?').bind(backup.original_bytes, upload.uploadId).run();
    const legacyDownload = await call('/v1/restores/v3/download', { headers: legacy.headers });
    assert.equal(legacyDownload.headers.get('x-restore-claim-id'), null); assert.deepEqual(Buffer.from(await legacyDownload.arrayBuffer()), plain);
    await DB.prepare("UPDATE restore_token SET claim_expires_at='2000-01-01' WHERE id=?").bind(legacy.id).run();
    await assert.rejects(() => call('/v1/restores/v3/complete', { method: 'POST', headers: legacy.headers }), { code: 'RESTORE_CLAIM_EXPIRED' });
    const modern = await ticket(), headers = { ...modern.headers, 'x-business-manager-backup-protocol': '2', 'x-business-manager-backup-max-bytes': String(32 * GIB) };
    const download = await call('/v1/restores/v3/download', { headers });
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), plain);
    const claimId = download.headers.get('x-restore-claim-id'), claimedHeaders = { ...headers, 'x-restore-claim-id': claimId };
    assert.match(claimId, /^[a-f0-9-]{36}$/);
    await assert.rejects(() => call('/v1/restores/v3/complete', { method: 'POST', headers }), { code: 'RESTORE_CLAIM_MISMATCH' });
    const renewed = await (await call('/v1/restores/v3/renew', { headers: claimedHeaders, body: { phase: 'installing' } })).json();
    assert(Date.parse(renewed.claimExpiresAt) > Date.now() + 60 * 60 * 1000);
    assert(Date.parse(renewed.claimExpiresAt) <= Date.parse(renewed.claimLimitAt));
    await DB.prepare("UPDATE restore_token SET claim_expires_at='2000-01-01' WHERE id=?").bind(modern.id).run();
    assert.equal((await call('/v1/restores/v3/complete', { method: 'POST', headers: claimedHeaders })).status, 200, 'The same completed local restore can acknowledge a late lease without consuming a new owner.');
    await cleanupBackups(env);
    assert.equal((await call('/v1/restores/v3/complete', { method: 'POST', headers: claimedHeaders })).status, 200, 'Cleanup must preserve an unexpired idempotent completion receipt.');
    const racing = await ticket();
    const first = await call('/v1/restores/v3/download', { headers: { ...headers, ...racing.headers } }); await first.arrayBuffer();
    await DB.prepare("UPDATE restore_token SET claim_expires_at='2000-01-01' WHERE id=?").bind(racing.id).run();
    const second = await call('/v1/restores/v3/download', { headers: { ...headers, ...racing.headers } }); await second.arrayBuffer();
    await assert.rejects(() => call('/v1/restores/v3/complete', { method: 'POST', headers: { ...racing.headers, 'x-restore-claim-id': first.headers.get('x-restore-claim-id') } }), { code: 'RESTORE_CLAIM_MISMATCH' });
    await DB.prepare("UPDATE restore_token SET claim_limit_at='2000-01-01' WHERE id=?").bind(racing.id).run();
    await assert.rejects(() => call('/v1/restores/v3/renew', { headers: { ...racing.headers, 'x-restore-claim-id': second.headers.get('x-restore-claim-id') }, body: {} }), { code: 'RESTORE_CLAIM_EXPIRED' });
    const retained = await ticket();
    await DB.prepare("UPDATE restore_token SET expires_at='2000-01-01',claim_expires_at='2000-01-01',claim_limit_at='2000-01-01' WHERE id<>?").bind(retained.id).run();
    const retainedResponse = await call('/v1/restores/v3/download', { headers: { ...headers, ...retained.headers } });
    assert.deepEqual(Buffer.from(await retainedResponse.arrayBuffer()), plain);
    await DB.prepare("UPDATE cloud_backup SET local_date='2020-01-01',created_at='2020-01-01' WHERE id=?").bind(upload.uploadId).run();
    await DB.prepare(`INSERT INTO cloud_backup(id,account_id,device_id,local_date,app_version,schema_version,original_bytes,stored_bytes,chunk_count,wrapped_key,key_version,manifest_json,object_prefix,health_status,retained_class,created_at)
      SELECT 'retention-latest',account_id,device_id,'2026-10-12',app_version,schema_version,original_bytes,stored_bytes,chunk_count,wrapped_key,key_version,manifest_json,'retention/latest','healthy','daily',? FROM cloud_backup WHERE id=?`).bind(now,upload.uploadId).run();
    await cleanupBackups(env);
    assert.equal((await DB.prepare('SELECT cleanup_requested_at FROM cloud_backup WHERE id=?').bind(upload.uploadId).first()).cleanup_requested_at, null, 'Retention must not retire objects needed by an active restore.');
    await call('/v1/restores/v3/complete', { method: 'POST', headers: { ...retained.headers, 'x-restore-claim-id': retainedResponse.headers.get('x-restore-claim-id') } });
    await cleanupBackups(env);
    assert((await DB.prepare('SELECT deleted_at FROM cloud_backup WHERE id=?').bind(upload.uploadId).first()).deleted_at, 'Completed restore releases retention protection without releasing quota early.');
    // Exercise the exact protocol maximum without allocating a multi-GiB file.
    // A fake object store counts R2 calls; real AES-GCM and gzip process every part.
    const manyPlain = crypto.randomBytes(256 * 1024), manyCompressed = zlib.gzipSync(manyPlain), ciphertexts = [], chunks = [];
    for (let index = 0; index < 8192; index += 1) {
      const part = manyCompressed.subarray(Math.floor(index * manyCompressed.length / 8192), Math.floor((index + 1) * manyCompressed.length / 8192));
      const nonce = crypto.randomBytes(12), encoder = crypto.createCipheriv('aes-256-gcm', key, nonce);
      encoder.setAAD(Buffer.from('BMCLOUD-AES256-GCM-CHUNKED-V1:' + index));
      const ciphertext = Buffer.concat([encoder.update(part), encoder.final()]); ciphertexts.push(ciphertext);
      chunks.push({ index, iv: nonce.toString('base64url'), tag: encoder.getAuthTag().toString('base64url'), sha256: crypto.createHash('sha256').update(ciphertext).digest('base64url'), size: ciphertext.length });
    }
    const manifest = JSON.stringify({ format: 'BMCLOUD-AES256-GCM-CHUNKED-V1', wrappedKey, keyVersion: 'backup-v1', originalBytes: manyPlain.length, storedBytes: manyCompressed.length, chunks });
    assert(Buffer.byteLength(manifest) < 2000000);
    await DB.prepare(`INSERT INTO cloud_backup(id,account_id,device_id,local_date,app_version,schema_version,original_bytes,stored_bytes,chunk_count,wrapped_key,key_version,manifest_json,object_prefix,health_status,retained_class,created_at)
      VALUES('many-chunks','large','device','2026-10-10','test',19,?,?,8192,?,'backup-v1',?,'many/chunks','healthy','daily',?)`).bind(manyPlain.length,manyCompressed.length,wrappedKey,manifest,now).run();
    let objectGets = 0, objectHeads = 0;
    env.BACKUPS = { async head() { objectHeads += 1; throw new Error('Restore must validate chunk bytes on read without a duplicate HEAD pass.'); }, async get(name) {
      objectGets += 1;
      if (name.endsWith('/manifest.json')) return { text: async () => manifest };
      const index = Number(name.match(/\/(\d+)\.bin$/)[1]), value = ciphertexts[index];
      return { size: value.length, arrayBuffer: async () => value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) };
    } };
    try {
      const manyTicket = await ticket('many-chunks');
      const restored = await call('/v1/restores/v3/download', { headers: { ...headers, ...manyTicket.headers } });
      assert.deepEqual(Buffer.from(await restored.arrayBuffer()), manyPlain);
      assert.equal(objectHeads, 0); assert.equal(objectGets, 8193);
    } finally { env.BACKUPS = BACKUPS; }
    console.log('CLOUD_LARGE_BACKUP_TEST_PASS');
  } finally { await mf.dispose(); }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
