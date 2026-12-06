'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { safePath } = require('../src/shared/maintenance-journal');
let outputRoot;

function validationPath(...segments) {
  if (!segments.length || segments.some(segment => typeof segment !== 'string' || !segment || path.isAbsolute(segment)
    || segment.includes(':') || segment.split(/[\\/]/).some(part => part === '..' || part === '.'))) {
    throw new Error('Test evidence requires safe relative path segments.');
  }
  if (!outputRoot) {
    const temporaryRoot = safePath(os.tmpdir());
    const configured = process.env.BUSINESS_MANAGER_TEST_ARTIFACT_ROOT;
    if (configured && !path.isAbsolute(configured)) throw new Error('Test artifact root must be absolute.');
    const parent = configured ? safePath(configured) : temporaryRoot;
    const relative = path.relative(temporaryRoot, parent);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      throw new Error('Test artifact root must be inside the current temporary directory.');
    }
    fs.mkdirSync(parent, { recursive: true });
    if (safePath(parent) !== parent) throw new Error('Test artifact parent changed.');
    outputRoot = fs.mkdtempSync(path.join(parent, 'business-manager-validation-'));
    fs.writeFileSync(path.join(outputRoot, '.evidence-owner.json'), JSON.stringify({ version: 1, kind: 'test-evidence',
      processId: process.pid, workspace: path.resolve(__dirname, '..'), root: outputRoot }) + '\n', { flag: 'wx' });
  }
  return safePath(path.join(outputRoot, ...segments));
}

module.exports = { validationPath };
