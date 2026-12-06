'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const journal = require('../shared/maintenance-journal');
const MAGIC = 'BMBACKUP-AES256-GCM-V1\n';
const MAX_PLAINTEXT_BYTES = 32 * 1024 ** 3;
const failure = (code, message) => Object.assign(new Error(message), { code, status: 400 });
const derive = (password, salt) => new Promise((resolve, reject) => crypto.scrypt(String(password), salt, 32,
  { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, key) => error ? reject(error) : resolve(key)));

function inspectBackupFile(source) {
  source = journal.safePath(path.resolve(source));
  const stat = fs.statSync(source);
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PLAINTEXT_BYTES + 4096) throw failure('BACKUP_FILE_SIZE', '备份文件为空或超过 32GiB 上限。');
  const descriptor = fs.openSync(source, 'r'), header = Buffer.alloc(Math.min(stat.size, 4096));
  try { fs.readSync(descriptor, header, 0, header.length, 0); } finally { fs.closeSync(descriptor); }
  if (!header.subarray(0, Buffer.byteLength(MAGIC)).equals(Buffer.from(MAGIC))) {
    if (stat.size > MAX_PLAINTEXT_BYTES) throw failure('BACKUP_FILE_SIZE', '备份文件超过 32GiB 上限。');
    return { source, encrypted: false, plaintextBytes: stat.size, fileBytes: stat.size };
  }
  const start = Buffer.byteLength(MAGIC), newline = header.indexOf(10, start);
  if (newline < 0 || stat.size <= newline + 17) throw failure('BACKUP_PARSE_FAILED', '加密备份结构无效。');
  let metadata;
  try { metadata = JSON.parse(header.subarray(start, newline).toString('utf8')); } catch { throw failure('BACKUP_PARSE_FAILED', '加密备份头无效。'); }
  if (metadata.version !== 1 || metadata.algorithm !== 'aes-256-gcm' || metadata.kdf !== 'scrypt') throw failure('BACKUP_PARSE_FAILED', '不支持的加密备份版本。');
  const salt = Buffer.from(String(metadata.salt || ''), 'base64'), iv = Buffer.from(String(metadata.iv || ''), 'base64');
  if (salt.length !== 16 || iv.length !== 12) throw failure('BACKUP_PARSE_FAILED', '加密备份参数无效。');
  const plaintextBytes = stat.size - newline - 1 - 16;
  if (plaintextBytes > MAX_PLAINTEXT_BYTES) throw failure('BACKUP_FILE_SIZE', '备份明文超过 32GiB 上限。');
  return { source, encrypted: true, fileBytes: stat.size, plaintextBytes, salt, iv, start: newline + 1, end: stat.size - 17 };
}

async function publish(source, target, options, generate) {
  source = journal.safePath(path.resolve(source)); target = journal.safePath(path.resolve(target));
  if (source === target || fs.existsSync(target)) throw failure('BACKUP_TARGET_EXISTS', '备份目标已存在，不能覆盖。');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = target + '.partial-' + crypto.randomUUID();
  const warnings = [];
  try {
    const hash = crypto.createHash('sha256'); let fileBytes = 0;
    const measure = new Transform({ transform(chunk, _encoding, callback) { hash.update(chunk); fileBytes += chunk.length; callback(null, chunk); } });
    await pipeline(Readable.from(generate(), { objectMode: false }), measure, fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal: options.signal });
    const fileSha256 = hash.digest('hex');
    if (options.expectedOutputHash && fileSha256 !== options.expectedOutputHash) throw failure('BACKUP_SOURCE_CHANGED', '备份文件校验和已变化。');
    options.signal?.throwIfAborted(); options.assertCurrent?.();
    const fd = fs.openSync(temporary, 'r+'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    // link is an atomic create-if-absent on the destination filesystem. A
    // rename would silently replace an export another window just published.
    try { fs.linkSync(temporary, target); }
    catch (error) { if (error.code === 'EEXIST') throw failure('BACKUP_TARGET_EXISTS', '备份目标已存在，不能覆盖。'); throw error; }
    return { path: target, fileBytes, fileSha256, warnings };
  } finally {
    if (fs.existsSync(temporary)) {
      try { fs.unlinkSync(temporary); }
      catch (error) { warnings.push('备份临时文件待清理：' + error.message); }
    }
  }
}

