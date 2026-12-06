const assert = require("assert/strict");
const {
  RATE_SCALE,
  normalizeRuleVersion,
  calculateCommission,
  calculateMonthlyDelta,
  simulateRuleBoundaries,
  allocateFulfillment,
  resolveRuleVersion,
  businessDate,
  businessPeriod,
  nextNaturalMonth
} = require("../src/shared/customer-commission");

function rule(overrides = {}) {
  return normalizeRuleVersion({
    id: 11,
    ruleId: 3,
    versionNo: 2,
    name: "测试规则",
    currencyCode: "NGN",
    businessTimeZone: "Africa/Lagos",
    type: "order_tier",
    basis: "actual_payment",
    tierAlgorithm: "volume",
    fulfillmentType: "monthly",
    tiers: [
      { minAmount: 0, maxAmount: 1000000, ratePercent: 3 },
      { minAmount: 1000000, maxAmount: 10000000, ratePercent: 5 },
      { minAmount: 10000000, maxAmount: 50000000, ratePercent: 6 },
      { minAmount: 50000000, maxAmount: null, ratePercent: 8 }
    ],
    ...overrides
  });
}

function testTierBoundaries() {
  const target = rule();
  assert.equal(calculateCommission(target, { baseAmount: 999900 }).amount, 30000);
  assert.equal(calculateCommission(target, { baseAmount: 1000000 }).amount, 50000);
  assert.equal(calculateCommission(target, { baseAmount: 10000000 }).amount, 600000);
  assert.equal(calculateCommission(target, { baseAmount: 50000000 }).amount, 4000000);
}

function testProgressiveTier() {
  const target = rule({ tierAlgorithm: "progressive" });
  const result = calculateCommission(target, { baseAmount: 1500000 });
  assert.equal(result.amount, 55000);
  assert.deepEqual(result.segments.map((row) => row.amount), [1000000, 500000]);
}

function testProductRate() {
  const target = rule({ type: "product_rate", tiers: [] });
  const result = calculateCommission(target, {
    lines: [
      { lineId: "a", goodsId: 1, categoryId: 1, amount: 600000, quantity: 3, customerCommissionRate: 0.05 },
      { lineId: "b", goodsId: 2, categoryId: 2, amount: 400000, quantity: 2, customerCommissionRate: 0.03 }
    ]
  });
  assert.equal(result.baseAmount, 1000000);
  assert.equal(result.amount, 42000);
  assert.equal(result.lineDetails.length, 2);
}

function testGoodsScope() {
  const target = rule({
    type: "product_rate",
    tiers: [],
    goodsScope: { includeCategoryIds: [1], excludeGoodsIds: [9] }
  });
  const result = calculateCommission(target, {
    lines: [
      { goodsId: 1, categoryId: 1, amount: 100000, quantity: 1, customerCommissionRate: 0.05 },
      { goodsId: 2, categoryId: 2, amount: 900000, quantity: 1, customerCommissionRate: 0.05 },
      { goodsId: 9, categoryId: 1, amount: 100000, quantity: 1, customerCommissionRate: 0.05 }
    ]
  });
  assert.equal(result.baseAmount, 100000);
  assert.equal(result.amount, 5000);
}

function testComponents() {
  const target = rule({
    type: "custom",
    tiers: [],
    components: [
      { type: "percentage", ratePercent: 2 },
      { type: "per_order", amount: 1000 },
      { type: "per_unit", amount: 100 },
      { type: "bonus", threshold: 100000, amount: 5000 },
      { type: "minimum", amount: 10000 },
      { type: "cap", amount: 30000 }
    ]
  });
  const result = calculateCommission(target, { baseAmount: 500000, quantity: 10 });
  assert.equal(result.amount, 17000);
  assert.equal(result.componentDetails.length, 6);
}

function testComponentOrderIsDeterministic() {
  const target = rule({
    type: "custom",
    tiers: [],
    components: [
      { type: "cap", amount: 20000 },
      { type: "bonus", threshold: 100000, amount: 5000 },
      { type: "minimum", amount: 10000 },
      { type: "per_unit", amount: 100 },
      { type: "percentage", ratePercent: 2 },
      { type: "per_order", amount: 1000 }
    ]
  });
  assert.deepEqual(target.components.map((component) => component.type), [
    "percentage", "per_order", "per_unit", "bonus", "minimum", "cap"
  ]);
  assert.equal(calculateCommission(target, { baseAmount: 500000, quantity: 10 }).amount, 17000);
}

