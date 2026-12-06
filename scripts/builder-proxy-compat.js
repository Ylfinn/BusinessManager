'use strict';
// global-agent 4.1.3 preserves percent escapes in URL credentials, unlike its
// previous parser. Restore that behavior only for the reviewed dependency;
// never modify node_modules, so npm ci reproduces the same build behavior.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { createRequire } = require('node:module');
const EXPECTED_SHA256 = '1760d31def5234b8f09f56747bbf206f95522105b6e358e4a9a69b49076b432a';
const MARKER = Symbol.for('business-manager.builder-proxy-auth-v1');
function installBuilderProxyCompatibility(root = path.resolve(__dirname, '..')) {
  const getRequire = createRequire(path.join(root, 'vendor/builder-runtime/node_modules/@electron/get/package.json'));
  const packagePath = getRequire.resolve('global-agent/package.json');
  const dependency = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
  const parserPath = path.join(path.dirname(packagePath), 'dist/utilities/parseProxyUrl.js');
  if (dependency.version !== '4.1.3' || crypto.createHash('sha256').update(fs.readFileSync(parserPath)).digest('hex') !== EXPECTED_SHA256) {
    throw Object.assign(new Error('构建代理兼容层的依赖版本或源码校验不符，请先复核依赖更新。'), { code: 'BUILDER_PROXY_COMPAT_VERSION_MISMATCH' });
  }
  const parser = getRequire(parserPath);
  if (parser.default[MARKER]) return;
  const original = parser.default;
  function decodeProxyUserInfo(value) {
    const parsed = original(value);
    const url = new URL(value), authority = String(value).replace(/^http:\/\//i, '').split(/[/?#]/, 1)[0];
    const at = authority.lastIndexOf('@'), userInfo = at < 0 ? '' : authority.slice(0, at);
    if (!userInfo) return { ...parsed, authorization: null };
    return { ...parsed, authorization: decodeURIComponent(url.username) + (userInfo.includes(':') ? ':' + decodeURIComponent(url.password) : '') };
  }
  Object.defineProperty(decodeProxyUserInfo, MARKER, { value: true });
  parser.default = decodeProxyUserInfo;
}
module.exports = { installBuilderProxyCompatibility };