async function encryptBackupFile(source, target, password, options = {}) {
  if (String(password || '').length < 8) throw failure('WEAK_BACKUP_PASSWORD', '备份密码至少需要 8 位。');
  const sourceInfo = inspectBackupFile(source);
  if (sourceInfo.encrypted) throw failure('BACKUP_PARSE_FAILED', '不能重复加密备份。');
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12), key = await derive(password, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const metadata = { version: 1, algorithm: 'aes-256-gcm', kdf: 'scrypt', salt: salt.toString('base64'), iv: iv.toString('base64') };
  try {
    return await publish(source, target, options, async function* () {
      yield MAGIC + JSON.stringify(metadata) + '\n';
      let bytes = 0;
      for await (const chunk of fs.createReadStream(sourceInfo.source, { highWaterMark: 64 * 1024 })) {
        options.signal?.throwIfAborted(); options.assertCurrent?.(); bytes += chunk.length;
        if (bytes > MAX_PLAINTEXT_BYTES) throw failure('BACKUP_FILE_SIZE', '备份明文超过 32GiB 上限。');
        yield cipher.update(chunk); options.onProgress?.({ phase: 'encrypting-backup', bytes, totalBytes: sourceInfo.plaintextBytes });
      }
      if (bytes !== sourceInfo.plaintextBytes) throw failure('BACKUP_SOURCE_CHANGED', '备份来源在加密期间发生变化。');
      yield cipher.final(); yield cipher.getAuthTag();
    });
  } finally { key.fill(0); }
}

async function decryptBackupFile(source, target, password, options = {}) {
  const information = inspectBackupFile(source);
  if (!information.encrypted) return { path: information.source, encrypted: false, fileBytes: information.fileBytes };
  if (!password) throw failure('BACKUP_PASSWORD_REQUIRED', '该备份已加密，请输入备份密码。');
  const key = await derive(password, information.salt), decipher = crypto.createDecipheriv('aes-256-gcm', key, information.iv);
  const fd = fs.openSync(information.source, 'r'), tag = Buffer.alloc(16);
  try { if (fs.readSync(fd, tag, 0, 16, information.fileBytes - 16) !== 16) throw failure('BACKUP_SOURCE_CHANGED', '加密备份已变化。'); }
  finally { fs.closeSync(fd); }
  decipher.setAuthTag(tag);
  try {
    return { ...await publish(source, target, options, async function* () {
      let bytes = 0;
      for await (const chunk of fs.createReadStream(information.source, { start: information.start, end: information.end, highWaterMark: 64 * 1024 })) {
        options.signal?.throwIfAborted(); options.assertCurrent?.(); bytes += chunk.length;
        yield decipher.update(chunk); options.onProgress?.({ phase: 'decrypting-backup', bytes, totalBytes: information.plaintextBytes });
      }
      if (bytes !== information.plaintextBytes) throw failure('BACKUP_SOURCE_CHANGED', '加密备份已变化。');
      yield decipher.final();
    }), encrypted: true };
  } catch (error) {
    if (/authenticate data|bad decrypt|unsupported state/i.test(error.message || '')) throw failure('BACKUP_PASSWORD_INVALID', '备份密码不正确或文件已损坏。');
    throw error;
  } finally { key.fill(0); }
}
async function copyBackupFile(source, target, options = {}) {
  const information = inspectBackupFile(source);
  return publish(source, target, options, async function* () {
    let bytes = 0;
    for await (const chunk of fs.createReadStream(information.source, { highWaterMark: 64 * 1024 })) {
      options.signal?.throwIfAborted(); options.assertCurrent?.(); bytes += chunk.length;
      if (bytes > information.fileBytes) throw failure('BACKUP_SOURCE_CHANGED', '备份来源在复制期间发生变化。');
      yield chunk; options.onProgress?.({ phase: 'publishing-backup', bytes, totalBytes: information.fileBytes });
    }
    if (bytes !== information.fileBytes) throw failure('BACKUP_SOURCE_CHANGED', '备份来源在复制期间发生变化。');
  });
}
module.exports = { MAGIC, MAX_PLAINTEXT_BYTES, inspectBackupFile, copyBackupFile, encryptBackupFile, decryptBackupFile };
