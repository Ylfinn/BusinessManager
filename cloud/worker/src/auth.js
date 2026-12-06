import {
  ApiError,
  addMs,
  accountSession,
  base64UrlDecode,
  base64UrlEncode,
  constantTimeEqual,
  createSessionMaterial,
  formatRecoveryCode,
  hmacSha256,
  json,
  normalizeRecoveryCode,
  normalizeUsername,
  nowIso,
  parseJson,
  randomToken,
  randomBytes,
  rateLimit,
  requestIp,
  sessionInsertStatement
} from "./core.js";
import accountRecovery from "../../../src/shared/account-recovery.js";

function securityFields(body) {
  let question;
  try { question = accountRecovery.validateSecurityQuestion(body.securityQuestion); }
  catch (_) { throw new ApiError('INVALID_SECURITY_QUESTION', '请设置 4-80 字的云账号密保问题；旧客户端请先更新软件。', 400); }
  const verifier = body.securityAnswerVerifier;
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(verifier)) {
    throw new ApiError('INVALID_SECURITY_ANSWER', '请填写云账号密保答案；旧客户端请先更新软件。', 400);
  }
  return { question, verifier };
}

function securityStatus(account = {}) {
  return { securityQuestionSupported: true, securityQuestionConfigured: Boolean(account.security_question && account.security_answer_hash && account.security_salt) };
}

function securityAnswerHash(env, verifier) {
  return hmacSha256(env.RECOVERY_PEPPER, 'cloud-security-answer-v1:' + verifier);
}

function validUsername(value) {
  const username = String(value || "").normalize("NFKC").trim().replace(/\s+/g, " ");
  const key = normalizeUsername(username);
  if (username.length < 3 || username.length > 40 || !/^[\p{L}\p{N}_.@+-]+$/u.test(username)) {
    throw new ApiError("USERNAME_INVALID", "用户名需要 3 至 40 个字符，只能包含字母、数字和 ._@+-。", 400);
  }
  return { username, key };
}

function validVerifier(value) {
  const verifier = String(value || "").trim();
  if (!/^[A-Za-z0-9_-]{40,128}$/.test(verifier)) throw new ApiError("PASSWORD_VERIFIER_INVALID", "密码校验数据无效。", 400);
  return verifier;
}

export async function derivePbkdf2Verifier(secret, salt) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(secret || "")),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    salt: base64UrlDecode(String(salt || "")),
    iterations: 120000,
    hash: "SHA-256"
  }, key, 256);
  return base64UrlEncode(new Uint8Array(bits));
}

export function formatTemporaryPassword() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = randomBytes(18);
  let value = "A2";
  for (let index = 0; index < 16; index += 1) value += alphabet[bytes[index] % alphabet.length];
  return value;
}

