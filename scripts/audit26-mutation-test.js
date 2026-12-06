// Prove the regression suite rejects deliberate faults in disposable copies.
// Shared dependency directories are read-only junctions; production source is
// hashed before/after and is never the target of an injected edit.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const repo = path.resolve(__dirname, '..');
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-audit26-mutations-'));
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const cases = [
  { id: 'write-fence', file: 'src/shared/maintenance-journal.js', script: 'scripts/audit26-upgrade-runtime-test.cjs', args: ['--case','normal'],
    edits: [['function assertBusinessWritesAllowed(databasePath) {', 'function assertBusinessWritesAllowed(databasePath) { return;']], expected: /beforeCommit|true !== false|Expected values to be strictly equal/ },
  { id: 'currency-factor', file: 'src/shared/money.js', script: 'scripts/audit26-business-test.js', args: ['--case=fx'],
    edits: [['const toFactor = amountFormatVersion === 2 ? target.factor : 1;', 'const toFactor = amountFormatVersion === 2 ? target.factor * 100 : 1;']], expected: /转入金额/ },
  { id: 'lost-source-row', file: 'src/ai-business.js', script: 'scripts/audit26-ui-ipc-independent-test.js', args: [],
    edits: [['function assertDocumentRowConservation(result, options = {}) {', 'function assertDocumentRowConservation(result, options = {}) { return true;']], expected: /FAIL lost first row/ },
  { id: 'stale-smart-response', file: 'src/renderer/app.js', script: 'scripts/audit26-ui-ipc-independent-test.js', args: [],
    edits: [['const requestId = ++asyncRequestId;', 'const requestId = asyncRequestId;']], expected: /FAIL SmartSelect debounce/ },
  { id: 'stale-pdf-output', file: 'src/main.js', script: 'scripts/audit26-ui-ipc-independent-test.js', args: [],
    edits: [['preview.guard();', '/* deliberately omitted final preview context */'], ['}], preview.guard);', '}], () => {});']], all: true,
    expected: /FAIL PDF final authorization/ },
  { id: 'unsupported-empty-csv', file: 'cloud/worker/src/dashboard.js', script: 'scripts/audit26-cloud-read-test.js', args: [],
    edits: [["if (payload.source === 'unavailable' || payload.errorCode)", 'if (false)']], expected: /AssertionError|CLOUD-EXPORT-UNSUPPORTED/ }
];
function copySource(target) {
  fs.mkdirSync(target, { recursive: true });
  for (const directory of ['src','scripts','database','launcher-src']) fs.cpSync(path.join(repo,directory),path.join(target,directory),{recursive:true});
  fs.copyFileSync(path.join(repo,'package.json'),path.join(target,'package.json'));
  fs.symlinkSync(path.join(repo,'vendor'),path.join(target,'vendor'),'junction');
  for (const directory of ['src','migrations']) fs.cpSync(path.join(repo,'cloud/worker',directory),path.join(target,'cloud/worker',directory),{recursive:true});
  fs.copyFileSync(path.join(repo,'cloud/worker/package.json'),path.join(target,'cloud/worker/package.json'));
  fs.symlinkSync(path.join(repo,'cloud/worker/node_modules'),path.join(target,'cloud/worker/node_modules'),'junction');
}
function run(target, test, label) {
  const env = {...process.env};
  delete env.BUSINESS_MANAGER_REPOSITORY;
  delete env.BUSINESS_MANAGER_REVIEW_SOURCE_ROOT;
  const result = spawnSync(process.execPath,[path.join(target,test.script),...test.args],{cwd:target,env,windowsHide:true,encoding:'utf8',timeout:180000,maxBuffer:32*1024*1024});
  const log = (result.stdout || '') + (result.stderr || '');
  fs.writeFileSync(path.join(output,label+'.log'),log);
  assert(!result.error, `${label}: execution failed before completing: ${result.error}`);
  return {exitCode:result.status,log};
}
(async()=>{
  const before = Object.fromEntries(cases.map(test=>[test.file,hash(path.join(repo,test.file))]));
  const controls = new Set(), results = [];
  for (const test of cases) {
    const target = path.join(output,test.id); copySource(target);
    const key = JSON.stringify([test.script,test.args]);
    if (!controls.has(key)) {
      const control = run(target,test,test.id+'-control');
      assert.equal(control.exitCode,0,`Unmodified control failed; mutation is inconclusive: ${test.id}\n${control.log.slice(-1500)}`);
      controls.add(key);
    }
    const file = path.join(target,test.file); let content=fs.readFileSync(file,'utf8');
    for (const [old,replacement] of test.edits) {
      assert(content.includes(old),`Mutation anchor missing: ${test.id}`);
      content=test.all?content.replaceAll(old,replacement):content.replace(old,replacement);
    }
    fs.writeFileSync(file,content,'utf8');
    const result=run(target,test,test.id+'-mutant');
    assert.notEqual(result.exitCode,0,`Test accepted a deliberately broken implementation: ${test.id}`);
    assert.match(result.log,test.expected,`Mutation failed for an unrelated reason: ${test.id}`);
    results.push({id:test.id,detected:true,mutatedSource:file,sourceHash:hash(file),exitCode:result.exitCode});
    console.log('MUTATION_DETECTED '+test.id);
  }
  const after=Object.fromEntries(Object.keys(before).map(file=>[file,hash(path.join(repo,file))]));
  assert.deepEqual(after,before,'Delivery source changed during mutation verification');
  fs.writeFileSync(path.join(output,'results.json'),JSON.stringify({passed:true,sourceHashes:before,results},null,2));
  console.log('AUDIT26_MUTATION_TEST_PASS '+output);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
