'use strict';
const fs = require('node:fs'), path = require('node:path');
const { spawn } = require('node:child_process');
const { captureSource, hashFile } = require('./release-source-snapshot');
const COMMANDS = Object.freeze({
  'syntax-main': ['node', '--check', 'src/main.js'],
  'syntax-store': ['node', '--check', 'src/store.js'],
  'syntax-mobile': ['node', '--check', 'src/mobile-server.js'],
  brand: ['npm', 'run', 'audit:brand-namespace'],
  smoke: ['npm', 'run', 'test:smoke'],
  full: ['npm', 'run', 'test:full'],
  mobile: ['npm', 'run', 'test:mobile'],
  stress100k: ['npm', 'run', 'test:stress:max']
});
async function recordCommand(commandId, output, repository = path.resolve(__dirname, '..')) {
  const command = COMMANDS[commandId];
  if (!command || !output) throw new Error('Required: --command=<known check> --output=<new result.json>');
  const file = path.resolve(output), log = file.replace(/\.json$/i, '') + '.log';
  if (fs.existsSync(file) || fs.existsSync(log)) throw new Error('Use new command evidence paths; existing evidence is preserved.');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const record = { format: 1, kind: 'release-command-result', commandId, command, startedAt: new Date().toISOString(),
    sourceBefore: captureSource(repository), passed: false };
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
  const fd = fs.openSync(log, 'wx'), started = performance.now();
  let logError;
  try {
    const useNpm = command[0] === 'npm', windowsNpm = useNpm && process.platform === 'win32';
    const executable = windowsNpm ? process.env.ComSpec || 'cmd.exe' : useNpm ? 'npm' : process.execPath;
    const args = windowsNpm ? ['/d', '/s', '/c', 'npm.cmd ' + command.slice(1).join(' ')] : command.slice(1);
    record.exitCode = await new Promise(resolve => {
      const child = spawn(executable, args, { cwd: repository, env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const write = (data, target) => {
        target.write(data);
        if (!logError) try { fs.writeSync(fd, data); }
        catch (error) {
          logError = error;
          if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
          else child.kill('SIGTERM');
        }
      };
      child.stdout.on('data', data => write(data, process.stdout)); child.stderr.on('data', data => write(data, process.stderr));
      child.once('error', error => { record.error = error.message; resolve(null); });
      child.once('close', (code, signal) => { record.signal = signal; resolve(code); });
    });
    if (logError) throw logError;
  } catch (error) { record.error = error.message; }
  finally {
    fs.closeSync(fd);
    record.durationMs = performance.now() - started; record.completedAt = new Date().toISOString();
    record.sourceAfter = captureSource(repository);
    record.log = { path: path.basename(log), sha256: hashFile(log) };
    record.passed = record.exitCode === 0 && !record.error && record.sourceBefore.sha256 === record.sourceAfter.sha256;
    fs.writeFileSync(file, JSON.stringify(record, null, 2) + '\n');
  }
  return record;
}
module.exports = { COMMANDS, recordCommand };
if (require.main === module) {
  const arg = name => process.argv.find(value => value.startsWith('--' + name + '='))?.slice(name.length + 3);
  recordCommand(arg('command'), arg('output')).then(record => { if (!record.passed) process.exitCode = 1; })
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
