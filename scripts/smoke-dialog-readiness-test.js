'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const file = path.resolve(__dirname, 'smoke-test.js');
const source = fs.readFileSync(file, 'utf8');
const start = source.indexOf('async function autoAcceptAppDialogs(page) {');
const end = source.indexOf('\nasync function closePrintPopup(', start);
assert(start >= 0 && end > start, 'Exercise the actual smoke dialog helper');

async function fixture() {
  const timers = [], observers = [];
  const state = { visible: true, clicks: 0 };
  const button = {
    disabled: true, isConnected: true,
    click() { if (!this.disabled && this.isConnected && state.visible) { state.clicks++; state.visible = false; } }
  };
  const backdrop = { querySelector: () => button };
  const document = { body: {}, querySelector: () => state.visible ? backdrop : null };
  const context = vm.createContext({
    window: {}, document,
    setTimeout: callback => { timers.push(callback); },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe(_target, options) { this.options = options; observers.push(this); }
    }
  });
  vm.runInContext(source.slice(start, end) + '\nthis.install = autoAcceptAppDialogs;', context);
  await context.install({ on() {}, evaluate: async callback => callback() });
  const drain = () => { while (timers.length) timers.shift()(); };
  const mutate = attributeName => {
    for (const observer of observers) {
      if (!observer.options.attributeFilter || observer.options.attributeFilter.includes(attributeName)) observer.callback([{ type: 'attributes', attributeName }]);
    }
  };
  return { state, button, drain, mutate };
}

(async () => {
  const checks = [];
  async function check(name, run) { await run(); checks.push(name); }
  await check('disabled confirmation stays pending', async () => {
    const h = await fixture(); h.drain(); assert.equal(h.state.clicks, 0); assert(h.state.visible);
  });
  await check('readiness without another class change accepts once', async () => {
    const h = await fixture(); h.drain(); h.button.disabled = false; h.mutate('disabled'); h.drain();
    assert.equal(h.state.clicks, 1, 'The real readiness callback enables buttons after the opening class mutation');
    assert.equal(h.state.visible, false);
  });
  await check('hidden dialog cannot receive delayed click', async () => {
    const h = await fixture(); h.drain(); h.button.disabled = false; h.mutate('disabled'); h.mutate('class'); h.state.visible = false; h.drain();
    assert.equal(h.state.clicks, 0);
  });
  await check('disconnected confirmation cannot receive delayed click', async () => {
    const h = await fixture(); h.drain(); h.button.disabled = false; h.mutate('disabled'); h.mutate('class'); h.button.isConnected = false; h.drain();
    assert.equal(h.state.clicks, 0);
  });
  await check('duplicate readiness observations do not double confirm', async () => {
    const h = await fixture(); h.drain(); h.button.disabled = false; h.mutate('disabled'); h.mutate('class'); h.mutate('disabled'); h.drain();
    assert.equal(h.state.clicks, 1);
  });
  console.log(JSON.stringify({ passed: true, checks: checks.length, cases: checks, sourceSha256: crypto.createHash('sha256').update(source).digest('hex') }));
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
