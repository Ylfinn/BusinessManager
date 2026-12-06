'use strict';
// Execute the real release entry points with isolated filesystem, process and
// transport adapters. This test never reads secrets, builds or uploads files.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const vm = require('node:vm'), Module = require('node:module'), assert = require('node:assert/strict');
const yaml = require('../vendor/update-runtime/node_modules/js-yaml');
const root = path.resolve(__dirname, '..');
const contract = require('../src/shared/update-data-contract').contractForMode('v2');
const baseline = process.argv.includes('--capture-baseline');
const key = crypto.generateKeyPairSync('ed25519');
const version = '9.9.9', installer = `BusinessManager-Setup-${version}.exe`, bytes = Buffer.from('MZ isolated publication fixture');
const sha512 = crypto.createHash('sha512').update(bytes).digest('base64');
const manifest = Buffer.from(`version: ${version}\nfiles:\n  - url: ${installer}\n    sha512: ${sha512}\n    size: ${bytes.length}\npath: ${installer}\nsha512: ${sha512}\n`);
const environment = {
  BUSINESS_MANAGER_CLOUD_API_BASE_URL: 'https://release-test.invalid',
  BUSINESS_MANAGER_RELEASE_PUBLISH_API_BASE_URL: 'https://release-test.invalid',
  BUSINESS_MANAGER_RELEASE_BUCKET: 'isolated-bucket',
  BUSINESS_MANAGER_RELEASE_PUBLISH_TOKEN: 'isolated-publish-token',
  BUSINESS_MANAGER_RELEASE_SIGNING_PRIVATE_JWK_B64: Buffer.from(JSON.stringify(key.privateKey.export({ format: 'jwk' }))).toString('base64url'),
  BUSINESS_MANAGER_ALLOW_UNSIGNED_STABLE: '1'
};
const bootstrap = { githubSecrets: {}, workerSecrets: { RELEASE_PUBLISH_TOKEN: 'isolated-token' } };
for (const name of ['BUSINESS_MANAGER_LICENSE_SIGNING_KEY_ID', 'BUSINESS_MANAGER_LICENSE_SIGNING_PUBLIC_JWK_B64',
  'BUSINESS_MANAGER_BACKUP_KEY_ID', 'BUSINESS_MANAGER_BACKUP_PUBLIC_JWK_B64',
  'BUSINESS_MANAGER_RELEASE_SIGNING_PUBLIC_JWK_B64', 'BUSINESS_MANAGER_RELEASE_SIGNING_PRIVATE_JWK_B64']) bootstrap.githubSecrets[name] = 'isolated-value';
const observations = [];

