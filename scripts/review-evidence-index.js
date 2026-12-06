'use strict';
// Interpret declared reading scope conservatively. Current hashes produced by
// an inventory refresh are not, on their own, evidence of a source review.
function entriesFromDocument(document) {
  if (Array.isArray(document.files)) return document.files;
  if (Array.isArray(document.entries)) return document.entries;
  if (typeof document.source === 'string' && Array.isArray(document.coverage)) {
    const delta = document.currentSourceDelta, complete = document.complete === true && document.readThroughLine === document.totalLines;
    const current = complete && document.currentSourceDeltaComplete === true && delta?.complete === true;
    return [{ file: document.source, assessedSha256: current ? delta.sha256 : document.assessedSha256,
      status: complete ? 'full-source-read-awaiting-independent-validation' : 'partial',
      scope: complete ? 'complete-module-read' : 'continuous-source-read-incomplete',
      implementationAuthor: Boolean(current && delta.authoredRepairsRequireIndependentReview),
      requiresIndependentCrossReview: true,
      reviewedScope: document.coverage.flatMap(row => row.subjects || []),
      tests: [...new Set(document.coverage.flatMap(row => row.tests || []))], findings: document.findings || [],
      limitations: current ? 'Full original snapshot plus every recorded source delta was read; repair verification remains separate.' : 'Read coverage applies only to the immutable original snapshot.' }];
  }
  if (document.currentSourceHashes && typeof document.currentSourceHashes === 'object') {
    return Object.entries(document.currentSourceHashes).map(([file, sha256]) => ({ file, sha256, status: 'targeted-independent-review',
      scope: document.inspectedGuards || [], implementationAuthor: false, limitations: document.notCovered || 'Targeted review, not a full module read.' }));
  }
  return [];
}

function interpretEntry(entry) {
  const status = String(entry.coverage || entry.status || entry.review || 'unknown');
  const scope = entry.entryPoints || entry.reviewedScope || entry.aspects || entry.scope || [];
  const explicitCurrentRead = ['full-source-inspected', 'reviewed-current-module'].includes(status)
    || entry.scope === 'complete-module-read' && status !== 'not-read';
  const assessedSha256 = entry.reviewedSha256 || entry.assessedSha256 || entry.sha256 || entry.baselineSha256
    || (explicitCurrentRead ? entry.currentSha256 : null);
  const partial = /(?:partial|targeted|not-read|pending|incomplete)/i.test(status)
    || /(?:partial|targeted|incomplete)/i.test(String(entry.scope || '')) || entry.complete === false;
  const declaredFull = ['full', 'assessed', 'reviewed', 'complete', 'full-source-inspected', 'reviewed-current-module', 'reviewed-static-at-current-hash'].includes(status)
    || entry.scope === 'complete-module-read';
  const requiresIndependent = entry.requiresIndependentCrossReview === true || entry.implementationAuthor === true
    || /author|awaiting-independent/.test(status);
  const independent = !requiresIndependent && (entry.independent === true || entry.independentCurrentRevisionReview === true
    || entry.independentCurrentRevisionApproval === true || entry.implementationAuthor === false || entry.requiresIndependentCrossReview === false);
  const hasRead = !/^(?:not-read|pending|unknown)/i.test(status);
  return { status, assessedSha256, scope, hasRead, completeRead: declaredFull && !partial, requiresIndependent, independent };
}
module.exports = { entriesFromDocument, interpretEntry };