async function createChallenge(request, env, kind) {
  const body = await parseJson(request, 16 * 1024);
  const identity = validUsername(body.username);
  await rateLimit(env, `auth-challenge:${requestIp(request)}:${identity.key}`, 10, 60);
  const account = await env.DB.prepare("SELECT id, auth_salt, auth_kdf, status, must_change_password, credential_reset_expires_at FROM account WHERE username_key = ?").bind(identity.key).first();
  if (kind === "register" && account) throw new ApiError("USERNAME_EXISTS", "该云账号用户名已存在。", 409);
  const authSalt = kind === "register" ? randomToken(24) : (account?.auth_salt || randomToken(24));
  const id = crypto.randomUUID();
  const createdAt = nowIso();
  await env.DB.prepare(`INSERT INTO auth_challenge
    (id, username_key, kind, auth_salt, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(id, identity.key, kind, authSalt, addMs(createdAt, 5 * 60 * 1000), createdAt).run();
  return json({ ok: true, challengeId: id, username: identity.username, authSalt,
    authKdf: String(account?.auth_kdf || "scrypt-v1"),
    ...(kind === 'register' ? { securityQuestionRequired: true, securityAnswerKdf: 'scrypt-v1' } : {}),
    expiresAt: addMs(createdAt, 5 * 60 * 1000) });
}

async function createRecoveryChallenge(request, env) {
  const body = await parseJson(request, 16 * 1024);
  const identity = validUsername(body.username);
  await rateLimit(env, 'recovery-challenge:' + requestIp(request) + ':' + identity.key, 10, 60);
  const account = await env.DB.prepare('SELECT id, status, security_question, security_answer_hash, security_salt, auth_revision FROM account WHERE username_key = ?')
    .bind(identity.key).first();
  if (!account || account.status === 'deleted' || !securityStatus(account).securityQuestionConfigured) {
    return json({ ok: true, configured: false, message: '该账号尚未配置可用的云密保，请使用云恢复码或联系服务方。' });
  }
  const id = crypto.randomUUID(), createdAt = nowIso(), expiresAt = addMs(createdAt, 5 * 60 * 1000);
  await env.DB.prepare("INSERT INTO auth_challenge (id, username_key, kind, auth_salt, auth_revision, expires_at, created_at) VALUES (?, ?, 'recover', ?, ?, ?, ?)")
    .bind(id, identity.key, account.security_salt, String(account.auth_revision || ''), expiresAt, createdAt).run();
  return json({ ok: true, configured: true, question: account.security_question, challengeId: id,
    authSalt: account.security_salt, securityAnswerKdf: 'scrypt-v1', expiresAt });
}

async function consumeChallenge(env, challengeId, usernameKey, kind) {
  const id = String(challengeId || "").trim();
  const challenge = await env.DB.prepare(`SELECT * FROM auth_challenge
    WHERE id = ? AND username_key = ? AND kind = ? AND consumed_at IS NULL`)
    .bind(id, usernameKey, kind).first();
  if (!challenge || new Date(challenge.expires_at).getTime() <= Date.now()) throw new ApiError("AUTH_CHALLENGE_EXPIRED", "验证请求已过期，请重试。", 409);
  const result = await env.DB.prepare("UPDATE auth_challenge SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL")
    .bind(nowIso(), id).run();
  if (Number(result.meta?.changes || 0) !== 1) throw new ApiError("AUTH_CHALLENGE_USED", "验证请求已使用，请重试。", 409);
  return challenge;
}

function passwordSessionStatement(env, material, verifiedAt = material.createdAt) {
  return env.DB.prepare(`INSERT INTO dashboard_password_session
    (session_id, account_id, verified_at, updated_at)
    SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM cloud_session WHERE id = ? AND account_id = ?)
    ON CONFLICT(session_id) DO UPDATE SET verified_at = excluded.verified_at, updated_at = excluded.updated_at`)
    .bind(material.id, material.accountId, verifiedAt, material.createdAt, material.id, material.accountId);
}

function maskedIp(request) {
  const ip = requestIp(request);
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return `${ip.split(".").slice(0, 3).join(".")}.0/24`;
  if (ip.includes(":")) return `${ip.split(":").filter(Boolean).slice(0, 3).join(":")}::/48`;
  return "";
}

async function register(request, env) {
  const body = await parseJson(request, 32 * 1024);
  const identity = validUsername(body.username);
  const verifier = validVerifier(body.passwordVerifier);
  const security = securityFields(body);
  if (String(body.authKdf || "scrypt-v1") !== "scrypt-v1") throw new ApiError("AUTH_KDF_INVALID", "注册密码算法无效。", 400);
  await rateLimit(env, `register:${requestIp(request)}:${identity.key}`, 5, 60 * 60);
  const challenge = await consumeChallenge(env, body.challengeId, identity.key, "register");
  if (!constantTimeEqual(challenge.auth_salt, body.authSalt)) throw new ApiError("AUTH_CHALLENGE_INVALID", "验证请求无效。", 409);
  const duplicate = await env.DB.prepare("SELECT id FROM account WHERE username_key = ?").bind(identity.key).first();
  if (duplicate) throw new ApiError("USERNAME_EXISTS", "该云账号用户名已存在。", 409);
  const accountId = crypto.randomUUID();
  const recoveryCode = formatRecoveryCode();
  const createdAt = nowIso();
  const passwordHash = await hmacSha256(env.PASSWORD_PEPPER, verifier);
  const recoveryHash = await hmacSha256(env.RECOVERY_PEPPER, normalizeRecoveryCode(recoveryCode));
  const answerHash = await securityAnswerHash(env, security.verifier);
  const session = await createSessionMaterial(env, accountId);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO account
      (id, username, username_key, auth_salt, password_hash, recovery_hash, status, created_at, updated_at, unlicensed_expires_at,
       security_question, security_answer_hash, security_salt)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`).bind(
      accountId, identity.username, identity.key, challenge.auth_salt, passwordHash, recoveryHash,
      createdAt, createdAt, addMs(createdAt, 7 * 24 * 60 * 60 * 1000), security.question, answerHash, challenge.auth_salt
    ),
    sessionInsertStatement(env, session),
    passwordSessionStatement(env, session)
  ]);
  return json({ ok: true, account: { id: accountId, username: identity.username, status: "pending", securityQuestionSupported: true, securityQuestionConfigured: true }, recoveryCode, session: session.session }, 201);
}

