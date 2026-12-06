const assert = require("assert/strict");
const fs = require("fs");
const Module = require("module");
const { uniqueTestDir, removeDir } = require("./test-paths");
const { businessDate } = require("../src/shared/customer-commission");
const { localDateStamp } = require("../src/shared/local-time");

const testUserData = uniqueTestDir("test-customer-commission-adversarial");
removeDir(testUserData);
fs.mkdirSync(testUserData, { recursive: true });
process.env.BUSINESS_MANAGER_USER_DATA = testUserData;
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "1";
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = "1";

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") return { app: { getPath: () => testUserData } };
  return originalLoad.call(this, request, parent, isMain);
};

const {
  loadState,
  saveState,
  mutateActionInDatabase,
  mutateFinanceInDatabase,
  mutateCustomerCommissionInDatabase,
  mutateDesktopOrderCreateInDatabase,
  mutateOrderPaymentInDatabase,
  queryDatabaseList
} = require("../src/store");

const today = businessDate(new Date(), "Africa/Lagos");
// Finance timestamps are normalized in the process local timezone, while
// commission effective dates use the configured business timezone. Keep the
// fixture dates separate so a UTC/local midnight cannot make a valid payment
// appear earlier than the account opening date.
const financeToday = localDateStamp();
const [todayYear, todayMonth] = today.split("-").map(Number);
const nextMonthDate = new Date(Date.UTC(todayYear, todayMonth, 1));
const nextMonthStart = `${nextMonthDate.getUTCFullYear()}-${String(nextMonthDate.getUTCMonth() + 1).padStart(2, "0")}-01`;

function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

async function stateOrder(orderNo) {
  return (await loadState()).orders.find((row) => row.orderNo === orderNo);
}

async function createCustomer(name, salesRep) {
  await mutateActionInDatabase("desktop-customer-save", {
    name,
    phone: "08000000000",
    address: "Commission adversarial test",
    salesRep,
    actor: "commission_adversarial"
  });
  const customer = (await loadState()).customers.find((row) => row.name === name);
  assert.ok(customer, `客户 ${name} 应成功创建`);
  return customer;
}

async function assignCustomerRule(customerId, name, ratePercent, overrides = {}) {
  const effectiveFrom = overrides.effectiveFrom || today;
  const ruleOverrides = { ...overrides };
  delete ruleOverrides.effectiveFrom;
  const draft = await mutateCustomerCommissionInDatabase("desktop-commission-rule-save", {
    name,
    type: "order_tier",
    currencyCode: "NGN",
    basis: "actual_payment",
    tierAlgorithm: "volume",
    fulfillmentType: "monthly",
    tiers: [{ minAmount: 0, maxAmount: null, ratePercent }],
    actorUsername: "commission_adversarial",
    ...ruleOverrides
  });
  await mutateCustomerCommissionInDatabase("desktop-commission-rule-activate", {
    versionId: draft.versionId,
    effectiveFrom,
    reason: "对抗测试启用规则",
    actorUsername: "commission_adversarial"
  });
  await mutateCustomerCommissionInDatabase("desktop-commission-assignment-save", {
    versionId: draft.versionId,
    scopeType: "customer",
    customerId,
    effectiveFrom,
    reason: "对抗测试分配客户规则",
    actorUsername: "commission_adversarial"
  });
  return draft;
}

async function createOrder(customer, salesRep, items, orderDate = today) {
  return (await mutateDesktopOrderCreateInDatabase({
    customer,
    salesRep,
    date: `${orderDate} 10:00:00`,
    items,
    actor: "commission_adversarial"
  })).order;
}

async function collect(orderNo, parts, extra = {}) {
  return mutateOrderPaymentInDatabase({
    orderNo,
    parts,
    method: "现金",
    source: "订单收款",
    collection: true,
    actor: "commission_adversarial",
    actorUsername: "commission_adversarial",
    ...extra
  });
}

async function ledgerForCustomer(customerId) {
  const result = await queryDatabaseList({
    module: "commissionLedger",
    page: 1,
    pageSize: 500,
    filters: { customerId }
  });
  return result.rows || [];
}

