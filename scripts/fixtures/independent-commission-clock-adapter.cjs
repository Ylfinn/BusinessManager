'use strict';
const { createStoreWorkerAdapter } = require('../../src/store/worker-adapter');
async function createStoreWorkerAdapterWithClock(configuration) {
  const RealDate = Date;
  const instant = configuration.environment.independentCommissionClock;
  if (typeof instant !== 'string' || !Number.isFinite(RealDate.parse(instant))) throw new Error('Independent commission clock is missing.');
  // Business timestamps are deterministic; RPC deadlines and timers keep the
  // real monotonic wall time. All database actions remain production actions.
  global.Date = class IndependentBusinessDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [instant])); }
    static now() { return RealDate.now(); }
  };
  return createStoreWorkerAdapter(configuration);
}
module.exports = { createStoreWorkerAdapter: createStoreWorkerAdapterWithClock };