async function login(request, env) {
  const body = await parseJson(request, 32 * 1024);
  const identity = validUsername(body.username);
  const verifier = validVerifier(body.passwordVerifier);
  await rateLimit(env, `login:${requestIp(request)}:${identity.key}`, 10, 15 * 60);
  const challenge = await consumeChallenge(env, body.challengeId, identity.key, "login");
  const account = await env.DB.prepare("SELECT * FROM account WHERE username_key = ?").bind(identity.key).first();
  if (String(body.authKdf || "scrypt-v1") !== String(account?.auth_kdf || "scrypt-v1")) throw new ApiError("AUTH_KDF_INVALID", "登录密码算法无效，请重新登录。", 400);
  const expected = await hmacSha256(env.PASSWORD_PEPPER, verifier);
  const valid = account && constantTimeEqual(expected, account.password_hash);
  if (!valid || ["suspended", "deleted"].includes(account?.status)) throw new ApiError("LOGIN_FAILED", "云账号用户名或密码不正确。", 401);
  if (account.must_change_password && account.credential_reset_expires_at
    && new Date(account.credential_reset_expires_at).getTime() <= Date.now()) {
    throw new ApiError("CREDENTIAL_RESET_EXPIRED", "临时登录密码已过期，请联系服务方重新生成。", 401);
  }
  const updatedAt = nowIso();
  const authRevision = crypto.randomUUID();
  const session = await createSessionMaterial(env, account.id);
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE account SET updated_at = ?, auth_revision = ?
      WHERE id = ? AND password_hash = ? AND status NOT IN ('suspended', 'deleted')`).bind(updatedAt, authRevision, account.id, expected),
    sessionInsertStatement(env, session, "EXISTS (SELECT 1 FROM account WHERE id = ? AND auth_revision = ?)", [account.id, authRevision]),
    passwordSessionStatement(env, session)
  ]);
  if (Number(results[0].meta?.changes || 0) !== 1 || Number(results[1].meta?.changes || 0) !== 1) {
    throw new ApiError("LOGIN_FAILED", "云账号用户名或密码不正确。", 401);
  }
  return json({ ok: true, account: { id: account.id, username: account.username, status: account.status,
    ...securityStatus(account),
    mustChangePassword: Boolean(account.must_change_password), credentialResetExpiresAt: account.credential_reset_expires_at || null }, session: session.session });
}

async function recover(request, env) {
  const body = await parseJson(request, 32 * 1024);
  const identity = validUsername(body.username);
  const verifier = validVerifier(body.passwordVerifier);
  const method = String(body.method || 'recovery-code');
  if (!['recovery-code', 'security-answer'].includes(method)) throw new ApiError('RECOVERY_METHOD_INVALID', '请选择密码恢复方式。', 400);
  await rateLimit(env, `recover:${requestIp(request)}:${identity.key}`, 5, 15 * 60);
  // A low-entropy answer must not gain more guesses by changing IP addresses.
  if (method === 'security-answer') await rateLimit(env, 'security-recover-account:' + identity.key, 5, 15 * 60);
  const account = await env.DB.prepare("SELECT * FROM account WHERE username_key = ?").bind(identity.key).first();
  let suppliedHash;
  const credentialColumn = method === 'security-answer' ? 'security_answer_hash' : 'recovery_hash';
  const failure = () => new ApiError('RECOVERY_FAILED', method === 'security-answer' ? '密保答案不正确或验证已失效。' : '云账号恢复码无效。', 401);
  if (method === 'security-answer') {
    const challenge = await consumeChallenge(env, body.challengeId, identity.key, 'recover');
    const answerVerifier = body.securityAnswerVerifier;
    if (typeof answerVerifier !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(answerVerifier)) throw failure();
    if (!account || !securityStatus(account).securityQuestionConfigured
        || challenge.auth_revision !== String(account.auth_revision || '') || challenge.auth_salt !== account.security_salt) throw failure();
    suppliedHash = await securityAnswerHash(env, answerVerifier);
  } else {
    const recoveryCode = normalizeRecoveryCode(body.recoveryCode);
    if (!recoveryCode) throw new ApiError('RECOVERY_CODE_INVALID', '请输入有效的云账号恢复码。', 400);
    suppliedHash = await hmacSha256(env.RECOVERY_PEPPER, recoveryCode);
  }
  if (!account || !constantTimeEqual(suppliedHash, account[credentialColumn]) || account.status === 'deleted') throw failure();
  const canResetMfa = method === 'recovery-code' && Number(account.recovery_mfa_reset_allowed) === 1;
  const authSalt = String(body.authSalt || "").trim();
  if (!/^[A-Za-z0-9_-]{24,128}$/.test(authSalt)) throw new ApiError("AUTH_SALT_INVALID", "密码恢复参数无效。", 400);
  const nextRecoveryCode = formatRecoveryCode();
  if (String(body.authKdf || "scrypt-v1") !== "scrypt-v1") throw new ApiError("AUTH_KDF_INVALID", "密码恢复算法无效。", 400);
  const passwordHash = await hmacSha256(env.PASSWORD_PEPPER, verifier);
  const recoveryHash = await hmacSha256(env.RECOVERY_PEPPER, normalizeRecoveryCode(nextRecoveryCode));
  const updatedAt = nowIso();
  const authRevision = crypto.randomUUID();
  const session = await createSessionMaterial(env, account.id);
  const revokedAt = nowIso();
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE account SET auth_salt = ?, password_hash = ?, recovery_hash = ?, auth_kdf = 'scrypt-v1',
        must_change_password = 0, credential_reset_expires_at = NULL, updated_at = ?, auth_revision = ?, recovery_mfa_reset_allowed = ?
      WHERE id = ? AND ${credentialColumn} = ? AND auth_revision = ? AND status <> 'deleted'`)
      .bind(authSalt, passwordHash, recoveryHash, updatedAt, authRevision, canResetMfa ? 1 : 0, account.id, suppliedHash, String(account.auth_revision || '')),
    env.DB.prepare(`UPDATE cloud_session SET revoked_at = ?, updated_at = ?
      WHERE account_id = ? AND revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM account WHERE id = ? AND recovery_hash = ? AND auth_revision = ?)`)
      .bind(revokedAt, revokedAt, account.id, account.id, recoveryHash, authRevision),
    // Preserve issuance authority across rotations: answer -> code -> code cannot bypass MFA.
    env.DB.prepare(`DELETE FROM dashboard_mfa_factor WHERE account_id = ? AND ? = 1
      AND EXISTS (SELECT 1 FROM account WHERE id = ? AND recovery_hash = ? AND auth_revision = ?)`)
      .bind(account.id, canResetMfa ? 1 : 0, account.id, recoveryHash, authRevision),
    env.DB.prepare(`DELETE FROM dashboard_mfa_session WHERE account_id = ? AND ? = 1
      AND EXISTS (SELECT 1 FROM account WHERE id = ? AND recovery_hash = ? AND auth_revision = ?)`)
      .bind(account.id, canResetMfa ? 1 : 0, account.id, recoveryHash, authRevision),
    sessionInsertStatement(env, session,
      "EXISTS (SELECT 1 FROM account WHERE id = ? AND recovery_hash = ? AND auth_revision = ?)",
      [account.id, recoveryHash, authRevision]),
    passwordSessionStatement(env, session),
    env.DB.prepare(`INSERT INTO dashboard_access_audit
      (id, account_id, action, device_label, ip, detail_json, created_at, session_id)
      SELECT ?, ?, 'account-recovery', ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM cloud_session WHERE id = ? AND account_id = ?)`)
      .bind(crypto.randomUUID(), account.id, String(request.headers.get("user-agent") || "浏览器").slice(0, 120), maskedIp(request),
        JSON.stringify({ method, mfaReset: canResetMfa }), updatedAt, session.id, session.id, account.id)
  ]);
  if (Number(results[0].meta?.changes || 0) !== 1 || Number(results[4].meta?.changes || 0) !== 1) {
    throw failure();
  }
  return json({ ok: true, account: { id: account.id, username: account.username, status: account.status,
    ...securityStatus(account),
    mustChangePassword: false, credentialResetExpiresAt: null }, recoveryCode: nextRecoveryCode, session: session.session });
}

