'use strict';
// Independent verification is deliberately outside the application and outside
// the UI timing window. A source-table scan must also leave the controller's
// memory/progress consumers running while a large fixture is checked.
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const path = require('node:path');
function queryFixtureSql(file, sql, values = []) {
  const worker = new Worker(__filename, { workerData: { file: path.resolve(file), sql, values },
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 } });
  return new Promise((resolve, reject) => {
    let result, failure, received = false;
    const timer = setTimeout(() => { failure = new Error('Independent source SQL exceeded five minutes'); worker.terminate(); }, 5 * 60 * 1000);
    worker.on('message', message => {
      received = true;
      if (message.error) failure = Object.assign(new Error(message.error.message), { code: message.error.code });
      else result = message.rows;
    });
    worker.on('error', error => { failure = error; });
    worker.on('exit', code => {
      clearTimeout(timer);
      if (failure || code !== 0 || !received) reject(failure || new Error('Independent SQL worker ended without a result'));
      else resolve(result);
    });
  });
}
if (!isMainThread) {
  let db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(workerData.file, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=5000');
    const rows = []; let bytes = 0;
    for (const row of db.prepare(workerData.sql).iterate(...workerData.values)) {
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (rows.length >= 2000 || bytes > 4 * 1024 * 1024) throw new Error('Independent SQL must return bounded verification data');
      rows.push({ ...row });
    }
    parentPort.postMessage({ rows });
  } catch (error) { parentPort.postMessage({ error: { message: error.message, code: error.code } }); }
  finally { db?.close(); parentPort.close(); }
}
module.exports = { queryFixtureSql };