function testBoundarySimulation() {
  const simulations = simulateRuleBoundaries(rule());
  assert.deepEqual(simulations.map((row) => row.baseAmount).slice(0, 4), [0, 999900, 1000000, 1000100]);
  const threshold = simulations.find((row) => row.baseAmount === 1000000);
  assert.equal(threshold.amount, 50000);
  assert.equal(threshold.tierMinAmount, 1000000);
}

function testMonthlyDelta() {
  const target = rule({ type: "monthly_tier" });
  const upgrade = calculateMonthlyDelta(target, { previousBase: 900000, nextBase: 1100000 });
  assert.equal(upgrade.previous.amount, 27000);
  assert.equal(upgrade.next.amount, 55000);
  assert.equal(upgrade.amount, 28000);
  assert.equal(upgrade.upgraded, true);
  const downgrade = calculateMonthlyDelta(target, { previousBase: 1100000, nextBase: 900000 });
  assert.equal(downgrade.amount, -28000);
  assert.equal(downgrade.downgraded, true);
}

function testCurrencyRounding() {
  const ngn = rule({
    type: "custom",
    tiers: [],
    components: [{ type: "percentage", ratePercent: 5 }]
  });
  assert.equal(calculateCommission(ngn, { baseAmount: 1001000 }).amount, 50100);
  const usd = normalizeRuleVersion({
    type: "custom",
    currencyCode: "USD",
    components: [{ type: "percentage", ratePercent: 5 }]
  });
  assert.equal(calculateCommission(usd, { baseAmount: 150 }).amount, 8);
  assert.throws(
    () => normalizeRuleVersion({ type: "order_tier", currencyCode: "NGN", tiers: [
      { minAmount: 0, maxAmount: 150, ratePercent: 3 },
      { minAmount: 150, maxAmount: null, ratePercent: 5 }
    ] }),
    (error) => error.code === "COMMISSION_MONEY_STEP_INVALID"
  );
}

function testFulfillment() {
  assert.deepEqual(allocateFulfillment(50000, rule()), { total: 50000, deduction: 0, wallet: 0, deferred: 50000 });
  assert.deepEqual(
    allocateFulfillment(50000, rule({ fulfillmentType: "instant_deduction" }), { remainingReceivable: 30000 }),
    { total: 50000, deduction: 30000, wallet: 20000, deferred: 0 }
  );
  assert.deepEqual(
    allocateFulfillment(50000, rule({ fulfillmentType: "mixed", deductionPercent: 50 }), { remainingReceivable: 100000 }),
    { total: 50000, deduction: 25000, wallet: 25000, deferred: 0 }
  );
}

function testPriorityAndEffectiveRange() {
  const versions = [
    { ...rule({ id: 1, name: "公司" }) },
    { ...rule({ id: 2, name: "分组" }) },
    { ...rule({ id: 3, name: "客户" }) }
  ];
  const assignments = [
    { id: 1, scopeType: "company", ruleVersionId: 1, effectiveFrom: "2026-01-01" },
    { id: 2, scopeType: "group", groupId: 8, ruleVersionId: 2, effectiveFrom: "2026-01-01" },
    { id: 3, scopeType: "customer", customerId: 9, ruleVersionId: 3, effectiveFrom: "2026-02-01" }
  ];
  assert.equal(resolveRuleVersion(assignments, versions, {
    customerId: 9,
    groupId: 8,
    currencyCode: "NGN",
    at: "2026-03-01"
  }).version.name, "客户");
  assert.equal(resolveRuleVersion(assignments, versions, {
    customerId: 10,
    groupId: 8,
    currencyCode: "NGN",
    at: "2026-03-01"
  }).version.name, "分组");
  assert.equal(resolveRuleVersion(assignments, versions, {
    customerId: 10,
    groupId: 7,
    currencyCode: "NGN",
    at: "2026-03-01"
  }).version.name, "公司");
}

