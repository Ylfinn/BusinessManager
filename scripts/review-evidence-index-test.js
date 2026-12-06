'use strict';
const assert = require('node:assert/strict');
const { entriesFromDocument, interpretEntry } = require('./review-evidence-index');
const hash = '1'.repeat(64), changed = '2'.repeat(64);
assert.equal(interpretEntry({ currentSha256: hash, status: 'pending' }).assessedSha256, null);
assert.equal(interpretEntry({ assessedSha256: hash, status: 'not-read' }).hasRead, false);
assert.equal(interpretEntry({ currentSha256: hash, assessedSha256: changed, status: 'assessed' }).assessedSha256, changed);
assert.equal(interpretEntry({ currentSha256: hash, status: 'full-source-inspected', implementationAuthor: false }).completeRead, true);
assert.equal(interpretEntry({ currentSha256: hash, status: 'full-source-inspected', implementationAuthor: false }).independent, true);
for (const status of ['partial', 'not-read', 'targeted-independent-review', 'pending-runtime-validation']) {
  assert.equal(interpretEntry({ assessedSha256: hash, status, scope: 'complete-module-read' }).completeRead, false);
}
assert.equal(interpretEntry({ assessedSha256: hash, status: 'assessed', scope: 'targeted-functions' }).completeRead, false);
const authored = interpretEntry({ currentSha256: hash, scope: 'complete-module-read', status: 'author-modified-requires-independent-cross-review' });
assert.equal(authored.completeRead, true); assert.equal(authored.independent, false); assert.equal(authored.requiresIndependent, true);
const document = { source: 'src/store.js', assessedSha256: hash, totalLines: 5, readThroughLine: 5, complete: true,
  coverage: [{ subjects: ['read all five lines'], tests: ['test.js'] }], currentSourceDeltaComplete: true,
  currentSourceDelta: { complete: true, sha256: changed, authoredRepairsRequireIndependentReview: true } };
assert.equal(entriesFromDocument(document)[0].assessedSha256, changed);
assert.equal(interpretEntry(entriesFromDocument(document)[0]).requiresIndependent, true);
document.currentSourceDelta.complete = false;
assert.equal(entriesFromDocument(document)[0].assessedSha256, hash, 'An unread changed file cannot inherit approval for a previous snapshot');
const targeted = entriesFromDocument({ currentSourceHashes: { 'src/main.js': hash }, inspectedGuards: ['one guard'] });
assert.equal(targeted.length, 1); assert.equal(interpretEntry(targeted[0]).completeRead, false);
console.log('REVIEW_EVIDENCE_INDEX_PASS');