async function financeAccount(accountId) {
  const result = await queryDatabaseList({
    module: "financeAccounts",
    page: 1,
    pageSize: 20,
    filters: { accountId }
  });
  return result.rows?.[0];
}

async function updateGoods(goods, changes) {
  await mutateActionInDatabase("desktop-goods-save", {
    ...goods,
    ...changes,
    actor: "commission_adversarial"
  });
  return (await loadState()).goods.find((row) => number(row.id) === number(goods.id));
}

async function testRuleVersionLock(salesRep, goods) {
  const customer = await createCustomer("规则版本锁定客户", salesRep);
  const oldRule = await assignCustomerRule(customer.id, "旧规则 5%", 5);
  const oldOrder = await createOrder(customer.name, salesRep, [{ goodsId: goods.id, quantity: 1 }]);
  const futureRule = await assignCustomerRule(customer.id, "新规则 8%", 8, { effectiveFrom: nextMonthStart });
  const futureOrder = await createOrder(customer.name, salesRep, [{ goodsId: goods.id, quantity: 1 }], nextMonthStart);

  const oldResult = await collect(oldOrder.orderNo, { cashAmount: 1_000_000 }, {
    commissionRuleVersionId: futureRule.versionId,
    commissionAmount: 9_999_999,
    commissionEventKey: "renderer-forged-event-key",
    commissionPeriod: "1900-01",
    time: "1900-01-01 00:00:00"
  });
  assert.equal(number(oldResult.commission.rule.id), number(oldRule.versionId),
    "旧订单收款必须继续使用创建时绑定的旧规则版本");
  assert.equal(number(oldResult.commission.calculation.amount), 50_000,
    "渲染器伪造的新规则版本和佣金金额不得改写旧订单佣金");
  assert.notEqual(oldResult.paymentRecord.commissionEventKey, "renderer-forged-event-key",
    "佣金事件键必须由可信事务生成");
  assert.notEqual(oldResult.paymentRecord.commissionPeriod, "1900-01",
    "佣金周期必须由可信收款时间生成");

  const futureResult = await collect(futureOrder.orderNo, { cashAmount: 1_000_000 });
  assert.equal(number(futureResult.commission.rule.id), number(futureRule.versionId),
    "新生效日期创建的订单必须绑定新规则版本");
  assert.equal(number(futureResult.commission.calculation.amount), 80_000);

  const ledgerBeforeReplay = await ledgerForCustomer(customer.id);
  const orderBeforeReplay = await stateOrder(oldOrder.orderNo);
  const auditCountBeforeReplay = (await loadState()).auditLog.length;
  await assert.rejects(() => collect(oldOrder.orderNo, { cashAmount: 100 }),
    "已结清订单的重复收款必须被拒绝");
  const ledgerAfterReplay = await ledgerForCustomer(customer.id);
  const orderAfterReplay = await stateOrder(oldOrder.orderNo);
  assert.equal(ledgerAfterReplay.length, ledgerBeforeReplay.length,
    "重复收款失败不得追加佣金账本事件");
  assert.equal(orderAfterReplay.paymentRecords.length, orderBeforeReplay.paymentRecords.length,
    "重复收款失败不得追加付款记录");
  assert.equal((await loadState()).auditLog.length, auditCountBeforeReplay,
    "重复收款失败不得写入成功审计记录");
}

