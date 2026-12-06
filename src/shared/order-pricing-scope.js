const { AsyncLocalStorage } = require('node:async_hooks');
const scope = new AsyncLocalStorage();

// Only the SQLite transaction creates this proposal after checking the actor,
// source snapshot and preview fingerprint. No payload flag grants this scope.
function withOrderPricingProposal(proposal, callback) {
  if (!proposal || typeof callback !== 'function') throw new TypeError('Missing verified order pricing proposal');
  return scope.run(proposal, callback);
}
function currentOrderPricingProposal() { return scope.getStore() || null; }
module.exports = { withOrderPricingProposal, currentOrderPricingProposal };
