const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function documentError(code, message) {
  return Object.assign(new Error(code + ': ' + message), { code });
}

function safeAccountName(value) {
  const name = String(value || '').normalize('NFKC')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '_')
    .replace(/[. ]+$/g, '').trim().slice(0, 100);
  // Windows reserves these names even when text follows the first dot.
  return /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name) ? '_' + name : name || '未命名';
}

function createRecoveryDocumentStore({ getDesktopPath, now = Date.now, fileSystem = fs } = {}) {
  const documents = new Map();
  const lifetime = 30 * 60 * 1000;
  function prune() {
    for (const [token, record] of documents) if (record.expiresAt <= now()) documents.delete(token);
  }
  function releaseSender(senderId) {
    for (const [token, record] of documents) if (record.senderId === senderId) documents.delete(token);
  }
  return {
    issue({ senderId, accountType, username, recoveryCode, assertCurrent }) {
      prune();
      const prefix = accountType === 'cloud' ? 'BC' : accountType === 'local' ? 'BM' : '';
      if (!prefix || typeof username !== 'string' || !username.trim() || username.length > 128
          || !(new RegExp('^' + prefix + '(?:-[A-Z2-9]{5}){4}$')).test(recoveryCode)
          || typeof assertCurrent !== 'function') {
        throw documentError('RECOVERY_DOCUMENT_INVALID', '恢复码文档信息无效。');
      }
      // A new code in this window supersedes any older one. Secrets stay in memory only.
      releaseSender(senderId);
      for (const [oldToken, record] of documents) {
        if (record.accountType === accountType && record.username === username) documents.delete(oldToken);
      }
      const token = crypto.randomBytes(32).toString('base64url');
      documents.set(token, { senderId, accountType, username, recoveryCode, assertCurrent, expiresAt: now() + lifetime });
      return token;
    },
    save(senderId, token) {
      prune();
      const record = documents.get(String(token || ''));
      if (!record || record.senderId !== senderId) {
        throw documentError('RECOVERY_DOCUMENT_EXPIRED', '恢复码保存请求已失效，请复制当前恢复码自行保存。');
      }
      record.assertCurrent();
      const directory = path.resolve(getDesktopPath());
      const kind = record.accountType === 'cloud' ? '云账号' : '本地管理员账号';
      const stem = safeAccountName(record.username) + kind + '恢复码';
      const usage = record.accountType === 'cloud'
        ? '用于重设云账号密码或自助解绑旧设备；不能用于恢复本地管理员密码。'
        : '用于在本机登录页重设管理员密码；不能用于恢复云账号密码。';
      const contents = '\ufeff' + [
        record.username + kind + '恢复码', '',
        '账号：' + record.username, '账号类型：' + kind, '恢复码：' + record.recoveryCode,
        '保存时间：' + new Date(now()).toISOString(), '', usage,
        '请妥善保管该文件。恢复码重新生成后，旧恢复码及其文档中的内容将失效。',
        '本文件不包含登录密码或密保答案。', ''
      ].join('\r\n');
      // Exclusive creation prevents overwriting an existing file or following a planted link.
      // Keep this small write synchronous so logout/replacement cannot interleave with publication.
      for (let index = 1; index <= 1000; index += 1) {
        const filename = stem + (index === 1 ? '' : ' (' + index + ')') + '.txt';
        const target = path.join(directory, filename);
        let descriptor;
        try { descriptor = fileSystem.openSync(target, 'wx', 0o600); }
        catch (error) {
          if (error.code === 'EEXIST') continue;
          throw documentError('RECOVERY_DOCUMENT_SAVE_FAILED', '无法保存到桌面，请检查桌面目录权限或可用空间；恢复码仍可复制保存。');
        }
        try {
          fileSystem.writeFileSync(descriptor, contents, 'utf8');
          fileSystem.fsyncSync(descriptor);
          fileSystem.closeSync(descriptor);
          descriptor = undefined;
          return { saved: true, path: target, filename };
        } catch (error) {
          if (descriptor !== undefined) { try { fileSystem.closeSync(descriptor); } catch (_) {} }
          try { fileSystem.unlinkSync(target); } catch (_) {}
          throw documentError('RECOVERY_DOCUMENT_SAVE_FAILED', '恢复码文档保存失败，请重试或复制恢复码自行保存。');
        }
      }
      throw documentError('RECOVERY_DOCUMENT_SAVE_FAILED', '桌面存在过多同名恢复码文档，请整理后重试。');
    },
    release(senderId, token) {
      if (documents.get(String(token || ''))?.senderId === senderId) documents.delete(String(token));
    },
    releaseSender,
    clear() { documents.clear(); }
  };
}

module.exports = { createRecoveryDocumentStore, safeAccountName };