async function changePassword(request, env) {
  const sessionAccount = await accountSession(request, env, { allowPasswordChangeRequired: true });
  if (!sessionAccount.must_change_password) throw new ApiError("PASSWORD_CHANGE_NOT_REQUIRED", "当前账号不处于强制改密状态。", 409);
  if (sessionAccount.credential_reset_expires_at && new Date(sessionAccount.credential_reset_expires_at).getTime() <= Date.now()) {
    throw new ApiError('CREDENTIAL_RESET_EXPIRED', '临时登录密码已过期，请联系服务方重新生成。', 401);
  }
  const body = await parseJson(request, 32 * 1024);
  const verifier = validVerifier(body.passwordVerifier);
  const authSalt = String(body.authSalt || "").trim();
  if (!/^[A-Za-z0-9_-]{24,128}$/.test(authSalt)) throw new ApiError("AUTH_SALT_INVALID", "密码更新参数无效。", 400);
  const authKdf = String(body.authKdf || "scrypt-v1");
  if (authKdf !== "scrypt-v1") throw new ApiError("AUTH_KDF_INVALID", "密码更新算法无效。", 400);
  const passwordHash = await hmacSha256(env.PASSWORD_PEPPER, verifier);
  const security = body.securityQuestion !== undefined || body.securityAnswerVerifier !== undefined ? securityFields(body) : null;
  const answerHash = security ? await securityAnswerHash(env, security.verifier) : null;
  const updatedAt = nowIso();
  const authRevision = randomToken(24);
  const session = await createSessionMaterial(env, sessionAccount.account_id);
  const expectedAuthRevision = String(sessionAccount.auth_revision || "");
  const accountId = sessionAccount.account_id;
  const currentSessionId = sessionAccount.session_id;
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE account SET auth_salt = ?, password_hash = ?, auth_kdf = 'scrypt-v1',
        must_change_password = 0, credential_reset_expires_at = NULL, updated_at = ?, auth_revision = ?,
        security_question = COALESCE(?, security_question), security_answer_hash = COALESCE(?, security_answer_hash),
        security_salt = CASE WHEN ? IS NOT NULL THEN ? ELSE security_salt END
      WHERE id = ? AND auth_revision = ? AND must_change_password = 1
        AND status NOT IN ('deleted', 'suspended')
        AND EXISTS (SELECT 1 FROM cloud_session
          WHERE id = ? AND account_id = ? AND revoked_at IS NULL)`)
      .bind(authSalt, passwordHash, updatedAt, authRevision, security?.question || null, answerHash, answerHash, authSalt, accountId, expectedAuthRevision,
        currentSessionId, accountId),
    env.DB.prepare(`UPDATE cloud_session SET revoked_at = ?, updated_at = ?
      WHERE account_id = ? AND revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM account
          WHERE id = ? AND auth_revision = ? AND must_change_password = 0)`)
      .bind(updatedAt, updatedAt, accountId, accountId, authRevision),
    sessionInsertStatement(env, session,
      `EXISTS (SELECT 1 FROM account WHERE id = ? AND auth_revision = ? AND must_change_password = 0)
        AND EXISTS (SELECT 1 FROM cloud_session
          WHERE id = ? AND account_id = ? AND revoked_at = ?)`,
      [accountId, authRevision, currentSessionId, accountId, updatedAt]),
    passwordSessionStatement(env, session)
  ]);
  if (Number(results[0].meta?.changes || 0) !== 1 || Number(results[1].meta?.changes || 0) < 1
    || Number(results[2].meta?.changes || 0) !== 1 || Number(results[3].meta?.changes || 0) !== 1) {
    throw new ApiError("PASSWORD_CHANGE_FAILED", "密码更新失败，请重新登录后重试。", 409);
  }
  return json({ ok: true, account: { id: sessionAccount.account_id, username: sessionAccount.username,
    securityQuestionSupported: true, securityQuestionConfigured: Boolean(security || sessionAccount.security_question_configured),
    status: sessionAccount.account_status, mustChangePassword: false, credentialResetExpiresAt: null }, session: session.session });
}

async function refresh(request, env) {
  const body = await parseJson(request, 16 * 1024);
  const token = String(body.refreshToken || "").trim();
  if (!token) throw new ApiError("REFRESH_TOKEN_REQUIRED", "缺少云账号刷新凭证。", 401);
  const hash = await hmacSha256(env.AUTH_TOKEN_PEPPER, token);
  const existing = await env.DB.prepare(`SELECT s.*, a.status AS account_status, a.must_change_password, a.credential_reset_expires_at FROM cloud_session s
    JOIN account a ON a.id = s.account_id WHERE s.refresh_hash = ? AND s.revoked_at IS NULL`).bind(hash).first();
  if (!existing || ["deleted", "suspended"].includes(existing.account_status)
    || new Date(existing.refresh_expires_at).getTime() <= Date.now()) {
    throw new ApiError("REFRESH_TOKEN_EXPIRED", "云账号登录已过期，请重新登录。", 401);
  }
  if (existing.must_change_password) throw new ApiError("PASSWORD_CHANGE_REQUIRED", "请先在桌面软件完成临时密码修改。", 403,
    { credentialResetExpiresAt: existing.credential_reset_expires_at || null });
  const now = nowIso();
  const rotationMark = crypto.randomUUID();
  const session = await createSessionMaterial(env, existing.account_id, { familyId: existing.family_id || existing.id });
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE cloud_session SET revoked_at = ?, updated_at = ?, rotation_id = ?
      WHERE id = ? AND revoked_at IS NULL`).bind(now, now, rotationMark, existing.id),
    sessionInsertStatement(env, session,
      "EXISTS (SELECT 1 FROM cloud_session WHERE id = ? AND revoked_at = ? AND rotation_id = ?)",
      [existing.id, now, rotationMark]),
    env.DB.prepare(`INSERT INTO dashboard_mfa_session (session_id, account_id, verified_at)
      SELECT ?, account_id, verified_at FROM dashboard_mfa_session
      WHERE session_id = ? AND account_id = ?
        AND EXISTS (SELECT 1 FROM cloud_session WHERE id = ? AND account_id = ?)
      ON CONFLICT(session_id) DO UPDATE SET verified_at = excluded.verified_at`)
      .bind(session.id, existing.id, existing.account_id, session.id, existing.account_id),
    env.DB.prepare(`INSERT INTO dashboard_password_session (session_id, account_id, verified_at, updated_at)
      SELECT ?, account_id, verified_at, ? FROM dashboard_password_session
      WHERE session_id = ? AND account_id = ?
        AND EXISTS (SELECT 1 FROM cloud_session WHERE id = ? AND account_id = ?)
      ON CONFLICT(session_id) DO UPDATE SET verified_at = excluded.verified_at, updated_at = excluded.updated_at`)
      .bind(session.id, session.createdAt, existing.id, existing.account_id, session.id, existing.account_id)
  ]);
  if (Number(results[0].meta?.changes || 0) !== 1 || Number(results[1].meta?.changes || 0) !== 1) {
    throw new ApiError("REFRESH_TOKEN_EXPIRED", "云账号登录已过期，请重新登录。", 401);
  }
  return json({ ok: true, session: session.session });
}

