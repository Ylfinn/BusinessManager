const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRecoveryDocumentStore } = require('../src/recovery-document');
const { normalizeSecurityAnswer, validateSecurityQuestion, validateSecurityAnswer } = require('../src/shared/account-recovery');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-recovery-document-'));
const code = 'BC-ABCDE-FGHJK-LMNPQ-RSTUV';
let timestamp = Date.now(), current = true;
const store = createRecoveryDocumentStore({ getDesktopPath: () => directory, now: () => timestamp });
const issue = (options = {}) => store.issue({ senderId: 1, accountType: 'cloud', username: '测试用户', recoveryCode: code,
  assertCurrent: () => { if (!current) throw Object.assign(new Error('changed'), { code: 'SESSION_CHANGED' }); }, ...options });
try {
  assert.equal(normalizeSecurityAnswer('  ＦＩＲＳＴ   Teacher '), 'first teacher');
  assert.throws(() => validateSecurityQuestion('短'), { code: 'INVALID_SECURITY_QUESTION' });
  assert.throws(() => validateSecurityAnswer(' '), { code: 'INVALID_SECURITY_ANSWER' });
  const token = issue();
  assert.throws(() => store.save(2, token), { code: 'RECOVERY_DOCUMENT_EXPIRED' });
  assert.throws(() => store.save(1, '../forged'), { code: 'RECOVERY_DOCUMENT_EXPIRED' });
  assert.equal(fs.readdirSync(directory).length, 0, 'Unauthorized export cannot create a file.');
  const first = store.save(1, token);
  assert.equal(first.filename, '测试用户云账号恢复码.txt');
  assert.equal(path.dirname(first.path), directory);
  const content = fs.readFileSync(first.path, 'utf8');
  assert(content.startsWith('\ufeff'), 'Windows text documents must preserve Chinese encoding.');
  assert(content.includes('账号：测试用户') && content.includes('恢复码：' + code));
  assert(content.includes('不能用于恢复本地管理员密码'));
  const second = store.save(1, token);
  assert.notEqual(second.path, first.path);
  assert.equal(fs.readFileSync(first.path, 'utf8'), content, 'Repeat saves preserve the previous file.');
  current = false;
  assert.throws(() => store.save(1, token), { code: 'SESSION_CHANGED' });
  current = true;
  const replacement = issue({ recoveryCode: 'BC-ZYXWV-UTSRQ-PNMLK-JHGFE' });
  assert.throws(() => store.save(1, token), { code: 'RECOVERY_DOCUMENT_EXPIRED' });
  store.release(2, replacement);
  assert(store.save(1, replacement).saved, 'Another window cannot revoke the owner token.');
  store.release(1, replacement);
  assert.throws(() => store.save(1, replacement), { code: 'RECOVERY_DOCUMENT_EXPIRED' });
  const local = issue({ accountType: 'local', username: 'admin', recoveryCode: code.replace('BC-', 'BM-') });
  const localFile = store.save(1, local);
  assert.equal(localFile.filename, 'admin本地管理员账号恢复码.txt');
  assert(fs.readFileSync(localFile.path, 'utf8').includes('不能用于恢复云账号密码'));
  const traversal = issue({ username: '../../跨目录:账号' });
  assert.equal(path.dirname(store.save(1, traversal).path), directory, 'Account names cannot select a path.');
  for (const username of ['CON.account', 'AUX.backup', 'COM1.user', 'LPT9.report', 'NUL.txt']) {
    const reserved = issue({ username });
    const saved = store.save(1, reserved);
    assert.equal(saved.filename, '_' + username + '云账号恢复码.txt', 'Windows device names need a safe prefix.');
    assert(fs.readFileSync(saved.path, 'utf8').includes('账号：' + username), 'The document retains the actual account name.');
  }
  timestamp += 31 * 60 * 1000;
  assert.throws(() => store.save(1, traversal), { code: 'RECOVERY_DOCUMENT_EXPIRED' });
  const revoked = issue(); store.releaseSender(1);
  assert.throws(() => store.save(1, revoked), { code: 'RECOVERY_DOCUMENT_EXPIRED' });
  const beforeFailure = fs.readdirSync(directory).sort();
  const failing = createRecoveryDocumentStore({ getDesktopPath: () => directory, fileSystem: {
    ...fs, writeFileSync(descriptor) { fs.writeSync(descriptor, 'partial'); throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }
  } });
  const failingToken = failing.issue({ senderId: 1, accountType: 'cloud', username: '磁盘已满', recoveryCode: code, assertCurrent() {} });
  assert.throws(() => failing.save(1, failingToken), { code: 'RECOVERY_DOCUMENT_SAVE_FAILED' });
  assert.deepEqual(fs.readdirSync(directory).sort(), beforeFailure, 'Failed writes leave no partial file and preserve existing files.');
  assert.equal(fs.readFileSync(first.path, 'utf8'), content);
  const missing = createRecoveryDocumentStore({ getDesktopPath: () => path.join(directory, 'missing') });
  const missingToken = missing.issue({ senderId: 1, accountType: 'local', username: 'admin', recoveryCode: code.replace('BC-', 'BM-'), assertCurrent() {} });
  assert.throws(() => missing.save(1, missingToken), { code: 'RECOVERY_DOCUMENT_SAVE_FAILED' });
  console.log('RECOVERY_DOCUMENT_TEST_PASS');
} finally {
  store.clear();
  fs.rmSync(directory, { recursive: true, force: true });
}
