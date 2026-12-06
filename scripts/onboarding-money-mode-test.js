'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
const moneyApi = require('../src/shared/money');
const extract = name => { const found = source.match(new RegExp('(?:async )?function ' + name + '\\([^]*?\\n\\}')); assert(found, name); return found[0]; };
const mode = source.match(/function moneyV2\(\) \{[^\r\n]*\}/); assert(mode);
const money = source.match(/const money = \([^]*?\n\};/); assert(money);
const rounding = source.match(/const roundGoodsPrice = \([^]*?\n\};/); assert(rounding);
const discount = source.match(/const goodsDiscountValue = [^\r\n]+/); assert(discount);
for (const currency of ['NGN', 'USD']) {
  const original = { __revision: 19, configs: [{ code: 'currency_code', value: currency }], settings: { amountFormatVersion: 2, orderPricingVersion: 2, ledgerGeneration: 'live-generation' },
    roles: [{ id: 1, name: 'Administrator', permissions: ['original'] }], goods: [{ id: 55, price: 50000 }] };
  const originalJson = JSON.stringify(original);
  const state = { data: original, currentUser: { id: 1, roleId: 1, username: 'admin' }, onboardingSandbox: { active: true, scenario: 'advanced-commission' } };
  const context = { state, window: { BusinessMoney: moneyApi, BusinessMoneyProtocol: { version: 2, contextEpoch: 9 } },
    currentRole: () => original.roles[0], emptyRuntimeState: () => ({}), clone: value => JSON.parse(JSON.stringify(value)), text: value => String(value ?? ''),
    currencyCode: () => currency, normalizeCurrencyCode: code => String(code || currency), allRendererPermissionIds: () => ['demo'],
    nowDateTime: () => '2026-10-15 12:00:00', DEFAULT_SALES_COMMISSION_RATE: .03, UNKNOWN_SIZE: 'unknown',
    ONBOARDING_SANDBOX_CATEGORY_IDS: { root: 10, commission: 11, zero: 12 }, ONBOARDING_SANDBOX_GOODS_IDS: { commission: 101, zero: 102 },
    onboardingSandboxStageFromData: () => 0,
    boundedNumber(value, { min = 0, max = Infinity, fallback = 0 } = {}) { const number = Number(value); return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback; } };
  vm.createContext(context);
  vm.runInContext(mode[0] + '\n' + money[0] + '\n' + discount[0] + '\n' + rounding[0] + '\n'
    + ['onboardingSandboxActive', 'onboardingSandboxAdvanced', 'createOnboardingCoreSandboxData', 'createOnboardingAdvancedSandboxData',
      'createOnboardingSandboxData', 'documentCurrencyCode', 'currencyMoneyStepFor', 'goodsOriginalPrice', 'goodsDiscountedPrice', 'normalizeGoodsPricing',
      'moneyInputText', 'readMoneyInput', 'validateOnboardingSandboxOrderItems'].map(extract).join('\n') + '\nglobalThis.formatAmount = money;', context);
  const demo = context.createOnboardingSandboxData(); state.data = demo;
  for (const goods of demo.goods) context.normalizeGoodsPricing(goods);
  assert.deepEqual(Array.from(demo.goods, row => row.price), [100, 100], currency + ': advertised tutorial prices remain 100 major units');
  assert.equal(context.formatAmount(100, currency), '100', currency + ': tutorial amount displays the amount described by the lesson');
  assert.equal(context.readMoneyInput({ value: '100', dataset: {} }, currency), 100, currency + ': lesson input and lesson validation use the same unit');
  assert.equal(context.validateOnboardingSandboxOrderItems(demo.goods.map(row => ({ goodsId: row.id, unitPrice: row.price, quantity: 1 }))), '');
  assert.equal(context.window.BusinessMoneyProtocol.version, 2, 'The actual protocol is not downgraded or mutated by a tutorial');
  state.onboardingSandbox = null; state.data = original;
  assert.equal(context.moneyV2(), true, 'Leaving the tutorial restores live V2 behavior immediately');
  assert.equal(context.readMoneyInput({ value: '100', dataset: {} }, currency), 10000);
  assert.equal(context.formatAmount(100, currency), '1');
  assert.equal(JSON.stringify(original), originalJson, 'Tutorial normalization never mutates the live ledger snapshot');
}
console.log('ONBOARDING_MONEY_MODE_PASS (NGN/USD V2 entry, tutorial factory/price/display/input/validation, live mode restoration)');