export async function dashboardReauth(request, env) {
  const session = await accountSession(request, env);
  await rateLimit(env, `dashboard-reauth:${session.account_id}:${requestIp(request)}`, 10, 15 * 60);
  await rateLimit(env, `dashboard-reauth-account:${session.account_id}`, 30, 60 * 60);
  const body = await parseJson(request, 32 * 1024);
  const verifier = validVerifier(body.passwordVerifier);
  const authSalt = String(body.authSalt || "").trim();
  if (!/^[A-Za-z0-9_-]{24,128}$/.test(authSalt)) throw new ApiError("AUTH_SALT_INVALID", "密码验证参数无效。", 400);
  const identity = validUsername(session.username);
  const challenge = await consumeChallenge(env, body.challengeId, identity.key, "login");
  if (!constantTimeEqual(challenge.auth_salt, authSalt)) throw new ApiError("AUTH_CHALLENGE_INVALID", "验证请求无效。", 409);
  const account = await env.DB.prepare("SELECT password_hash, auth_kdf, status FROM account WHERE id = ? AND username_key = ?")
    .bind(session.account_id, identity.key).first();
  if (String(body.authKdf || "scrypt-v1") !== String(account?.auth_kdf || "scrypt-v1")) throw new ApiError("AUTH_KDF_INVALID", "密码验证算法无效，请重试。", 400);
  const expected = await hmacSha256(env.PASSWORD_PEPPER, verifier);
  if (!account || account.status !== "active" && account.status !== "pending" || !constantTimeEqual(expected, account.password_hash)) {
    throw new ApiError("REAUTH_FAILED", "密码验证失败，请重试。", 401);
  }
  const verifiedAt = nowIso();
  await env.DB.prepare(`INSERT INTO dashboard_password_session
    (session_id, account_id, verified_at, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET verified_at = excluded.verified_at, updated_at = excluded.updated_at`)
    .bind(session.session_id, session.account_id, verifiedAt, verifiedAt).run();
  return json({ ok: true, verifiedAt });
}

export async function handleAuth(request, env, pathname) {
  if (request.method !== "POST") return null;
  const routes = {
    "/v1/accounts/register-challenge": { limit: 60, window: 60, handler: () => createChallenge(request, env, "register") },
    "/v1/accounts/login-challenge": { limit: 60, window: 60, handler: () => createChallenge(request, env, "login") },
    "/v1/accounts/recovery-challenge": { limit: 60, window: 60, handler: () => createRecoveryChallenge(request, env) },
    "/v1/accounts/register": { limit: 20, window: 60 * 60, handler: () => register(request, env) },
    "/v1/accounts/login": { limit: 60, window: 15 * 60, handler: () => login(request, env) },
    "/v1/accounts/recover": { limit: 20, window: 15 * 60, handler: () => recover(request, env) },
    "/v1/accounts/change-password": { limit: 20, window: 15 * 60, handler: () => changePassword(request, env) },
    "/v1/sessions/refresh": { limit: 120, window: 15 * 60, handler: () => refresh(request, env) }
  };
  const route = routes[pathname];
  if (!route) return null;
  await rateLimit(env, `auth-route:${pathname}:${requestIp(request) || "unknown"}`, route.limit, route.window);
  return route.handler();
}
