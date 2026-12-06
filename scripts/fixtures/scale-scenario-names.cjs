'use strict';
// Shared by real UI drivers and the release verifier; importing the inventory
// must not launch a browser or require an installed GUI runtime.
const SCENARIOS = Object.freeze(['pending-first-page', 'pending-last-page', 'orders-hot-first-page', 'orders-hot-last-page', 'order-detail', 'long-payment-detail',
  'daily-sales-hot-day', 'customer-arrears', 'order-create', 'order-payment', 'zero-collection', 'historical-order-edit', 'linked-return']);
module.exports = { SCENARIOS };
