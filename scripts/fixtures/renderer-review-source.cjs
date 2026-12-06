'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
module.exports = function rendererReviewSource() {
  const index = process.argv.indexOf('--source');
  if (index >= 0 && !process.argv[index + 1]) throw new Error('--source requires a saved renderer source path');
  const sourcePath = index >= 0 ? path.resolve(process.argv[index + 1]) : path.join(__dirname, '../../src/renderer/app.js');
  const bytes = fs.readFileSync(sourcePath), source = bytes.toString('utf8');
  return { sourcePath, source, sourceSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    extract(name) {
      const found = source.match(new RegExp('(?:async )?function ' + name + '\\([^]*?\\n\\}'));
      if (!found) throw new Error('Missing renderer function: ' + name);
      return found[0];
    } };
};