async function execute(file, env = {}, mode = '') {
  const full = path.join(root, file), hostRequire = Module.createRequire(full), source = fs.readFileSync(full, 'utf8');
  const requests = [], children = [], removed = [], reads = [], logs = [], evidenceCalls = [];
  const fakeFs = {
    existsSync(name) { return !String(name).endsWith('.blockmap'); },
    readFileSync(name, encoding) {
      reads.push(String(name));
      let value;
      if (path.resolve(name) === path.join(root, 'package.json')) value = Buffer.from(JSON.stringify({ version }));
      else if (String(name).endsWith('latest.yml')) value = manifest;
      else if (String(name).endsWith(installer)) value = bytes;
      else if (String(name).includes('cloud-bootstrap-')) value = Buffer.from(JSON.stringify(bootstrap));
      else throw new Error(`Unexpected isolated file read: ${name}`);
      return encoding ? value.toString(encoding) : value;
    },
    statSync() { return { size: bytes.length, isFile: () => true }; },
    rmSync(name) { removed.push(name); }
  };
  const context = {
    Buffer, URL, Response, Headers, AbortSignal, setTimeout, clearTimeout, __dirname: path.dirname(full),
    process: { env: { ...environment, ...env }, platform: 'win32', execPath: 'isolated-node.exe', argv: ['node', full, ...(mode ? [mode] : [])],
      exit(code) { throw Object.assign(new Error('Isolated child requested exit'), { code: `EXIT_${code}` }); } },
    console: { log(...values) { logs.push(values.join(' ')); }, error(...values) { logs.push(values.join(' ')); } },
    require(name) {
      if (name === 'fs') return fakeFs;
      if (name === 'child_process') return { spawnSync(command, args, settings) {
        children.push({ command, args, channel: settings.env?.BUSINESS_MANAGER_UPDATE_CHANNEL });
        return { status: 0, stdout: command === 'powershell.exe' ? '{"status":"NotSigned","subject":""}' : '' };
      } };
      if (name === './installer-data-contract') return { readInstallerContract: () => ({ dataContract: contract }) };
      if (name === './release-evidence') return { async validateReleaseEvidence(options) {
        evidenceCalls.push(options);
        if (env.REJECT_TEST_EVIDENCE) throw Object.assign(new Error('Isolated release evidence rejected'), { code: 'RELEASE_EVIDENCE_REQUIRED' });
        assert.equal(options.phase, 'internal'); assert.equal(options.version, version);
        assert.equal(options.installer.sha512, sha512);
        return { sha512, fileSize: bytes.length, version, phase: 'internal' };
      } };
      return hostRequire(name);
    },
    async fetch(url, options = {}) {
      assert.equal(new URL(url).hostname, 'release-test.invalid');
      requests.push({ method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
      return Response.json(options.method === 'POST' ? { ok: true } : { ok: true, available: false });
    }
  };
  let failure;
  try { await new vm.Script(source, { filename: full }).runInNewContext(context); }
  catch (error) { failure = { code: error.code || null, message: error.message }; }
  return { file, suppliedChannel: env.BUSINESS_MANAGER_UPDATE_CHANNEL ?? null, mode, failure,
    publishedChannels: requests.filter(row => row.method === 'POST').map(row => row.body.channel),
    childChannels: children.map(row => row.channel).filter(Boolean), requests: requests.length, childProcesses: children.length,
    removedPaths: removed.length, credentialReads: reads.filter(value => value.includes('cloud-bootstrap-')).length,
    evidenceCalls: evidenceCalls.length, uploads: children.filter(row => row.args?.includes('put')).length,
    sourceSha256: crypto.createHash('sha256').update(source).digest('hex') };
}

(async () => {
  for (const file of ['scripts/publish-release.js', 'scripts/release-production-unsigned.js']) {
    for (const channel of [undefined, 'internal', 'stable', 'preview']) {
      for (const mode of file.includes('unsigned') ? ['build', 'publish'] : ['']) {
        const row = await execute(file, channel === undefined ? {} : { BUSINESS_MANAGER_UPDATE_CHANNEL: channel }, mode);
        if (!baseline) {
          if (channel && channel !== 'internal') {
            assert.equal(row.failure?.code, 'RELEASE_INTERNAL_REQUIRED', `${file} must reject ${channel} before side effects.`);
            assert.equal(row.requests, 0); assert.equal(row.childProcesses, 0); assert.equal(row.removedPaths, 0); assert.equal(row.credentialReads, 0);
          } else {
            assert.equal(row.failure, undefined);
            assert.deepEqual(file.includes('unsigned') ? row.childChannels : row.publishedChannels, ['internal']);
          }
        }
        observations.push(row);
      }
    }
  }
  if (!baseline) {
    const rejected = await execute('scripts/publish-release.js', { REJECT_TEST_EVIDENCE: '1' });
    assert.equal(rejected.evidenceCalls, 1); assert.equal(rejected.uploads, 0); assert.equal(rejected.requests, 0);
    assert(rejected.failure, 'Rejected evidence must stop the real publication entry point'); observations.push(rejected);
  }
  const workflowFile = path.join(root, '.github/workflows/release.yml');
  const workflow = yaml.load(fs.readFileSync(workflowFile, 'utf8'));
  const job = workflow.jobs['build-test-publish'];
  const workflowRow = { workflow: '.github/workflows/release.yml', channel: job.env.BUSINESS_MANAGER_UPDATE_CHANNEL,
    channelOptions: workflow.on.workflow_dispatch.inputs.channel?.options || [],
    sourceSha256: crypto.createHash('sha256').update(fs.readFileSync(workflowFile)).digest('hex') };
  if (!baseline) {
    assert.equal(job.env.BUSINESS_MANAGER_UPDATE_CHANNEL, 'internal', 'Tags and build_publish must publish only internal.');
    assert(!workflowRow.channelOptions.includes('stable'), 'The build input must not offer direct stable publication.');
    const publish = job.steps.find(step => step.run?.includes('publish-release.js'));
    const promote = job.steps.find(step => step.run?.includes('promote-release-stable.js'));
    assert(publish && promote);
    assert(publish.if.includes("inputs.operation != 'promote_stable'"));
    assert(promote.if.includes("inputs.operation == 'promote_stable'"));
    assert(promote.if.includes("github.event_name == 'workflow_dispatch'"));
    assert(job.steps.some(step => step.uses === 'actions/download-artifact@v4' && step.with['run-id'] === '${{ inputs.evidence_run_id }}'));
    assert(!job.steps.some(step => /(?:package:nsis|build-nsis\.js)/.test(step.run || '')), 'Publication must consume the installer already accepted at its hash');
    assert.equal(job.env.BUSINESS_MANAGER_RELEASE_EVIDENCE, 'dist/validated-release/index.json');
  }
  observations.push(workflowRow);
  const report = { generatedAt: new Date().toISOString(), baseline, remoteWritesPerformed: false, passed: !baseline, observations };
  const reportArg = process.argv.indexOf('--report');
  if (reportArg !== -1) fs.writeFileSync(path.resolve(process.argv[reportArg + 1]), JSON.stringify(report, null, 2) + '\n');
  console.log(`${baseline ? 'RELEASE_INTERNAL_ONLY_BASELINE' : 'RELEASE_INTERNAL_ONLY_TEST_PASS'} ${observations.length} cases`);
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
