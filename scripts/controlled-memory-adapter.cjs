'use strict';

// Real worker runtime/pool; parent-owned in-memory business receipts only.
const { parentPort } = require('node:worker_threads');
const pending = new Map();
let sequence = 0;
parentPort.on('message', message => {
  if (message?.type !== 'recovery-control-response') return;
  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  if (message.error) entry.reject(Object.assign(new Error(message.error.message), message.error));
  else entry.resolve(message.value);
});
function broker(kind, value = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    parentPort.postMessage({ type: 'recovery-control-request', id, kind, value });
  });
}
exports.createStoreWorkerAdapter = async ({ role }) => ({
  initialize: () => broker('initialize', { role }),
  identity: () => broker('identity'),
  lookupReceipt: request => broker('receipt', request),
  async execute(request) {
    if (request.method === 'mutateAiStore') {
      let response;
      try {
        request.assertCurrent();
        response = await broker('mutation', { operation: request.operation, method: request.method,
          actorKey: request.actorKey, expected: request.expected, context: request.context, args: request.args });
        if (!response.committed) {
          request.assertCurrent();
          throw Object.assign(new Error('Control write rolled back.'), { code: 'CONTROL_ROLLBACK', outcome: 'not-committed' });
        }
        return response;
      } catch (error) {
        if (!response?.committed) error.outcome = 'not-committed';
        throw error;
      }
    }
    if (['queryMutationReceipt', 'queryMaintenanceReceipt'].includes(request.method)) return {
      result: await broker('receipt', { ...request.args[0], maintenance: request.method === 'queryMaintenanceReceipt' }),
      identity: await broker('identity'), committed: false
    };
    if (request.method === 'queryAdminRecoveryStatus') {
      await broker('auth-read', { role, userId: request.args[0] });
      return { result: { configured: true, userId: request.args[0] }, identity: await broker('identity'), committed: false };
    }
    if (request.method === 'queryRuntimeState') return {
      result: { __runtimeOnly: true, users: [], settings: {} }, identity: await broker('identity'), committed: false
    };
    throw Object.assign(new Error('Unexpected control method: ' + request.method), { code: 'CONTROL_METHOD_UNEXPECTED', outcome: 'not-committed' });
  },
  close: () => broker('adapter-close', { role })
});
