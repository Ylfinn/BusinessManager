'use strict';
// Deliberately narrow protocol: this helper may only inspect a fixed existing
// copy, never execute a supplied query or modify a live business database.
process.once('message', message => {
  let db, response;
  try {
    if (message?.type !== 'verify' || typeof message.file !== 'string' || !require('node:path').isAbsolute(message.file)) throw Object.assign(new Error('数据库副本校验参数无效。'), { code: 'BACKUP_INTEGRITY_PROTOCOL' });
    const native = require('./backup-native');
    db = native.openNativeDatabase(message.file, { readonly: true });
    process.send({ type: 'started' });
    const quickCheck = native.scalar(db, 'PRAGMA quick_check');
    if (quickCheck !== 'ok') throw Object.assign(new Error('数据库一致副本 quick_check 失败。'), { code: 'BACKUP_QUICK_CHECK_FAILED', verification: { quickCheck } });
    const foreign = db.iterate('PRAGMA foreign_key_check');
    let violation;
    try { violation = foreign.next(); } finally { foreign.return?.(); }
    if (!violation.done) throw Object.assign(new Error('数据库一致副本外键检查失败。'), { code: 'BACKUP_FOREIGN_KEY_FAILED', verification: { foreignKeyViolation: violation.value } });
    response = { type: 'result', value: { quickCheck: 'ok', foreignKeysValid: true } };
  } catch (error) {
    process.exitCode = 1;
    response = { type: 'error', error: { code: error.code || 'BACKUP_INTEGRITY_FAILED', message: error.message, verification: error.verification } };
  } finally { try { db?.close(); } catch (error) { process.exitCode = 1; response = { type: 'error', error: { code: 'BACKUP_INTEGRITY_CLOSE_FAILED', message: error.message } }; } }
  process.send(response, error => { if (error) process.exitCode = 1; process.disconnect(); });
});
process.once('disconnect', () => { if (!process.exitCode) process.exitCode = 0; });