async function testProductSnapshots(salesRep, baseGoods) {
  let highRateGoods = await updateGoods(baseGoods, {
    originalPrice: 500_000,
    price: 500_000,
    discount: 1,
    customerCommissionRate: 0.05,
    stock: Math.max(200, number(baseGoods.stock))
  });
  let lowRateGoods = (await loadState()).goods.find((row) => number(row.id) !== number(highRateGoods.id));
  assert.ok(lowRateGoods, "测试数据必须包含第二个真实 SKU");
  lowRateGoods = await updateGoods(lowRateGoods, {
    originalPrice: 500_000,
    price: 500_000,
    discount: 1,
    customerCommissionRate: 0.03,
    stock: Math.max(200, number(lowRateGoods.stock))
  });
  const customer = await createCustomer("商品快照客户", salesRep);
  await assignCustomerRule(customer.id, "商品独立比例", 0, {
    type: "product_rate",
    tiers: []
  });
  const order = await createOrder(customer.name, salesRep, [
    { goodsId: highRateGoods.id, quantity: 1 },
    { goodsId: lowRateGoods.id, quantity: 1 }
  ]);
  assert.equal(number(order.payableAmount), 1_000_000,
    "商品快照测试必须建立 100 万成交额的真实订单夹具");

  highRateGoods = await updateGoods(highRateGoods, { customerCommissionRate: 0.09 });
  lowRateGoods = await updateGoods(lowRateGoods, { customerCommissionRate: 0.09 });
  const first = await collect(order.orderNo, { cashAmount: 500_000 }, { collection: false });
  const second = await collect(order.orderNo, { cashAmount: 500_000 });
  assert.equal(number(first.commission.calculation.amount), 20_000,
    "首笔 50% 收款必须按订单行历史 5%/3% 快照计佣");
  assert.equal(number(second.commission.calculation.amount), 20_000,
    "商品比例修改后第二笔收款仍必须沿用订单行快照");
  assert.equal((await ledgerForCustomer(customer.id))
    .reduce((sum, row) => sum + number(row.earnedAmount), 0), 40_000,
  "分次收清后的商品佣金必须等于 50 万×5% + 50 万×3%");
  const paidOrder = await stateOrder(order.orderNo);
  assert.ok(paidOrder.paymentRecords.every((record) => number(record.allocations
    .reduce((sum, row) => sum + number(row.commissionEarned), 0)) === 20_000),
  "每次付款的订单行分摊必须与账本佣金一致");

  return { customer, highRateGoods, historicalName: customer.name };
}

async function testCustomerRenameBlocked(context) {
  const { customer, historicalName } = context;
  const renamedName = "商品快照客户（已改名）";
  const ledgerBefore = await ledgerForCustomer(customer.id);
  const currentCustomer = (await loadState()).customers.find((row) => number(row.id) === number(customer.id));
  await assert.rejects(
    () => mutateActionInDatabase("desktop-customer-save", {
      ...currentCustomer,
      name: renamedName,
      actor: "commission_adversarial"
    }),
    (error) => error?.code === "MUTATION_DEPENDENCY_BLOCKED" && error.message.includes("无法修改客户名称"),
    "已有订单的客户必须拒绝改名"
  );
  const historicalLedger = await ledgerForCustomer(customer.id);
  assert.ok(historicalLedger.every((row) => row.customerNameSnapshot === historicalName),
    "被拒绝的客户改名不得改写既有佣金账本姓名快照");
  assert.deepEqual(historicalLedger, ledgerBefore,
    "被拒绝的客户改名不得新增或修改佣金账本事件");
  const customerAfter = (await loadState()).customers.find((row) => number(row.id) === number(customer.id));
  assert.equal(customerAfter.name, historicalName,
    "已有订单的客户改名失败后必须保留原姓名");
}

