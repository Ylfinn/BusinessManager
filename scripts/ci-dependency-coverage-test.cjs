'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const repository = path.resolve(process.env.BUSINESS_MANAGER_CI_REVIEW_REPOSITORY || path.join(__dirname, '..'));
const yaml = require(require.resolve('js-yaml', { paths: [path.join(repository, 'vendor/builder-runtime')] }));
const GROUPS = Object.freeze(['vendor/test-runner', 'vendor/sqljs', 'vendor/native-sqlite', 'vendor/qr-runtime',
  'vendor/mobile-security', 'vendor/ai-runtime', 'vendor/builder-runtime', 'vendor/ui-motion', 'vendor/update-runtime',
  'cloud/site', 'cloud/dashboard', 'cloud/worker', 'cloud/release-gateway']);
const normalize = value => value.replaceAll('\\', '/');
function assertGroups(actual, label) {
  assert.equal(actual.length, GROUPS.length, label + ' must contain exactly 13 groups');
  assert.equal(new Set(actual).size, GROUPS.length, label + ' repeats a dependency group');
  assert.deepEqual([...actual].sort(), [...GROUPS].sort(), label + ' omits or adds a group');
}
function inspect(workflowText, packageJson) {
  const workflow = yaml.load(workflowText);
  const nightly = workflow.jobs?.nightly;
  assert(nightly, 'Nightly job is missing');
  assert(nightly['continue-on-error'] == null || nightly['continue-on-error'] === false,
    'Nightly dependency failures must fail the job');
  const nightlyCondition = typeof nightly.if === 'string' ? nightly.if.replace(/^\s*\$\{\{\s*|\s*\}\}\s*$/g, '').trim() : nightly.if;
  assert(nightlyCondition == null || nightlyCondition === true || /^github\.event_name\s*==\s*(['"])schedule\1$/.test(nightlyCondition),
    'Nightly dependency checks must run on scheduled events');
  const setup = nightly.steps.find(step => step.uses?.startsWith('actions/setup-node@'));
  assert(setup?.with?.cache === 'npm', 'Nightly npm caching is missing');
  const cache = setup.with['cache-dependency-path'].split(/\r?\n/).map(value => normalize(value.trim())).filter(Boolean);
  assert(cache.every(value => value.endsWith('/package-lock.json')), 'Cache must reference lock files');
  assertGroups(cache.map(value => value.slice(0, -'/package-lock.json'.length)), 'Nightly cache');
  const installStep = nightly.steps.find(step => step.name === 'Install nightly runtimes');
  const auditStep = nightly.steps.find(step => step.name === 'Dependency security audit');
  assert(installStep?.shell === 'cmd' && auditStep?.shell === 'cmd', 'Dependency steps must retain cmd fail-fast semantics');
  for (const step of [setup, installStep, auditStep]) {
    assert(step['continue-on-error'] == null || step['continue-on-error'] === false,
      'Required dependency steps must propagate failure');
    const condition = typeof step.if === 'string' ? step.if.replace(/^\s*\$\{\{\s*|\s*\}\}\s*$/g, '').trim() : step.if;
    assert(condition == null || condition === true || condition === 'true' || condition === 'success()',
      'Required dependency steps must run after preceding success');
  }
  function lines(step) { return step.run.split(/\r?\n/).map(value => value.trim()).filter(value => value && !value.startsWith('#') && !/^rem\b/i.test(value)); }
  function removeGuard(line) {
    assert(/^call npm\.cmd\s+/i.test(line), 'Dependency operation must call npm.cmd');
    assert(/\s+\|\|\s+exit\s+\/b\s+1$/i.test(line), 'Every dependency operation must stop the job on failure');
    return line.replace(/\s+\|\|\s+exit\s+\/b\s+1$/i, '').replace(/^call\s+/i, '');
  }
  const install = lines(installStep).map(line => {
    const command = normalize(removeGuard(line));
    const match = /^npm\.cmd ci --prefix ([^\s]+)$/i.exec(command);
    assert(match, 'Nightly installs must use npm ci with an explicit prefix');
    return match[1];
  });
  assertGroups(install, 'Nightly installation');
  function resolveAudit(command, visited = new Set()) {
    command = normalize(command.trim());
    const direct = /^npm(?:\.cmd)? audit --prefix ([^\s]+) --audit-level=moderate$/i.exec(command);
    if (direct) return [direct[1]];
    const named = /^npm(?:\.cmd)? run (audit:[^\s]+)$/i.exec(command);
    assert(named, 'Unexpected command in dependency audit');
    const script = named[1];
    assert(!visited.has(script), 'Recursive audit script');
    assert(typeof packageJson.scripts?.[script] === 'string', 'Missing named audit script');
    const next = new Set(visited); next.add(script);
    assert(!/[;|\n\r]/.test(packageJson.scripts[script]), 'Audit scripts must chain success with &&');
    return packageJson.scripts[script].split(/\s*&&\s*/).flatMap(value => resolveAudit(value, next));
  }
  const audit = lines(auditStep).flatMap(line => resolveAudit(removeGuard(line)));
  assertGroups(audit, 'Nightly audit');
  return { groups: [...GROUPS], cache, install, audit };
}
function main() {
  const candidatePath = process.argv.find(value => value.startsWith('--workflow='))?.slice('--workflow='.length);
  const workflowText = fs.readFileSync(candidatePath || path.join(repository, '.github/workflows/ci.yml'), 'utf8');
  const packageJson = JSON.parse(fs.readFileSync(path.join(repository, 'package.json'), 'utf8'));
  const result = inspect(workflowText, packageJson);
  const controls = [];
  const expectReject = (name, mutate) => {
    const workflow = yaml.load(workflowText), pkg = structuredClone(packageJson);
    mutate(workflow, pkg);
    assert.throws(() => inspect(yaml.dump(workflow), pkg), undefined, name);
    controls.push({ name, passed: true });
  };
  for (const group of GROUPS) {
    expectReject('missing cache ' + group, workflow => {
      const setup = workflow.jobs.nightly.steps.find(step => step.uses?.startsWith('actions/setup-node@'));
      setup.with['cache-dependency-path'] = setup.with['cache-dependency-path'].split(/\r?\n/).filter(line => normalize(line.trim()) !== group + '/package-lock.json').join('\n');
    });
    expectReject('missing install ' + group, workflow => {
      const step = workflow.jobs.nightly.steps.find(step => step.name === 'Install nightly runtimes');
      step.run = step.run.split(/\r?\n/).filter(line => !normalize(line).includes('--prefix ' + group + ' ')).join('\n');
    });
    expectReject('missing audit ' + group, (workflow, pkg) => {
      const step = workflow.jobs.nightly.steps.find(step => step.name === 'Dependency security audit');
      const direct = step.run.split(/\r?\n/).find(line => normalize(line).includes('--prefix ' + group + ' '));
      if (direct) step.run = step.run.split(/\r?\n/).filter(line => line !== direct).join('\n');
      else {
        const script = Object.keys(pkg.scripts).find(name => name.startsWith('audit:') && normalize(pkg.scripts[name]).includes('--prefix ' + group + ' '));
        assert(script, 'Mutation must locate existing group audit');
        pkg.scripts[script] = pkg.scripts[script].split(/\s*&&\s*/).filter(command => !normalize(command).includes('--prefix ' + group + ' ')).join(' && ');
      }
    });
    for (const stepName of ['Install nightly runtimes', 'Dependency security audit']) expectReject('missing fail-fast ' + stepName + ' ' + group, (workflow, pkg) => {
      const step = workflow.jobs.nightly.steps.find(value => value.name === stepName);
      const script = Object.keys(pkg.scripts).find(name => name.startsWith('audit:') && normalize(pkg.scripts[name]).includes('--prefix ' + group + ' '));
      const found = step.run.split(/\r?\n/).find(line => normalize(line).includes('--prefix ' + group + ' '))
        || step.run.split(/\r?\n/).find(line => script && line.includes('run ' + script + ' '));
      assert(found, 'Mutation must locate operation guard');
      step.run = step.run.replace(found, found.replace(/\s+\|\|\s+exit\s+\/b\s+1\s*$/i, ''));
    });
  }
  expectReject('unsafe audit script continuation', (workflow, pkg) => { pkg.scripts['audit:vendor'] = pkg.scripts['audit:vendor'].replace(' && ', ' & '); });
  expectReject('unexpected cached prefix', workflow => {
    const setup = workflow.jobs.nightly.steps.find(step => step.uses?.startsWith('actions/setup-node@'));
    setup.with['cache-dependency-path'] += '\nunknown/group/package-lock.json';
  });
  for (const stepName of ['Install nightly runtimes', 'Dependency security audit']) {
    for (const [label, value] of [['true', true], ['expression', '${{ true }}']]) expectReject('ignored failure ' + stepName + ' ' + label, workflow => {
      workflow.jobs.nightly.steps.find(step => step.name === stepName)['continue-on-error'] = value;
    });
    for (const condition of [false, '${{ false }}', "github.event_name == 'push'"]) expectReject('skipped dependency ' + stepName + ' ' + String(condition), workflow => {
      workflow.jobs.nightly.steps.find(step => step.name === stepName).if = condition;
    });
  }
  expectReject('ignored nightly job failure', workflow => { workflow.jobs.nightly['continue-on-error'] = true; });
  expectReject('disabled nightly job', workflow => { workflow.jobs.nightly.if = '${{ false }}'; });
  expectReject('disabled dependency cache', workflow => { workflow.jobs.nightly.steps.find(step => step.uses?.startsWith('actions/setup-node@')).if = false; });
  console.log(JSON.stringify({ kind: 'ci-dependency-coverage-regression', passed: true, groups: result.groups.length, negativeControls: controls.length, controls }, null, 2));
}
module.exports = { GROUPS, inspect };
if (require.main === module) main();
