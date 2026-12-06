const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createSecurityTestRuntime } = require('./fixtures/cloud-security.cjs');
const { createCloudService } = require('../src/cloud-service');

const question = '第一位老师的名字是什么？';
const password = 'Cloud-security-123';
const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('base64url');
const verifier = (text, salt) => crypto.scryptSync(text, Buffer.from(salt, 'base64url'), 32, { N: 16384, r: 8, p: 1 }).toString('base64url');
// Independent expectation: normalized answer + domain-separated scrypt + server HMAC.
const answerVerifier = (text, salt) => crypto.scryptSync(text,
  Buffer.concat([Buffer.from('cloud-security-answer-v1:'), Buffer.from(salt, 'base64url')]), 32, { N: 16384, r: 8, p: 1 }).toString('base64url');
const safeStorage = { isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text), decryptString: bytes => bytes.toString() };

(async () => {
  const legacySalt = crypto.randomBytes(24).toString('base64url');
  const legacyCode = 'BC-ABCDE-FGHJK-LMNPQ-RSTUV';
  const legacyHash = hmac('isolated-security-password-pepper', verifier(password, legacySalt));
  const runtime = await createSecurityTestRuntime(async DB => {
    await DB.prepare("INSERT INTO account (id, username, username_key, auth_salt, password_hash, recovery_hash, status, created_at, updated_at, unlicensed_expires_at) VALUES ('legacy', 'legacy_owner', 'legacy_owner', ?, ?, ?, 'pending', ?, ?, '2099-01-01T00:00:00.000Z')")
      .bind(legacySalt, legacyHash, hmac('isolated-security-recovery-pepper', legacyCode.replace(/-/g, '')), new Date().toISOString(), new Date().toISOString()).run();
  });
  const { DB, bindings } = runtime;
  let requestSequence = 1;
  const request = async (route, body, options = {}) => {
    const response = await fetch(runtime.baseUrl + route, { method: 'POST', headers: {
      'content-type': 'application/json', 'cf-connecting-ip': options.ip || '198.51.100.' + requestSequence++, ...options.headers
    }, body: JSON.stringify(body) });
    return { status: response.status, payload: await response.json() };
  };
  const service = username => createCloudService({ config: runtime.config, safeStorage,
    userDataPath: path.join(runtime.directory, username), appVersion: '1.0.0',
    fetchImpl: (url, options) => fetch(url, { ...options, headers: { ...options.headers, 'cf-connecting-ip': '198.51.100.' + requestSequence++ } }) });
  const register = async username => {
    const client = service(username);
    const registered = await client.register({ username, password, securityQuestion: question, securityAnswer: '  ＦＩＲＳＴ   Teacher  ' });
    return { client, registered };
  };
  const row = id => DB.prepare('SELECT * FROM account WHERE id = ?').bind(id).first();
  const rawRecovery = (username, challenge, answer = 'first teacher') => {
    const salt = crypto.randomBytes(24).toString('base64url');
    return { username, method: 'security-answer', challengeId: challenge.challengeId,
      securityAnswerVerifier: answerVerifier(answer, challenge.authSalt), authSalt: salt, authKdf: 'scrypt-v1', passwordVerifier: verifier('Recovered-test-123', salt) };
  };
  try {
    assert.equal((await row('legacy')).password_hash, legacyHash, 'Migration must preserve existing passwords.');
    const legacy = service('legacy-client');
    assert.equal((await legacy.login({ username: 'legacy_owner', password })).account.securityQuestionConfigured, false);
    assert.equal((await legacy.recoveryChallenge({ username: 'legacy_owner' })).configured, false);
    await DB.prepare("INSERT INTO dashboard_mfa_factor (account_id, secret_ciphertext, enabled, created_at, updated_at) VALUES ('legacy', 'legacy-mfa-evidence', 1, ?, ?)")
      .bind(new Date().toISOString(), new Date().toISOString()).run();
    await legacy.recover({ username: 'legacy_owner', recoveryCode: legacyCode, newPassword: 'Legacy-recovered-123' });
    assert.equal(await DB.prepare("SELECT * FROM dashboard_mfa_factor WHERE account_id = 'legacy'").first(), null, 'Existing recovery codes keep their original MFA recovery authority.');
    await legacy.login({ username: 'legacy_owner', password: 'Legacy-recovered-123' });

    const missing = await request('/v1/accounts/register-challenge', { username: 'missing_security' });
    assert.equal(missing.payload.securityQuestionRequired, true);
    const missingResult = await request('/v1/accounts/register', { username: 'missing_security', challengeId: missing.payload.challengeId,
      authSalt: missing.payload.authSalt, passwordVerifier: verifier(password, missing.payload.authSalt) });
    assert.equal(missingResult.status, 400);
    assert.equal((await DB.prepare("SELECT COUNT(*) AS count FROM account WHERE username_key = 'missing_security'").first()).count, 0);

    const { client, registered } = await register('security_owner');
    const original = await row(registered.account.id);
    assert.equal(original.security_question, question);
    assert.equal(original.security_answer_hash, hmac(bindings.RECOVERY_PEPPER, 'cloud-security-answer-v1:' + answerVerifier('first teacher', original.security_salt)));
    assert(!JSON.stringify(original).includes('first teacher'));
    assert(!JSON.stringify(registered).includes('security_answer_hash'));
    assert(!fs.readFileSync(path.join(runtime.directory, 'security_owner', 'cloud-auth.secure.json'), 'utf8').includes(registered.recoveryCode));
    const beforeWrong = JSON.stringify(await row(original.id));
    await assert.rejects(() => client.recover({ username: 'security_owner', method: 'security-answer', securityQuestion: question,
      securityAnswer: 'wrong teacher', newPassword: 'Recovered-owner-123' }), { code: 'RECOVERY_FAILED' });
    assert.equal(JSON.stringify(await row(original.id)), beforeWrong, 'Wrong answers cannot modify account credentials.');
    await DB.prepare('INSERT INTO dashboard_mfa_factor (account_id, secret_ciphertext, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)')
      .bind(original.id, 'isolated-mfa-evidence', original.created_at, original.created_at).run();
    const recovered = await client.recover({ username: 'security_owner', method: 'security-answer', securityQuestion: question,
      securityAnswer: 'FIRST Teacher', newPassword: 'Recovered-owner-123' });
    assert.notEqual(recovered.recoveryCode, registered.recoveryCode);
    assert.equal((await row(original.id)).security_salt, original.security_salt, 'Password recovery must preserve the independent answer salt.');
    assert.notEqual((await row(original.id)).auth_salt, original.auth_salt);
    assert(await DB.prepare('SELECT * FROM dashboard_mfa_factor WHERE account_id = ?').bind(original.id).first(), 'An answer cannot remove Dashboard MFA.');
    const oldSession = await request('/v1/accounts/change-password', {}, { headers: { authorization: 'Bearer ' + registered.session.accessToken } });
    assert.equal(oldSession.payload.error.code, 'SESSION_EXPIRED');
    await client.login({ username: 'security_owner', password: 'Recovered-owner-123' });
    await assert.rejects(() => client.login({ username: 'security_owner', password }), { code: 'LOGIN_FAILED' });
    await assert.rejects(() => client.recover({ username: 'security_owner', recoveryCode: registered.recoveryCode, newPassword: password }), { code: 'RECOVERY_FAILED' });
    const codeRecovered = await client.recover({ username: 'security_owner', recoveryCode: recovered.recoveryCode, newPassword: 'Code-recovered-123' });
    assert(await DB.prepare('SELECT * FROM dashboard_mfa_factor WHERE account_id = ?').bind(original.id).first(), 'An answer-issued recovery code cannot remove MFA in a second step.');
    assert.equal((await row(original.id)).recovery_mfa_reset_allowed, 0);
    const escalationSalt = crypto.randomBytes(24).toString('base64url');
    const escalation = await request('/v1/accounts/recover', { username: 'security_owner', method: 'recovery-code',
      recoveryCode: codeRecovered.recoveryCode, authSalt: escalationSalt, passwordVerifier: verifier('Next-recovered-123', escalationSalt),
      recoveryMfaResetAllowed: true });
    assert.equal(escalation.status, 200);
    assert.equal((await row(original.id)).recovery_mfa_reset_allowed, 0, 'The client cannot raise a recovery code authority.');
    assert(await DB.prepare('SELECT * FROM dashboard_mfa_factor WHERE account_id = ?').bind(original.id).first(), 'MFA protection survives repeated code rotations.');

    const parallel = await register('parallel_owner');
    const challenge = (await request('/v1/accounts/recovery-challenge', { username: 'parallel_owner' })).payload;
    const body = rawRecovery('parallel_owner', challenge);
    const race = await Promise.all([request('/v1/accounts/recover', body), request('/v1/accounts/recover', body)]);
    assert.equal(race.filter(result => result.status === 200).length, 1, 'One challenge permits one recovery only.');
    assert.equal((await DB.prepare('SELECT COUNT(*) AS count FROM cloud_session WHERE account_id = ? AND revoked_at IS NULL').bind(parallel.registered.account.id).first()).count, 1);
    assert.equal((await DB.prepare("SELECT COUNT(*) AS count FROM dashboard_access_audit WHERE account_id = ? AND action = 'account-recovery'").bind(parallel.registered.account.id).first()).count, 1);

    const limited = await register('limited_owner');
    const limitedBefore = JSON.stringify(await row(limited.registered.account.id));
    for (let index = 0; index < 6; index += 1) {
      const challenge = (await request('/v1/accounts/recovery-challenge', { username: 'limited_owner' })).payload;
      const failed = await request('/v1/accounts/recover', rawRecovery('limited_owner', challenge, 'wrong answer'), { ip: '203.0.113.' + (index + 1) });
      assert.equal(failed.status, index < 5 ? 401 : 429, 'Changing IP must not bypass the account attempt limit.');
    }
    assert.equal(JSON.stringify(await row(limited.registered.account.id)), limitedBefore);

    const rollback = await register('rollback_owner');
    const rollbackBefore = JSON.stringify(await row(rollback.registered.account.id));
    await DB.prepare("CREATE TRIGGER reject_test_recovery BEFORE INSERT ON dashboard_access_audit WHEN NEW.action = 'account-recovery' AND NEW.account_id = '" + rollback.registered.account.id + "' BEGIN SELECT RAISE(ABORT, 'isolated failure'); END").run();
    await assert.rejects(() => rollback.client.recover({ username: 'rollback_owner', method: 'security-answer', securityAnswer: 'first teacher', newPassword: 'Rollback-test-123' }));
    assert.equal(JSON.stringify(await row(rollback.registered.account.id)), rollbackBefore, 'An audit failure rolls back credentials and sessions.');
    assert.equal((await DB.prepare('SELECT COUNT(*) AS count FROM cloud_session WHERE account_id = ? AND revoked_at IS NULL').bind(rollback.registered.account.id).first()).count, 1);
    await DB.prepare('DROP TRIGGER reject_test_recovery').run();

    const resettable = await register('reset_owner');
    const staleChallenge = (await request('/v1/accounts/recovery-challenge', { username: 'reset_owner' })).payload;
    const reset = await request('/v1/seller/accounts/' + resettable.registered.account.id + '/credentials/reset', { reason: 'isolated credential recovery check' },
      { headers: { 'x-seller-test-token': bindings.SELLER_TEST_TOKEN } });
    assert.equal(reset.status, 201);
    assert.equal((await row(resettable.registered.account.id)).security_answer_hash, null, 'Seller reset invalidates the previous security answer.');
    assert.equal((await row(resettable.registered.account.id)).recovery_mfa_reset_allowed, 1, 'A verified seller reset issues a full recovery credential.');
    const stale = await request('/v1/accounts/recover', rawRecovery('reset_owner', staleChallenge));
    assert.notEqual(stale.status, 200);
    await resettable.client.login({ username: 'reset_owner', password: reset.payload.temporaryPassword });
    assert.equal(resettable.client.status().active, false, 'Temporary credentials cannot open local business access.');
    assert.equal(resettable.client.status().account.mustChangePassword, true);
    await DB.prepare("UPDATE account SET credential_reset_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(resettable.registered.account.id).run();
    await assert.rejects(() => resettable.client.changePassword('Expired-temp-123'), { code: 'CREDENTIAL_RESET_EXPIRED' });
    await DB.prepare("UPDATE account SET credential_reset_expires_at = '2099-01-01T00:00:00.000Z' WHERE id = ?").bind(resettable.registered.account.id).run();
    await resettable.client.changePassword('Changed-owner-123', { securityQuestion: '新的密保问题是什么？', securityAnswer: 'new answer' });
    assert.equal((await resettable.client.recoveryChallenge({ username: 'reset_owner' })).question, '新的密保问题是什么？');
    await resettable.client.recover({ username: 'reset_owner', method: 'security-answer', securityAnswer: 'new answer', newPassword: 'Recovered-new-123' });
    await resettable.client.login({ username: 'reset_owner', password: 'Recovered-new-123' });

    const unsupported = service('old-server');
    let calls = 0;
    unsupported.fetch = async () => { calls += 1; return new Response(JSON.stringify({ authSalt: legacySalt }), { headers: { 'content-type': 'application/json' } }); };
    await assert.rejects(() => unsupported.register({ username: 'old_server_user', password, securityQuestion: question, securityAnswer: 'first teacher' }), { code: 'CLOUD_SECURITY_UNAVAILABLE' });
    assert.equal(calls, 1, 'A server lacking security setup capability must never receive a registration write.');
    console.log('CLOUD_SECURITY_TEST_PASS');
  } finally { await runtime.close(); }
})().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
