'use strict';
const fs = require('node:fs');
const path = require('node:path');
const real = require('../../src/store/worker-adapter');
async function createStoreWorkerAdapter(configuration) {
  const adapter = await real.createStoreWorkerAdapter(configuration);
  const root = configuration.environment.snapshotTestDirectory;
  return { ...adapter, async execute(request) {
    let fault;
    const control = path.join(root, 'snapshot-fault.json');
    if (request.method === 'createReportReadSnapshot' && fs.existsSync(control)) {
      fault = JSON.parse(fs.readFileSync(control, 'utf8')); fs.unlinkSync(control);
    }
    const response = await adapter.execute(request);
    if (fault) {
      fs.writeFileSync(path.join(root, 'snapshot-created.json'), JSON.stringify({ mode: fault.mode,
        handle: response.result.handle, workDirectory: request.args[0].workDirectory }));
      if (fault.mode === 'block-after-snapshot') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
      else while (!fs.existsSync(path.join(root, 'release-snapshot'))) await new Promise(resolve => setTimeout(resolve, 5));
    }
    return response;
  } };
}
module.exports = { createStoreWorkerAdapter };