async function testFinanceRollback(salesRep, goods) {
  const accountResult = await mutateFinanceInDatabase("desktop-finance-account-save", {
    name: "佣金原子回滚银行",
    accountType: "bank",
    bankName: "Atomic Bank",
    accountNumber: "0000000001",
    currency: "NGN",
    openingDate: financeToday,
    openingBalance: 0,
    actor: "commission_adversarial"
  });
  const accountId = number(accountResult.account?.id || accountResult.id);
  assert.ok(accountId > 0, "资金账户必须成功创建");
  await mutateFinanceInDatabase("desktop-finance-link-toggle", {
    enabled: 1,
    defaultCurrency: "NGN",
    actor: "commission_adversarial"
  });

  const customer = await createCustomer("资金回滚客户", salesRep);
  await assignCustomerRule(customer.id, "资金回滚 5%", 5);
  const order = await createOrder(customer.name, salesRep, [{ goodsId: goods.id, quantity: 1 }]);
  const accountBefore = await financeAccount(accountId);
  const auditCountBefore = (await loadState()).auditLog.length;
  await assert.rejects(() => collect(order.orderNo, { cashAmount: 1_000_000 }, {
    method: "转账",
    financeAllocations: [{ accountId, amount: 999_900 }]
  }), /资金分配合计/,
  "资金分配不守恒必须拒绝整个收款事务");

  const rejectedOrder = await stateOrder(order.orderNo);
  const accountAfterReject = await financeAccount(accountId);
  assert.equal(number(rejectedOrder.paidAmount), 0,
    "资金分配失败不得改变订单已付金额");
  assert.equal(rejectedOrder.paymentRecords.length, 0,
    "资金分配失败不得保存付款记录");
  assert.equal((await ledgerForCustomer(customer.id)).length, 0,
    "资金分配失败不得保存佣金账本事件");
  assert.equal(number(accountAfterReject.balance), number(accountBefore.balance),
    "资金分配失败不得改变资金账户余额");
  assert.equal(number(accountAfterReject.transactionCount), number(accountBefore.transactionCount),
    "资金分配失败不得创建资金流水");
  assert.equal((await loadState()).auditLog.length, auditCountBefore,
    "资金分配失败不得留下成功审计记录");

  const accepted = await collect(order.orderNo, { cashAmount: 1_000_000 }, {
    method: "转账",
    financeAllocations: [{ accountId, amount: 1_000_000 }]
  });
  assert.equal(number(accepted.commission.calculation.amount), 50_000);
  const accountAfterSuccess = await financeAccount(accountId);
  assert.equal(number(accountAfterSuccess.balance), number(accountBefore.balance) + 1_000_000);
  assert.equal(number(accountAfterSuccess.transactionCount), number(accountBefore.transactionCount) + 1);
  assert.equal((await ledgerForCustomer(customer.id)).length, 1,
    "修正后的成功重试必须只生成一条佣金事件");
}

(async () => {
  try {
    const failures = [];
    const runScenario = async (name, scenario) => {
      try {
        await scenario();
        console.log(`COMMISSION_ADVERSARIAL_SCENARIO_PASS ${name}`);
      } catch (error) {
        failures.push({ name, error });
        console.error(`COMMISSION_ADVERSARIAL_SCENARIO_FAIL ${name}: ${error.message}`);
      }
    };
    const initial = await loadState();
    await saveState(initial);
    let state = await loadState();
    const salesRep = state.salesReps[0]?.name || "李多鱼";
    let goods = state.goods[0];
    assert.ok(goods, "测试数据必须包含商品");
    goods = await updateGoods(goods, {
      originalPrice: 1_000_000,
      price: 1_000_000,
      stock: Math.max(500, number(goods.stock)),
      customerCommissionRate: 0.05
    });

    await runScenario("rule-version-lock-and-replay", () => testRuleVersionLock(salesRep, goods));
    let renameContext = null;
    await runScenario("product-rate-snapshots", async () => {
      renameContext = await testProductSnapshots(salesRep, goods);
    });
    if (renameContext) {
      await runScenario("customer-rename-history-snapshot", () => testCustomerRenameBlocked(renameContext));
    }
    state = await loadState();
    goods = await updateGoods(state.goods.find((row) => number(row.id) === number(goods.id)), {
      originalPrice: 1_000_000,
      price: 1_000_000,
      stock: Math.max(500, number(goods.stock)),
      customerCommissionRate: 0.05
    });
    await runScenario("finance-commission-atomic-rollback", () => testFinanceRollback(salesRep, goods));
    if (failures.length) {
      throw new Error(failures.map(({ name, error }) => `${name}: ${error.message}`).join("\n"));
    }
    console.log("CUSTOMER_COMMISSION_ADVERSARIAL_TEST_PASS");
  } finally {
    removeDir(testUserData);
  }
})().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
