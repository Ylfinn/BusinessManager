'use strict';

// The user lowered the release capacity target to 200,000 orders on 2026-10-15.
// Timing, distribution, history and stability gates are unchanged.
const ORDER_TIERS = Object.freeze([100000, 200000]);
function isScaleTier(orders) { return ORDER_TIERS.includes(orders); }
function minimumFreeBytes(orders) {
  if (!isScaleTier(orders)) throw new Error('Only the agreed 100,000 / 200,000 order tiers are supported');
  // A preflight floor only. The coordinator must also reserve the measured
  // fixture size, a complete backup, restore workspace and OS free space.
  return (orders === 200000 ? 30 : 20) * 1024 ** 3;
}
module.exports = { ORDER_TIERS, isScaleTier, minimumFreeBytes };
