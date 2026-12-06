'use strict';
// A source snapshot identifies bytes; it never implies review or test success.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const ROOTS = ['src', 'scripts', 'database', 'build', 'launcher-src', 'cloud', 'docs', '.github',
  '.gitattributes', '.gitignore', 'AGENTS.md', 'CLAUDE.md', 'README.md', 'package.json', 'package-lock.json', 'electron-builder.json'];
const EXCLUDED = /(?:^|\/)(?:node_modules|\.git|\.wrangler(?:-[^/]*)?|dist)(?:\/|$)|^(?:build\/generated|launcher-src\/(?:bin|obj))(?:\/|$)|(?:\.cpuprofile|\.map)$|(?:^|\/)worker-configuration\.d\.ts$/;

function hashFile(file, algorithm = 'sha256', encoding = 'hex') {
  const digest = crypto.createHash(algorithm), buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(file, 'r');
  try { let length; while ((length = fs.readSync(fd, buffer, 0, buffer.length, null))) digest.update(buffer.subarray(0, length)); }
  finally { fs.closeSync(fd); }
  return digest.digest(encoding);
}

function fingerprint(files) {
  const names = Object.keys(files).sort();
  if (!names.length) throw new Error('源码清单不能为空。');
  const entries = names.map(name => {
    if (!name || name.includes('\\') || path.posix.isAbsolute(name) || path.win32.isAbsolute(name) || name.includes(':')
        || name.split('/').some(part => !part || part === '.' || part === '..')
        || typeof files[name] !== 'string' || !/^[a-f0-9]{64}$/.test(files[name])) throw new Error('源码清单路径或 SHA-256 无效。');
    return [name, files[name]];
  });
  return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

function captureSource(repository = path.resolve(__dirname, '..')) {
  const output = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...ROOTS], {
    cwd: repository, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true
  });
  const paths = new Set(output.split('\0').filter(Boolean).map(name => name.replaceAll('\\', '/')));
  const vendor = path.join(repository, 'vendor');
  if (fs.existsSync(vendor)) for (const entry of fs.readdirSync(vendor, { withFileTypes: true })) if (entry.isDirectory()) {
    for (const name of ['package.json', 'package-lock.json']) {
      const relative = `vendor/${entry.name}/${name}`;
      if (fs.existsSync(path.join(repository, relative))) paths.add(relative);
    }
  }
  const files = {};
  for (const name of [...paths].sort()) {
    if (EXCLUDED.test(name)) continue;
    const file = path.join(repository, name);
    // A tracked deletion changes the manifest by removing its former entry.
    if (!fs.existsSync(file)) continue;
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error('源码清单不能包含目录：' + name);
    files[name] = hashFile(file);
  }
  return { format: 1, kind: 'release-source-snapshot', createdAt: new Date().toISOString(), files, sha256: fingerprint(files) };
}

function assertSource(snapshot, current) {
  if (snapshot?.kind !== 'release-source-snapshot' || snapshot.format !== 1 || snapshot.sha256 !== fingerprint(snapshot.files || {})) {
    throw Object.assign(new Error('发布源码冻结记录无效。'), { code: 'RELEASE_SOURCE_INVALID' });
  }
  if (snapshot.sha256 !== current.sha256 || snapshot.sha256 !== fingerprint(current.files || {})) {
    throw Object.assign(new Error('源码或依赖已在冻结后改变，请重新审查和验证。'), { code: 'RELEASE_SOURCE_CHANGED' });
  }
  return snapshot.sha256;
}

module.exports = { ROOTS, EXCLUDED, hashFile, fingerprint, captureSource, assertSource };
if (require.main === module) {
  const output = process.argv.find(arg => arg.startsWith('--output='))?.slice(9);
  if (!output) throw new Error('Required: --output=<new snapshot.json>');
  const snapshot = captureSource();
  fs.writeFileSync(path.resolve(output), JSON.stringify(snapshot, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ path: path.resolve(output), sha256: snapshot.sha256, files: Object.keys(snapshot.files).length }));
}
