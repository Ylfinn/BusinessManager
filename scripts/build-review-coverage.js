'use strict';
// Inventory and evidence reconciliation only. Hashing a file does not review
// it, and mapping a test does not certify that the test passed.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { entriesFromDocument, interpretEntry } = require('./review-evidence-index');
const repository = path.resolve(__dirname, '..');
const argument = process.argv.find(value => value.startsWith('--evidence-root='));
const root = path.resolve(argument ? argument.slice(16) : path.join(repository, 'dist/validation/million-order-20261012'));
const json = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const relative = file => path.relative(repository, file).split(path.sep).join('/');
const baseline = json(path.join(root, 'baseline-source.json'));
const inventory = new Set(Object.keys(baseline.files));
const roots = ['src','scripts','database','build','launcher-src','cloud','docs','.github','.gitattributes','.gitignore','AGENTS.md','CLAUDE.md','README.md','package.json','package-lock.json','electron-builder.json'];
const paths = execFileSync('git', ['ls-files','-z','--cached','--others','--exclude-standard','--',...roots], { cwd: repository, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
for (const name of paths.split('\0').filter(Boolean)) inventory.add(name.replaceAll('\\','/'));
for (const entry of fs.readdirSync(path.join(repository, 'vendor'), { withFileTypes: true })) if (entry.isDirectory()) {
  for (const name of ['package.json','package-lock.json']) if (fs.existsSync(path.join(repository, 'vendor', entry.name, name))) inventory.add('vendor/' + entry.name + '/' + name);
}
const excluded = file => /(?:^|\/)(?:node_modules|\.wrangler|\.git)(?:\/|$)/.test(file) || /\.(?:cpuprofile|map)$/.test(file);
const kind = file => file.startsWith('vendor/') || file.endsWith('package-lock.json') ? 'dependency-metadata'
  : /(?:^|\/)(?:generated|\.wrangler-[^/]*|dist)(?:\/|$)/.test(file) || /worker-configuration\.d\.ts$/.test(file) ? 'generated-artifact'
  : /\.(?:png|jpe?g|webp|ico|woff2?|ttf|exe|dll|node|zip)$/i.test(file) ? 'asset'
  : /\.(?:md|txt)$/i.test(file) ? 'documentation' : 'first-party-source-or-config';
const files = [...inventory].filter(file => !excluded(file)).sort().map(file => {
  const absolute = path.join(repository, file), exists = fs.existsSync(absolute) && fs.statSync(absolute).isFile();
  return { file, kind: kind(file), present: exists, baselineSha256: baseline.files[file] || null, currentSha256: exists ? hash(absolute) : null,
    review: 'pending', evidence: [], tests: [], findings: [] };
});
const byFile = new Map(files.map(file => [file.file, file]));
const evidenceFiles = [];
function discover(directory) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (!['snapshot','snapshots','runs','baseline','historical-test-evidence'].includes(entry.name)) discover(absolute);
    } else if (entry.name.includes('coverage') && entry.name.endsWith('.json')) evidenceFiles.push(absolute);
  }
}
discover(path.join(root, 'reviews'));
// Preserve the original signed reading records from the continued task. A
// prior record only contributes at a matching hash and its declared scope.
const catalog = path.join(root, 'review-evidence-catalog.json');
if (fs.existsSync(catalog)) for (const name of json(catalog).files || []) {
  const file = path.resolve(repository, name);
  if (!fs.existsSync(file)) throw new Error('Review evidence is missing: ' + name);
  if (!evidenceFiles.includes(file)) evidenceFiles.push(file);
}
for (const evidenceFile of evidenceFiles) {
  const document = json(evidenceFile), entries = entriesFromDocument(document);
  for (const entry of Array.isArray(entries) ? entries : []) {
    let name = entry.file || entry.path;
    if (typeof name !== 'string') continue;
    name = path.isAbsolute(name) ? relative(name) : name.replaceAll('\\','/');
    const current = byFile.get(name); if (!current) continue;
    const assessed = interpretEntry(entry), assessedHash = assessed.assessedSha256, status = assessed.status;
    const currentMatch = Boolean(assessedHash && assessedHash === current.currentSha256);
    const item = { path: relative(evidenceFile), reviewer: document.reviewer || document.scope || '', status, assessedSha256: assessedHash,
      currentMatch, scope: assessed.scope, hasRead: assessed.hasRead, completeRead: assessed.completeRead, requiresIndependent: assessed.requiresIndependent,
      rules: entry.businessRules || entry.rules || [], limitations: entry.limitations || entry.limitation || '',
      independent: assessed.independent };
    current.evidence.push(item);
    for (const value of entry.tests || entry.testMapping || []) if (!current.tests.includes(value)) current.tests.push(value);
    for (const value of entry.findings || entry.risks || []) if (!current.findings.includes(value)) current.findings.push(value);
  }
}
for (const file of files) {
  if (file.evidence.some(item => item.currentMatch && item.completeRead && !item.requiresIndependent)) file.review = 'assessed-at-current-hash';
  else if (file.evidence.some(item => item.currentMatch && item.completeRead)) file.review = 'full-read-awaiting-independent-validation';
  else if (file.evidence.some(item => item.currentMatch && item.hasRead)) file.review = 'partial-at-current-hash';
  else if (file.evidence.some(item => item.hasRead)) file.review = 'review-evidence-needs-reconciliation';
}
const counts = files.reduce((result, file) => {
  result.byKind[file.kind] = (result.byKind[file.kind] || 0) + 1;
  result.byReview[file.review] = (result.byReview[file.review] || 0) + 1;
  return result;
}, { byKind: {}, byReview: {} });
const result = { generatedAt: new Date().toISOString(), description: 'File-to-review/test index; no unexecuted test is counted as passing.',
  releaseReady: false, baseline: relative(path.join(root, 'baseline-source.json')), counts, files };
fs.writeFileSync(path.join(root, 'coverage.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify({ file: path.join(root, 'coverage.json'), files: files.length, ...counts }, null, 2));