function testValidationAndPeriods() {
  assert.throws(
    () => rule({ tiers: [
      { minAmount: 0, maxAmount: 1000000, ratePercent: 3 },
      { minAmount: 1100000, maxAmount: null, ratePercent: 5 }
    ] }),
    (error) => error.code === "COMMISSION_TIER_INVALID"
  );
  assert.equal(businessDate("2026-08-17T23:30:00Z", "Africa/Lagos"), "2026-08-18");
  assert.equal(businessPeriod("2026-03-01T00:30:00Z", "Africa/Lagos"), "2026-03");
  assert.equal(nextNaturalMonth("2026-12"), "2027-01");
  assert.equal(normalizeRuleVersion({ type: "custom", components: [{ type: "percentage", rateBps: 1 }] }).components[0].rateScale, RATE_SCALE / 10000);
}

function testAdversarialProperties() {
  const progressive = rule({ type: "monthly_tier", tierAlgorithm: "progressive" });
  let seed = 0x5eed1234;
  let previousBase = 0;
  let previousAmount = calculateCommission(progressive, { baseAmount: previousBase }).amount;
  let telescoped = 0;
  for (let index = 0; index < 500; index += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const nextBase = (seed % 600001) * 100;
    const next = calculateCommission(progressive, { baseAmount: nextBase });
    const delta = calculateMonthlyDelta(progressive, { previousBase, nextBase });
    assert.equal(delta.amount, next.amount - previousAmount,
      `月累计差额必须等于累计应得前后差值：${previousBase} -> ${nextBase}`);
    assert.equal(next.amount % 100, 0, "NGN 佣金结果必须始终为 100 的整数倍");
    telescoped += delta.amount;
    previousBase = nextBase;
    previousAmount = next.amount;
  }
  assert.equal(telescoped, previousAmount,
    "任意 500 次升档和降档序列的佣金差额必须望远镜收敛到最终累计应得值");

  let lastAmount = -1;
  for (let baseAmount = 0; baseAmount <= 60_000_000; baseAmount += 123_700) {
    const amount = calculateCommission(progressive, { baseAmount }).amount;
    assert.ok(amount >= lastAmount, `累进佣金不得随计佣基数增加而下降：${baseAmount}`);
    lastAmount = amount;
  }

  for (let index = 0; index < 200; index += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const amount = (seed % 10001) * 100;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const capacity = (seed % 10001) * 100;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const deductionPercent = seed % 101;
    const fulfillment = allocateFulfillment(amount, rule({
      fulfillmentType: "mixed",
      deductionPercent
    }), { remainingReceivable: capacity });
    assert.equal(fulfillment.total, amount);
    assert.equal(fulfillment.deduction + fulfillment.wallet + fulfillment.deferred, amount,
      "兑现拆分必须严格守恒");
    assert.ok(fulfillment.deduction <= capacity,
      "当单抵扣不得超过订单剩余应收");
  }

  const invalidTierCases = [
    [{ minAmount: 100, maxAmount: null, ratePercent: 5 }],
    [{ minAmount: 0, maxAmount: 1000, ratePercent: 3 }, { minAmount: 900, maxAmount: null, ratePercent: 5 }],
    [{ minAmount: 0, maxAmount: 1000, ratePercent: 3 }],
    [{ minAmount: 0, maxAmount: null, ratePercent: -1 }],
    [{ minAmount: 0, maxAmount: null, ratePercent: 101 }]
  ];
  for (const tiers of invalidTierCases) {
    assert.throws(() => normalizeRuleVersion({ type: "order_tier", currencyCode: "NGN", tiers }),
      (error) => ["COMMISSION_TIER_INVALID", "COMMISSION_RULE_INVALID"].includes(error.code));
  }
  assert.throws(() => calculateCommission(rule(), { baseAmount: -100 }),
    (error) => error.code === "COMMISSION_RULE_INVALID");
  assert.throws(() => calculateCommission(rule(), { baseAmount: Number.MAX_SAFE_INTEGER + 1 }),
    (error) => error.code === "COMMISSION_RULE_INVALID");
  assert.throws(() => calculateCommission(rule(), { baseAmount: Number.NaN }),
    (error) => error.code === "COMMISSION_RULE_INVALID");
}

function run() {
  testTierBoundaries();
  testProgressiveTier();
  testProductRate();
  testGoodsScope();
  testComponents();
  testComponentOrderIsDeterministic();
  testBoundarySimulation();
  testMonthlyDelta();
  testCurrencyRounding();
  testFulfillment();
  testPriorityAndEffectiveRange();
  testValidationAndPeriods();
  testAdversarialProperties();
  console.log("customer commission engine tests passed");
}

run();
