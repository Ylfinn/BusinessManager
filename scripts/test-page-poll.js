'use strict';
const { expect } = require('../vendor/test-runner/node_modules/playwright/test');

// waitForFunction checks a predicate's immediate return value. An async
// predicate returns a truthy Promise even when it eventually resolves false.
// Await each page evaluation before deciding whether the condition is met.
async function waitForAsyncPagePredicate(page, predicate, argument, { timeout = 10000 } = {}) {
  await expect.poll(() => page.evaluate(predicate, argument), { timeout, intervals: [16] }).toBe(true);
}

async function waitForRenderedPage(page, title, { timeout = 15000 } = {}) {
  await page.waitForFunction(expected => {
    const pageNode = document.querySelector('.page');
    return typeof state !== 'undefined' && Boolean(pageNode)
      && document.querySelector('#pageTitle')?.textContent.includes(expected)
      && !pageNode.classList.contains('page-transition-pending')
      && pageNode.getAttribute('aria-busy') !== 'true'
      && (!state.tableVisibleModuleId || state.tableVisibleModuleId === state.activeModuleId);
  }, title, { timeout });
}

module.exports = { waitForAsyncPagePredicate, waitForRenderedPage };
