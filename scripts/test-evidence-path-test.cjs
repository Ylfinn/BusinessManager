'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { removeDir } = require('./test-paths');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-evidence-path-test-'));
const helper = path.join(__dirname, 'test-evidence-path.js');
const probe = (configured, segments = ['business', 'result.json']) => {
  const result = spawnSync(process.execPath, ['-e',
    'const helper=require(process.argv[1]);console.log(JSON.stringify({first:helper.validationPath(...JSON.parse(process.argv[2])),second:helper.validationPath("second.json")}));',
    helper, JSON.stringify(segments)], { windowsHide: true, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, TEMP: root, TMP: root, BUSINESS_MANAGER_TEST_ARTIFACT_ROOT: configured } });
  assert.ifError(result.error);
  return result;
};
try {
  const parent = path.join(root, 'round-evidence');
  const first = probe(parent), second = probe(parent);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  const one = JSON.parse(first.stdout), two = JSON.parse(second.stdout);
  const owned = path.dirname(one.second);
  assert.equal(path.dirname(owned), parent);
  assert.equal(path.dirname(path.dirname(one.first)), owned);
  assert.notEqual(owned, path.dirname(two.second));
  const marker = JSON.parse(fs.readFileSync(path.join(owned, '.evidence-owner.json'), 'utf8'));
  assert.equal(marker.kind, 'test-evidence');
  assert.equal(marker.root, owned);
  for (const segments of [['..','escape'],['safe/../escape'],[path.resolve(root, 'absolute')],['C:escape'],['']]) {
    const result = probe(parent, segments);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /safe relative path/);
  }
  const relative = probe('relative-path');
  assert.notEqual(relative.status, 0);
  assert.match(relative.stderr, /must be absolute/);
  const outside = probe(path.dirname(root));
  assert.notEqual(outside.status, 0);
  assert.match(outside.stderr, /inside the current temporary/);
  const defaultRoot = probe('');
  assert.equal(defaultRoot.status, 0, defaultRoot.stderr);
  assert.equal(path.dirname(path.dirname(JSON.parse(defaultRoot.stdout).second)), root);
  console.log('TEST_EVIDENCE_PATH_PASS (isolated process roots, bound ownership, absolute paths and traversal rejection)');
} finally {
  assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir()));
  removeDir(root);
}
