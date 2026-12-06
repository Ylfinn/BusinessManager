const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Miniflare, Log, LogLevel } = require('../miniflare-test-runtime');
const { unstable_splitSqlQuery: split } = require('../../cloud/worker/node_modules/wrangler');

async function createSecurityTestRuntime(beforeSecurityMigration) {
  const root = path.resolve(__dirname, '../..');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-cloud-security-runtime-'));
  const license = crypto.generateKeyPairSync('ed25519');
  const backup = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const encoded = key => Buffer.from(JSON.stringify(key.export({ format: 'jwk' }))).toString('base64url');
  const bindings = {
    ENVIRONMENT: 'development', SELLER_TEST_TOKEN: 'isolated-security-seller', SELLER_EMAIL: 'seller@example.test',
    PASSWORD_PEPPER: 'isolated-security-password-pepper', RECOVERY_PEPPER: 'isolated-security-recovery-pepper',
    AUTH_TOKEN_PEPPER: 'isolated-security-token-pepper', LICENSE_KEY_PEPPER: 'isolated-security-license-pepper',
    RESTORE_TOKEN_PEPPER: 'isolated-security-restore-pepper', LICENSE_SIGNING_KEY_ID: 'license-v1', BACKUP_KEY_ID: 'backup-v1',
    LICENSE_SIGNING_PRIVATE_JWK_B64: encoded(license.privateKey), LICENSE_SIGNING_PUBLIC_JWK_B64: encoded(license.publicKey),
    BACKUP_PRIVATE_JWK_B64: encoded(backup.privateKey), BACKUP_PUBLIC_JWK_B64: encoded(backup.publicKey)
  };
  const mf = new Miniflare({ modules: true, scriptPath: path.join(root, 'cloud/worker/src/index.js'),
    modulesRules: [{ type: 'ESModule', include: ['**/*.js'] }], compatibilityDate: '2026-09-30',
    compatibilityFlags: ['nodejs_compat'], host: '127.0.0.1', port: 0, d1Databases: ['DB'], r2Buckets: ['BACKUPS', 'RELEASES'],
    bindings, log: new Log(LogLevel.ERROR) });
  try {
    const DB = await mf.getD1Database('DB');
    const migrations = path.join(root, 'cloud/worker/migrations');
    for (const filename of fs.readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
      if (filename === '0023_cloud_account_security.sql') await beforeSecurityMigration?.(DB);
      for (const statement of split(fs.readFileSync(path.join(migrations, filename), 'utf8'))) await DB.prepare(statement).run();
    }
    const baseUrl = (await mf.ready).origin;
    return { DB, mf, directory, bindings, baseUrl, config: { cloud: {
      required: true, apiBaseUrl: baseUrl, licenseSigningKeyId: 'license-v1', licenseSigningPublicJwk: license.publicKey.export({ format: 'jwk' }),
      backupKeyId: 'backup-v1', backupPublicJwk: backup.publicKey.export({ format: 'jwk' })
    }, updates: { enabled: false } },
    async close() { await mf.dispose(); fs.rmSync(directory, { recursive: true, force: true }); } };
  } catch (error) {
    await mf.dispose(); fs.rmSync(directory, { recursive: true, force: true }); throw error;
  }
}

module.exports = { createSecurityTestRuntime };
