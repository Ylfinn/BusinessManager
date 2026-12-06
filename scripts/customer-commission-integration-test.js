const fs = require("fs");
const Module = require("module");
const path = require("path");
const assert = require("assert/strict");
const { uniqueTestDir, removeDir } = require("./test-paths");
const { businessDate } = require("../src/shared/customer-commission");

const testUserData = uniqueTestDir("test-customer-commission-integration");
removeDir(testUserData);
fs.mkdirSync(testUserData, { recursive: true });
process.env.BUSINESS_MANAGER_USER_DATA = testUserData;
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "1";
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = "1";

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") {
    return { app: { getPath: () => testUserData } };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const {
  loadState,
  saveState,
  mutateActionInDatabase,
  mutateCustomerCommissionInDatabase,
  mutateDesktopOrderCreateInDatabase,
  mutateOrderPaymentInDatabase,
  queryDatabaseList,
  queryDatabaseStats
} = require("../src/store");

const today = businessDate(new Date(), "Africa/Lagos");
const [todayYear, todayMonth] = today.split("-").map(Number);
const nextMonthDate = new Date(Date.UTC(todayYear, todayMonth, 1));
const nextMonthStart = `${nextMonthDate.getUTCFullYear()}-${String(nextMonthDate.getUTCMonth() + 1).padStart(2, "0")}-01`;

function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

async function createCustomer(name, salesRep) {
  await mutateActionInDatabase("desktop-customer-save", {
    name,
    phone: "08000000000",
    address: "Commission integration test",
    salesRep,
    actor: "commission_test"
  });
  const state = await loadState();
  const customer = state.customers.find((row) => row.name === name);
  assert.ok(customer, `客户 ${name} 应成功创建`);
  return customer;
}

async function assignCustomerRule(customerId, name, overrides = {}) {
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
    tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 5 }],
    actorUsername: "commission_test",
    ...ruleOverrides
  });
  await mutateCustomerCommissionInDatabase("desktop-commission-rule-activate", {
    versionId: draft.versionId,
    effectiveFrom,
    reason: "集成测试启用",
    actorUsername: "commission_test"
  });
  await mutateCustomerCommissionInDatabase("desktop-commission-assignment-save", {
    versionId: draft.versionId,
    scopeType: "customer",
    customerId,
    effectiveFrom,
    reason: "集成测试客户规则",
    actorUsername: "commission_test"
  });
  return draft;
}

async function createOrder(customer, salesRep, goodsId, quantity = 1, orderDate = today) {
  return (await mutateDesktopOrderCreateInDatabase({
    customer,
    salesRep,
    date: `${orderDate} 10:00:00`,
    items: [{ goodsId, quantity }],
    actor: "commission_test"
  })).order;
}

async function collect(orderNo, parts, extra = {}) {
  return mutateOrderPaymentInDatabase({
    orderNo,
    parts,
    method: "现金",
    source: "订单收款",
    collection: true,
    actor: "commission_test",
    actorUsername: "commission_test",
    ...extra
  });
}

async function ledgerForCustomer(customerId) {
  const page = await queryDatabaseList({
    module: "commissionLedger",
    page: 1,
    pageSize: 100,
    filters: { customerId }
  });
  return page.rows || [];
}

(async () => {
  try {
    const initial = await loadState();
    await saveState(initial);
    let state = await loadState();
    const salesRep = state.salesReps[0]?.name || "李多鱼";
    const goods = state.goods[0];
    assert.ok(goods, "测试数据必须包含商品");

    const simulationStateBefore = await loadState();
    const simulationRulesBefore = await queryDatabaseList({
      module: "commissionRules", page: 1, pageSize: 100, filters: {}
    });
    const simulationLedgerBefore = await queryDatabaseList({
      module: "commissionLedger", page: 1, pageSize: 100, filters: {}
    });
    const unsavedSimulation = await queryDatabaseList({
      module: "commissionRuleSimulation",
      rule: {
        name: "未保存边界试算",
        type: "order_tier",
        currencyCode: "NGN",
        businessTimeZone: "Africa/Lagos",
        basis: "actual_payment",
        tierAlgorithm: "volume",
        fulfillmentType: "instant_deduction",
        tiers: [
          { minAmount: 0, maxAmount: 1_000_100, ratePercent: 3, label: "100 万及以下" },
          { minAmount: 1_000_100, maxAmount: null, ratePercent: 5, label: "超过 100 万" }
        ],
        components: [],
        goodsScope: {}
      },
      baseAmount: 1_000_000,
      quantity: 1,
      remainingReceivable: 10_000,
      filters: {}
    });
    assert.equal(number(unsavedSimulation.calculation.amount), 30_000,
      "未保存规则试算中，100 万必须命中 3% 档");
    const boundaryAtOneMillionOneHundred = unsavedSimulation.boundarySimulation
      .find((row) => number(row.baseAmount) === 1_000_100);
    assert.equal(number(boundaryAtOneMillionOneHundred?.tierMinAmount), 1_000_100,
      "1,000,100 必须命中第二档");
    assert.equal(number(boundaryAtOneMillionOneHundred?.amount), 50_000,
      "1,000,100 的 5% 佣金必须按 NGN 步长取整为 50,000");
    assert.deepEqual(unsavedSimulation.fulfillment,
      { total: 30_000, deduction: 10_000, wallet: 20_000, deferred: 0 },
      "当单抵扣超过剩余应收时，超出部分必须进入佣金账户");
    const simulationStateAfter = await loadState();
    const simulationRulesAfter = await queryDatabaseList({
      module: "commissionRules", page: 1, pageSize: 100, filters: {}
    });
    const simulationLedgerAfter = await queryDatabaseList({
      module: "commissionLedger", page: 1, pageSize: 100, filters: {}
    });
    assert.equal(number(simulationStateAfter.__revision), number(simulationStateBefore.__revision),
      "未保存规则试算不得改变数据库 revision");
    assert.equal(number(simulationRulesAfter.total), number(simulationRulesBefore.total),
      "未保存规则试算不得创建规则版本");
    assert.equal(number(simulationLedgerAfter.total), number(simulationLedgerBefore.total),
      "未保存规则试算不得创建佣金账本事件");

    await mutateActionInDatabase("desktop-goods-save", {
      ...goods,
      originalPrice: 1_000_000,
      price: 1_000_000,
      stock: Math.max(100, number(goods.stock)),
      actor: "commission_test"
    });

    const instantCustomer = await createCustomer("即时抵佣客户", salesRep);
    await assignCustomerRule(instantCustomer.id, "即时抵佣 5%", {
      fulfillmentType: "instant_deduction"
    });
    const instantOrder = await createOrder(instantCustomer.name, salesRep, goods.id);
    const instantPreview = await queryDatabaseList({
      module: "commissionCollectionPreview",
      businessNo: instantOrder.orderNo,
      settleOutstanding: true,
      filters: {}
    });
    assert.equal(number(instantPreview.suggestedCashAmount), 950_000, "收款预览应建议客户现金实付 95 万");
    assert.equal(number(instantPreview.automaticCommissionDeduction), 50_000, "收款预览应显示本单自动佣金抵扣 5 万");
    assert.equal(number(instantPreview.salesAmount), 1_000_000, "佣金预览不得把销售额降为现金实收");
    const instantResult = await collect(instantOrder.orderNo, { cashAmount: 950_000 });
    assert.equal(number(instantResult.order.orderAmount), 1_000_000, "即时抵佣不得减少销售额");
    assert.equal(number(instantResult.paymentRecord.cashAmount), 950_000, "资金实收应保持为现金 95 万");
    assert.equal(number(instantResult.paymentRecord.commissionDeduction), 50_000, "本单应自动抵扣佣金 5 万");
    assert.equal(number(instantResult.paymentRecord.amount), 1_000_000, "现金与本单佣金应共同结清订单");
    assert.equal(number(instantResult.commission.calculation.amount), 50_000, "本单应产生佣金 5 万");
    assert.equal(number(instantResult.commission.fulfillment.deferred), 0, "即时佣金不得进入月末应付");
    const instantLedger = await ledgerForCustomer(instantCustomer.id);
    assert.equal(instantLedger.length, 1, "即时收款应生成一条不可变佣金事件");
    assert.equal(number(instantLedger[0].earnedAmount), 50_000);
    assert.equal(number(instantLedger[0].deductionAmount), 50_000);
    assert.equal(number(instantLedger[0].walletAmount), 0);

    const mobileCustomerCommission = await queryDatabaseList({
      module: "mobileCommission",
      page: 1,
      pageSize: 100,
      actor: {
        type: "customer",
        id: instantCustomer.id,
        name: instantCustomer.name,
        capabilities: { canViewCommission: true }
      },
      filters: { period: instantLedger[0].period }
    });
    assert.equal(mobileCustomerCommission.total, 1,
      "mobile customer commission must page immutable ledger events instead of recomputing payment records");
    assert.equal(number(mobileCustomerCommission.rows[0].earnedAmount), 50_000);
    assert.equal(number(mobileCustomerCommission.rows[0].deductionAmount), 50_000);
    assert.equal(mobileCustomerCommission.rows[0].currencyCode, "NGN");
    assert.equal(number(mobileCustomerCommission.summary.currencies[0].earnedAmount), 50_000);
    assert.equal(number(mobileCustomerCommission.summary.effectiveCommissionCount), 1,
      "mobile commission summary must count ledger rows with a non-zero earned commission across the full month");
    assert.equal(number(mobileCustomerCommission.summary.noCommissionCount), 0,
      "mobile commission summary must count zero-commission ledger rows across the full month");

    const mobileSalesCommission = await queryDatabaseList({
      module: "mobileCommission",
      page: 1,
      pageSize: 100,
      actor: {
        type: "salesRep",
        name: salesRep,
        capabilities: { canViewCommission: true }
      },
      filters: { period: instantLedger[0].period }
    });
    assert.ok(mobileSalesCommission.rows.some((row) => number(row.customerId) === number(instantCustomer.id)),
      "sales representatives must see commission ledger events for customers assigned to themselves");

    const mobileDeniedCommission = await queryDatabaseList({
      module: "mobileCommission",
      page: 1,
      pageSize: 100,
      actor: {
        type: "user",
        name: "commission_empty_scope",
        capabilities: { canViewCommission: true },
        salesRepScope: []
      },
      filters: { period: instantLedger[0].period }
    });
    assert.equal(mobileDeniedCommission.total, 0,
      "an explicit empty trusted sales scope must deny every mobile commission row");

    const mobileForgedCommission = await queryDatabaseList({
      module: "mobileCommission",
      page: 1,
      pageSize: 100,
      actor: {
        type: "user",
        name: "commission_without_permission",
        capabilities: { canViewCommission: false },
        salesRepScope: null
      },
      filters: { period: instantLedger[0].period, customerId: instantCustomer.id }
    });
    assert.equal(mobileForgedCommission.total, 0,
      "renderer filters and an all-data scope must not bypass the trusted commission capability");

    const desktopCommissionStats = await queryDatabaseStats({
      module: "commissionStats",
      page: 1,
      pageSize: 100,
      filters: { period: instantLedger[0].period, customer: instantCustomer.name }
    });
    assert.equal(desktopCommissionStats.total, 1,
      "desktop commission statistics must aggregate the authoritative ledger by customer and currency");
    assert.equal(number(desktopCommissionStats.rows[0].commissionBase), 1_000_000);
    assert.equal(number(desktopCommissionStats.rows[0].earnedAmount), 50_000);
    assert.equal(number(desktopCommissionStats.rows[0].instantDeduction), 50_000);
    assert.equal(desktopCommissionStats.rows[0].currencyCode, "NGN");

    const instantDelete = await mutateActionInDatabase("desktop-order-delete", {
      id: instantOrder.id,
      orderNo: instantOrder.orderNo,
      reason: "verify instant commission deletion compensation",
      actor: "commission_test",
      actorUsername: "commission_test"
    });
    assert.equal(instantDelete.commissionOrderLifecycle?.eventType, "deletion",
      "deleting a commissioned order must append a deletion ledger event");
    let instantLifecycleLedger = await ledgerForCustomer(instantCustomer.id);
    assert.equal(instantLifecycleLedger.reduce((sum, row) => sum + number(row.earnedAmount), 0), 0,
      "deletion compensation must neutralize earned commission without rewriting the original event");
    assert.equal(instantLifecycleLedger.reduce((sum, row) => sum + number(row.deductionAmount), 0), 0,
      "deletion compensation must neutralize automatic order deduction");
    state = await loadState();
    assert.equal(number(state.customers.find((row) => number(row.id) === number(instantCustomer.id))?.commissionBalance), 0,
      "automatic commission deduction must never be recredited to the customer wallet on deletion");
    const instantDeletedLedgerCount = instantLifecycleLedger.length;
    await assert.rejects(() => mutateActionInDatabase("desktop-order-delete", {
      id: instantOrder.id,
      orderNo: instantOrder.orderNo,
      reason: "duplicate delete must fail",
      actor: "commission_test"
    }), /垃圾桶|already|deleted/i);
    assert.equal((await ledgerForCustomer(instantCustomer.id)).length, instantDeletedLedgerCount,
      "a rejected duplicate deletion must not append another ledger event");

    const instantRestore = await mutateActionInDatabase("desktop-order-restore", {
      id: instantOrder.id,
      orderNo: instantOrder.orderNo,
      reason: "verify instant commission restoration compensation",
      actor: "commission_test",
      actorUsername: "commission_test"
    });
    assert.equal(instantRestore.commissionOrderLifecycle?.eventType, "restoration",
      "restoring a commissioned order must append a restoration ledger event");
    instantLifecycleLedger = await ledgerForCustomer(instantCustomer.id);
    assert.equal(instantLifecycleLedger.reduce((sum, row) => sum + number(row.earnedAmount), 0), 50_000,
      "restoration compensation must restore the original earned commission net value");
    assert.equal(instantLifecycleLedger.reduce((sum, row) => sum + number(row.deductionAmount), 0), 50_000,
      "restoration compensation must restore the original automatic deduction net value");
    state = await loadState();
    assert.equal(number(state.customers.find((row) => number(row.id) === number(instantCustomer.id))?.commissionBalance), 0,
      "restoring an instant-deduction order must not require or create wallet balance");
    const instantRestoredLedgerCount = instantLifecycleLedger.length;
    await assert.rejects(() => mutateActionInDatabase("desktop-order-restore", {
      id: instantOrder.id,
      orderNo: instantOrder.orderNo,
      reason: "duplicate restore must fail",
      actor: "commission_test"
    }), /垃圾桶|trash|not/i);
    assert.equal((await ledgerForCustomer(instantCustomer.id)).length, instantRestoredLedgerCount,
      "a rejected duplicate restoration must not append another ledger event");

    const walletCustomer = await createCustomer("历史佣金余额客户", salesRep);
    await assignCustomerRule(walletCustomer.id, "历史余额不计佣 5%", {
      fulfillmentType: "instant_deduction"
    });
    let firstWalletFundingOrder = null;
    for (let index = 0; index < 2; index += 1) {
      const walletFundingOrder = await createOrder(walletCustomer.name, salesRep, goods.id);
      if (!firstWalletFundingOrder) firstWalletFundingOrder = walletFundingOrder;
      const walletFunding = await collect(walletFundingOrder.orderNo, { cashAmount: 1_000_000 });
      assert.equal(number(walletFunding.commission.fulfillment.wallet), 50_000,
        "订单已现金付清时无法当单抵扣的新佣金应充值佣金账户");
    }
    const walletOrder = await createOrder(walletCustomer.name, salesRep, goods.id);
    const walletResult = await collect(walletOrder.orderNo, {
      cashAmount: 900_000,
      commissionDeduction: 100_000
    });
    assert.equal(number(walletResult.commission.baseAmount), 900_000,
      "历史佣金余额抵扣不得进入本次新佣金基数");
    assert.equal(number(walletResult.commission.calculation.amount), 45_000,
      "现金 90 万按 5% 应只产生 4.5 万新佣金");
    assert.equal(number(walletResult.commission.fulfillment.deduction), 0,
      "订单已被现金和历史余额覆盖时，新佣金不得再次抵扣本单");
    assert.equal(number(walletResult.commission.fulfillment.wallet), 45_000,
      "无法抵扣本单的新佣金应进入佣金账户");

    const walletDelete = await mutateActionInDatabase("desktop-order-delete", {
      id: firstWalletFundingOrder.id,
      orderNo: firstWalletFundingOrder.orderNo,
      reason: "verify wallet shortage recovery",
      actor: "commission_test",
      actorUsername: "commission_test"
    });
    assert.equal(number(walletDelete.commissionOrderLifecycle?.balanceDelta), -45_000,
      "deletion must debit only the wallet balance that is still available");
    assert.equal(number(walletDelete.commissionOrderLifecycle?.recoveryDelta), 5_000,
      "an unavailable wallet credit must become an explicit recovery balance");
    let walletLifecycleLedger = await ledgerForCustomer(walletCustomer.id);
    assert.equal(walletLifecycleLedger.reduce((sum, row) => sum + number(row.recoveryDelta), 0), 5_000,
      "wallet shortage recovery must be represented by immutable ledger deltas");
    state = await loadState();
    assert.equal(number(state.customers.find((row) => number(row.id) === number(walletCustomer.id))?.commissionBalance), 0,
      "deleting a wallet-credit order must not make the wallet negative");

    const recoveryRepaymentOrder = await createOrder(walletCustomer.name, salesRep, goods.id);
    const recoveryRepayment = await collect(recoveryRepaymentOrder.orderNo, { cashAmount: 1_000_000 });
    assert.equal(number(recoveryRepayment.commission.recoveryApplied), 5_000,
      "new commission must repay outstanding recovery before wallet fulfillment");
    assert.equal(number(recoveryRepayment.commission.fulfillment.wallet), 45_000,
      "only commission remaining after recovery may be credited to the wallet");
    assert.equal((await ledgerForCustomer(walletCustomer.id))
      .reduce((sum, row) => sum + number(row.recoveryDelta), 0), 0,
    "recovery repayment must bring the ledger recovery balance back to zero");

    const walletRestore = await mutateActionInDatabase("desktop-order-restore", {
      id: firstWalletFundingOrder.id,
      orderNo: firstWalletFundingOrder.orderNo,
      reason: "verify recovery restoration recredit",
      actor: "commission_test",
      actorUsername: "commission_test"
    });
    assert.equal(number(walletRestore.commissionOrderLifecycle?.balanceDelta), 50_000,
      "restoration must recredit both the deletion debit and recovery already repaid later");
    walletLifecycleLedger = await ledgerForCustomer(walletCustomer.id);
    assert.equal(walletLifecycleLedger.reduce((sum, row) => sum + number(row.recoveryDelta), 0), 0,
      "restoration must not create a negative recovery balance");
    state = await loadState();
    assert.equal(number(state.customers.find((row) => number(row.id) === number(walletCustomer.id))?.commissionBalance), 95_000,
      "wallet balance after restoration must equal the business position as if deletion never happened");

    const tierCustomer = await createCustomer("分次阶梯客户", salesRep);
    await assignCustomerRule(tierCustomer.id, "分次收款阶梯", {
      tiers: [
        { minAmount: 0, maxAmount: 1_000_000, ratePercent: 3 },
        { minAmount: 1_000_000, maxAmount: null, ratePercent: 5 }
      ]
    });
    const tierOrder = await createOrder(tierCustomer.name, salesRep, goods.id);
    const tierFirst = await collect(tierOrder.orderNo, { cashAmount: 500_000 }, { collection: false });
    const tierSecond = await collect(tierOrder.orderNo, { cashAmount: 500_000 }, { collection: true });
    assert.equal(number(tierFirst.commission.calculation.amount), 15_000,
      "首笔 50 万应按 3% 计佣");
    assert.equal(number(tierSecond.commission.calculation.amount), 35_000,
      "第二笔应补足整单累计达到 100 万后的 5% 阶梯差额");
    assert.equal((await ledgerForCustomer(tierCustomer.id))
      .reduce((sum, row) => sum + number(row.earnedAmount), 0), 50_000,
    "分两次收款的总佣金必须与一次收清一致");

    const componentCustomer = await createCustomer("一次性组件客户", salesRep);
    await assignCustomerRule(componentCustomer.id, "一次性组件", {
      type: "custom",
      tiers: [],
      components: [
        { type: "percentage", ratePercent: 5 },
        { type: "per_order", amount: 10_000 },
        { type: "per_unit", amount: 1_000 }
      ]
    });
    const componentOrder = await createOrder(componentCustomer.name, salesRep, goods.id);
    await collect(componentOrder.orderNo, { cashAmount: 500_000 }, { collection: false });
    await collect(componentOrder.orderNo, { cashAmount: 500_000 }, { collection: true });
    assert.equal((await ledgerForCustomer(componentCustomer.id))
      .reduce((sum, row) => sum + number(row.earnedAmount), 0), 61_000,
    "百分比、每单和每件组件在分次收款后只能累计到整单应得值一次");

    const firstPositiveCustomer = await createCustomer("首次正金额整单客户", salesRep);
    await assignCustomerRule(firstPositiveCustomer.id, "首次正金额按整单", {
      basis: "full_order_first_positive_payment",
      tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 5 }]
    });
    const firstPositiveOrder = await createOrder(firstPositiveCustomer.name, salesRep, goods.id);
    const zeroResult = await collect(firstPositiveOrder.orderNo, { cashAmount: 0 }, {
      allowZero: true,
      collection: true
    });
    assert.equal(number(zeroResult.paymentRecord.commissionEarned), 0,
      "零金额收款不得触发整单佣金");
    const firstPositive = await collect(firstPositiveOrder.orderNo, { cashAmount: 100_000 }, { collection: false });
    const laterPositive = await collect(firstPositiveOrder.orderNo, { cashAmount: 900_000 }, { collection: true });
    assert.equal(number(firstPositive.commission.calculation.amount), 50_000,
      "首次正金额收款应按整单产生佣金");
    assert.equal(laterPositive.commission, null,
      "后续正金额收款不得重复产生整单佣金");
    const firstPositiveLedgerRows = await ledgerForCustomer(firstPositiveCustomer.id);
    const firstPositiveMobileCommission = await queryDatabaseList({
      module: "mobileCommission",
      page: 1,
      pageSize: 100,
      actor: {
        type: "customer",
        id: firstPositiveCustomer.id,
        name: firstPositiveCustomer.name,
        capabilities: { canViewCommission: true }
      },
      filters: { period: firstPositiveLedgerRows[0].period }
    });
    const firstPositiveCommissionRows = firstPositiveMobileCommission.rows || [];
    assert.equal(number(firstPositiveMobileCommission.summary.effectiveCommissionCount),
      firstPositiveCommissionRows.filter(row => number(row.earnedAmount) !== 0).length,
      "mobile commission summary must count every non-zero earned ledger event for the month");
    assert.equal(number(firstPositiveMobileCommission.summary.noCommissionCount),
      firstPositiveCommissionRows.filter(row => number(row.earnedAmount) === 0).length,
      "mobile commission summary must count zero-commission ledger events for the month");
    assert.equal(number(firstPositiveMobileCommission.summary.effectiveCommissionCount)
      + number(firstPositiveMobileCommission.summary.noCommissionCount), firstPositiveMobileCommission.total,
      "effective and zero-commission counts must cover the full monthly ledger");

    const instantReturnPreview = await queryDatabaseList({
      module: "commissionReturnPreview",
      sourceOrderNo: instantOrder.orderNo,
      items: [{
        goodsId: goods.id,
        sourceOrderLineId: instantOrder.items[0].lineId,
        quantity: 1
      }],
      filters: {}
    });
    assert.equal(number(instantReturnPreview.grossReturnAmount), 1_000_000,
      "即时抵佣退货预览必须保留原始销售退货金额 100 万");
    assert.equal(number(instantReturnPreview.customerCreditAmount), 950_000,
      "即时抵佣退货预览只应退还客户实际承担的 95 万");
    assert.equal(number(instantReturnPreview.commissionAmount), 50_000,
      "即时抵佣退货预览必须冲销原订单佣金 5 万");
    assert.equal(number(instantReturnPreview.commissionBenefitRetained), 50_000,
      "即时抵佣退货预览必须明确显示客户已经享受的抵佣利益");

    const returnsBeforeRejectedPreviews = (await loadState()).returns.length;
    const ledgerBeforeRejectedPreviews = (await ledgerForCustomer(instantCustomer.id)).length;
    await assert.rejects(() => queryDatabaseList({
      module: "commissionReturnPreview",
      sourceOrderNo: instantOrder.orderNo,
      items: [{
        goodsId: goods.id,
        sourceOrderLineId: instantOrder.items[0].lineId,
        quantity: 1
      }],
      filters: { __scopeSalesReps: ["未授权销售员"] }
    }), /授权范围|不存在/,
    "可信销售范围必须阻止越权退货佣金预览");
    await assert.rejects(() => queryDatabaseList({
      module: "commissionReturnPreview",
      sourceOrderNo: instantOrder.orderNo,
      items: [{
        goodsId: goods.id,
        sourceOrderLineId: "forged-order-line",
        quantity: 1
      }],
      filters: {}
    }), /原订单行/,
    "伪造的原订单行必须被可信退货佣金预览拒绝");
    await assert.rejects(() => queryDatabaseList({
      module: "commissionReturnPreview",
      sourceOrderNo: instantOrder.orderNo,
      items: [{
        goodsId: goods.id,
        sourceOrderLineId: instantOrder.items[0].lineId,
        quantity: 2
      }],
      filters: {}
    }), /不能超过原订单/,
    "单次退货预览不得超过原订单行数量");
    assert.equal((await loadState()).returns.length, returnsBeforeRejectedPreviews,
      "被拒绝的退货预览不得创建退货记录");
    assert.equal((await ledgerForCustomer(instantCustomer.id)).length, ledgerBeforeRejectedPreviews,
      "被拒绝的退货预览不得写入佣金账本");

    const instantReturn = await mutateActionInDatabase("desktop-return-save", {
      customer: instantCustomer.name,
      salesRep,
      sourceOrderNo: instantOrder.orderNo,
      items: [{
        goodsId: goods.id,
        sourceOrderLineId: instantOrder.items[0].lineId,
        unitPrice: 1_000_000,
        quantity: 1
      }],
      actor: "commission_test",
      actorUsername: "commission_test"
    });
    assert.equal(number(instantReturn.row.grossReturnAmount), 1_000_000,
      "即时抵佣退货仍应保留原始销售退货金额");
    assert.equal(number(instantReturn.row.deductionAmount), 950_000,
      "即时抵佣退货只能退还客户实际承担的 95 万");
    assert.equal(number(instantReturn.row.commissionBenefitRetained), 50_000,
      "原单即时佣金 5 万必须从客户退款中扣回");
    assert.equal(number(instantReturn.commissionReturn?.amount), 50_000,
      "即时抵佣退货应按原订单行快照冲销佣金 5 万");
    assert.equal(number(instantReturn.row.grossReturnAmount), number(instantReturnPreview.grossReturnAmount),
      "正式退货的原始金额必须与主进程预览一致");
    assert.equal(number(instantReturn.row.deductionAmount), number(instantReturnPreview.customerCreditAmount),
      "正式退货的客户实际退款必须与主进程预览一致");
    assert.equal(number(instantReturn.commissionReturn?.amount), number(instantReturnPreview.commissionAmount),
      "正式退货佣金冲销必须与主进程预览一致");
    const instantReturnEditPreview = await queryDatabaseList({
      module: "commissionReturnPreview",
      sourceOrderNo: instantOrder.orderNo,
      rowId: instantReturn.row.id,
      returnNo: instantReturn.row.returnNo,
      items: [{
        goodsId: goods.id,
        sourceOrderLineId: instantOrder.items[0].lineId,
        quantity: 1
      }],
      filters: {}
    });
    assert.equal(number(instantReturnEditPreview.customerCreditAmount), 950_000,
      "编辑退货预览必须排除当前退货单自身后重新校验累计数量");
    await assert.rejects(() => queryDatabaseList({
      module: "commissionReturnPreview",
      sourceOrderNo: instantOrder.orderNo,
      items: [{
        goodsId: goods.id,
        sourceOrderLineId: instantOrder.items[0].lineId,
        quantity: 1
      }],
      filters: {}
    }), /可退数量|不能超过/,
    "已有退货后再次预览必须按累计数量拒绝超退");
    await assert.rejects(() => queryDatabaseList({
      module: "commissionReturnPreview",
      sourceOrderNo: instantOrder.orderNo,
      rowId: instantReturn.row.id,
      returnNo: "RT-CONFLICTING-IDENTITY",
      items: [{
        goodsId: goods.id,
        sourceOrderLineId: instantOrder.items[0].lineId,
        quantity: 1
      }],
      filters: {}
    }), /身份冲突|不存在/,
    "冲突的退货 id 与业务单号必须整体拒绝");
    const instantReturnLedgerCount = (await ledgerForCustomer(instantCustomer.id)).length;
    const instantReturnUnchanged = await mutateActionInDatabase("desktop-return-save", {
      id: instantReturn.row.id,
      returnNo: instantReturn.row.returnNo,
      customer: instantCustomer.name,
      salesRep,
      sourceOrderNo: instantOrder.orderNo,
      items: [{
        goodsId: goods.id,
        sourceOrderLineId: instantOrder.items[0].lineId,
        unitPrice: 1_000_000,
        quantity: 1
      }],
      actor: "commission_test",
      actorUsername: "commission_test"
    });
    assert.equal(instantReturnUnchanged.commissionReturn, undefined,
      "未改变佣金结果的退货编辑不得重复写入账本事件");
    assert.equal((await ledgerForCustomer(instantCustomer.id)).length, instantReturnLedgerCount,
      "未改变退货的保存必须保持账本幂等");
    await mutateActionInDatabase("desktop-return-delete", {
      id: instantReturn.row.id,
      returnNo: instantReturn.row.returnNo,
      reason: "集成测试删除退货",
      actor: "commission_test",
      actorUsername: "commission_test"
    });
    const restoredInstantLedger = await ledgerForCustomer(instantCustomer.id);
    assert.equal(restoredInstantLedger.reduce((sum, row) => sum + number(row.earnedAmount), 0), 50_000,
      "删除退货必须通过新增恢复事件还原原订单佣金，不能删除旧冲销事件");
    assert.ok(restoredInstantLedger.some((row) => row.eventType === "restoration"),
      "删除退货应保留可审计的 restoration 事件");

    const deferredReturn = await mutateActionInDatabase("desktop-return-save", {
      customer: tierCustomer.name,
      salesRep,
      sourceOrderNo: tierOrder.orderNo,
      items: [{
        goodsId: goods.id,
        sourceOrderLineId: tierOrder.items[0].lineId,
        unitPrice: 1_000_000,
        quantity: 1
      }],
      actor: "commission_test",
      actorUsername: "commission_test"
    });
    assert.equal(number(deferredReturn.row.deductionAmount), 1_000_000,
      "月结佣金未抵扣原订单成交额，退货应退还客户完整成交金额");
    const deferredLedger = await ledgerForCustomer(tierCustomer.id);
    assert.equal(deferredLedger.reduce((sum, row) => sum + number(row.earnedAmount), 0), 0,
      "同月完整退货后累计已赚取佣金应归零");
    assert.equal(deferredLedger.reduce((sum, row) => sum + number(row.deferredAmount), 0), 0,
      "同月完整退货后月末待付佣金应归零");

    const monthlyCustomer = await createCustomer("月累计降档客户", salesRep);
    await assignCustomerRule(monthlyCustomer.id, "月累计降档", {
      type: "monthly_tier",
      effectiveFrom: nextMonthStart,
      tiers: [
        { minAmount: 0, maxAmount: 1_000_000, ratePercent: 3 },
        { minAmount: 1_000_000, maxAmount: null, ratePercent: 5 }
      ]
    });
    state = await loadState();
    let mutableGoods = state.goods.find((row) => number(row.id) === number(goods.id));
    await mutateActionInDatabase("desktop-goods-save", {
      ...mutableGoods,
      originalPrice: 600_000,
      price: 600_000,
      actor: "commission_test"
    });
    const monthlyOrderA = await createOrder(monthlyCustomer.name, salesRep, goods.id, 1, nextMonthStart);
    await collect(monthlyOrderA.orderNo, { cashAmount: 600_000 }, { collection: true });
    state = await loadState();
    mutableGoods = state.goods.find((row) => number(row.id) === number(goods.id));
    await mutateActionInDatabase("desktop-goods-save", {
      ...mutableGoods,
      originalPrice: 500_000,
      price: 500_000,
      actor: "commission_test"
    });
    const monthlyOrderB = await createOrder(monthlyCustomer.name, salesRep, goods.id, 1, nextMonthStart);
    await collect(monthlyOrderB.orderNo, { cashAmount: 500_000 }, { collection: true });
    assert.equal((await ledgerForCustomer(monthlyCustomer.id))
      .reduce((sum, row) => sum + number(row.earnedAmount), 0), 55_000,
    "月累计 110 万达到 5% 整档后应累计产生 5.5 万佣金");
    const monthlyDowngradeReturn = await mutateActionInDatabase("desktop-return-save", {
      customer: monthlyCustomer.name,
      salesRep,
      sourceOrderNo: monthlyOrderA.orderNo,
      items: [{
        goodsId: goods.id,
        sourceOrderLineId: monthlyOrderA.items[0].lineId,
        unitPrice: 600_000,
        quantity: 1
      }],
      actor: "commission_test",
      actorUsername: "commission_test"
    });
    assert.equal(number(monthlyDowngradeReturn.commissionReturn?.amount), 40_000,
      "退回 60 万后月累计从 110 万降到 50 万，应追加 4 万降档冲销");
    const downgradedLedger = await ledgerForCustomer(monthlyCustomer.id);
    assert.equal(downgradedLedger.reduce((sum, row) => sum + number(row.earnedAmount), 0), 15_000,
      "同月降档后的累计佣金必须等于剩余 50 万按 3% 的 1.5 万");
    assert.equal(downgradedLedger.reduce((sum, row) => sum + number(row.deferredAmount), 0), 15_000,
      "同月降档必须同步冲减月末待付金额");

    const recoveryCustomer = await createCustomer("跨期追偿客户", salesRep);
    await assignCustomerRule(recoveryCustomer.id, "跨期追偿 5%", {
      tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 5 }]
    });
    state = await loadState();
    mutableGoods = state.goods.find((row) => number(row.id) === number(goods.id));
    await mutateActionInDatabase("desktop-goods-save", {
      ...mutableGoods,
      originalPrice: 1_000_000,
      price: 1_000_000,
      actor: "commission_test"
    });
    const recoverySourceOrder = await createOrder(recoveryCustomer.name, salesRep, goods.id);
    await collect(recoverySourceOrder.orderNo, { cashAmount: 1_000_000 }, { collection: true });
    const recoverySourceLedger = await ledgerForCustomer(recoveryCustomer.id);
    const sourcePeriod = recoverySourceLedger[0].period;
    const [sourceYear, sourceMonth] = sourcePeriod.split("-").map(Number);
    const periodTestNow = new Date(Date.UTC(sourceYear, sourceMonth, 2, 12, 0, 0)).toISOString();
    await mutateCustomerCommissionInDatabase("desktop-commission-period-generate", {
      period: sourcePeriod,
      testNow: periodTestNow,
      actorUsername: "commission_test"
    });
    await mutateCustomerCommissionInDatabase("desktop-commission-period-review", {
      period: sourcePeriod,
      reason: "集成测试复核",
      actorUsername: "commission_test"
    });
    const payablePage = await queryDatabaseList({
      module: "commissionPayables",
      page: 1,
      pageSize: 100,
      filters: { period: sourcePeriod }
    });
    for (const payable of payablePage.rows || []) {
      await mutateCustomerCommissionInDatabase("desktop-commission-payable-settle", {
        payableId: payable.id,
        settlementType: "offline_paid",
        paymentChannel: "external",
        externalPaymentReference: `TEST-${payable.payableNo}`,
        reason: "集成测试线下支付",
        actorUsername: "commission_test"
      });
    }
    await mutateCustomerCommissionInDatabase("desktop-commission-period-close", {
      period: sourcePeriod,
      reason: "集成测试关闭周期",
      actorUsername: "commission_test"
    });
    const crossPeriodReturn = await mutateActionInDatabase("desktop-return-save", {
      customer: recoveryCustomer.name,
      salesRep,
      sourceOrderNo: recoverySourceOrder.orderNo,
      items: [{
        goodsId: goods.id,
        sourceOrderLineId: recoverySourceOrder.items[0].lineId,
        unitPrice: 1_000_000,
        quantity: 1
      }],
      actor: "commission_test",
      actorUsername: "commission_test"
    });
    assert.equal(crossPeriodReturn.commissionReturn?.eventType, "recovery",
      "已关闭月份退货必须生成跨期追偿而不是重开原周期");
    assert.notEqual(crossPeriodReturn.commissionReturn?.period, sourcePeriod,
      "跨期追偿必须进入新的未关闭周期");
    assert.equal(number(crossPeriodReturn.row.commissionRecovery), 50_000,
      "已结算的 5 万月结佣金应形成 5 万待追偿");
    const recoveryOrder = await createOrder(recoveryCustomer.name, salesRep, goods.id);
    const recoveryCollection = await collect(recoveryOrder.orderNo, { cashAmount: 1_000_000 }, { collection: true });
    assert.equal(number(recoveryCollection.commission.recoveryApplied), 50_000,
      "后续新产生佣金必须优先冲减跨期追偿");
    assert.equal(number(recoveryCollection.commission.fulfillment.deferred), 0,
      "被追偿完全吸收的佣金不得再次进入应付单");
    const recoveryLedger = await ledgerForCustomer(recoveryCustomer.id);
    assert.equal(recoveryLedger.reduce((sum, row) => sum + number(row.recoveryDelta), 0), 0,
      "后续佣金冲减后待追偿余额应归零");

    const mergeSourceCustomer = await createCustomer("待合并业务客户", salesRep);
    const mergeTargetCustomer = await createCustomer("合并目标客户", salesRep);
    await assignCustomerRule(mergeSourceCustomer.id, "合并后继续沿用 5%", {
      tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 5 }]
    });
    const mergeSourceOrder = await createOrder(mergeSourceCustomer.name, salesRep, goods.id);
    const beforeMergeCollection = await collect(mergeSourceOrder.orderNo, { cashAmount: 500_000 }, { collection: false });
    assert.equal(number(beforeMergeCollection.commission.calculation.amount), 25_000);
    const mergeResult = await mutateCustomerCommissionInDatabase("desktop-commission-customer-merge", {
      sourceCustomerId: mergeSourceCustomer.id,
      targetCustomerId: mergeTargetCustomer.id,
      mergeKey: "integration-merge-source-to-target",
      reason: "验证合并后的新业务身份与旧订单收款",
      actorUsername: "commission_test"
    });
    assert.equal(mergeResult.idempotent, false);

    const activeCustomerPage = await queryDatabaseList({
      module: "customerManage",
      page: 1,
      pageSize: 500,
      filters: { excludeMerged: true }
    });
    assert.ok(!(activeCustomerPage.rows || []).some((row) => number(row.id) === number(mergeSourceCustomer.id)),
      "新业务客户分页必须排除已合并客户");
    assert.ok((activeCustomerPage.rows || []).some((row) => number(row.id) === number(mergeTargetCustomer.id)),
      "新业务客户分页必须保留合并目标客户");
    const activeCustomerSuggestions = await queryDatabaseList({
      module: "customerManage",
      suggest: true,
      suggestionFields: ["customer", "name"],
      keyword: "合并",
      page: 1,
      pageSize: 80,
      filters: { excludeMerged: true }
    });
    assert.ok(!(activeCustomerSuggestions.suggestions || []).includes(mergeSourceCustomer.name),
      "新业务客户联想不得重新暴露已合并客户");
    assert.ok((activeCustomerSuggestions.suggestions || []).includes(mergeTargetCustomer.name));
    await assert.rejects(() => createOrder(mergeSourceCustomer.name, salesRep, goods.id),
      (error) => error.code === "CUSTOMER_MERGED",
      "即使绕过渲染器直接提交，新订单也不得继续使用已合并客户");
    await assert.rejects(() => mutateActionInDatabase("desktop-sample-save", {
      customer: mergeSourceCustomer.name,
      salesRep,
      owner: "commission_test",
      items: [{ goodsId: goods.id, quantity: 1 }],
      actor: "commission_test"
    }), (error) => error.code === "CUSTOMER_MERGED",
    "新样品业务也不得继续使用已合并客户");

    const afterMergeCollection = await collect(mergeSourceOrder.orderNo, { cashAmount: 500_000 }, { collection: true });
    assert.equal(number(afterMergeCollection.paymentRecord.customerId), number(mergeTargetCustomer.id),
      "合并前创建的旧订单在合并后收款时，佣金受益客户必须解析为目标客户 ID");
    assert.equal(number(afterMergeCollection.commission.customerId), number(mergeTargetCustomer.id));
    const mergeTargetLedgerAfterPayment = await ledgerForCustomer(mergeTargetCustomer.id);
    assert.ok(mergeTargetLedgerAfterPayment.some((row) => row.orderNo === mergeSourceOrder.orderNo
      && number(row.earnedAmount) === 25_000),
    "旧订单合并后的新增佣金事件必须记入目标客户分户账");
    const mergeReturn = await mutateActionInDatabase("desktop-return-save", {
      customer: mergeSourceCustomer.name,
      salesRep,
      sourceOrderNo: mergeSourceOrder.orderNo,
      items: [{
        goodsId: goods.id,
        sourceOrderLineId: mergeSourceOrder.items[0].lineId,
        unitPrice: 1_000_000,
        quantity: 1
      }],
      actor: "commission_test",
      actorUsername: "commission_test"
    });
    assert.equal(number(mergeReturn.row.commissionCustomerId), number(mergeTargetCustomer.id),
      "合并前旧订单的退货佣金冲销必须绑定目标客户 ID");
    assert.equal(number(mergeReturn.commissionReturn?.customerId), number(mergeTargetCustomer.id));
    const mergedSourceLedger = await ledgerForCustomer(mergeSourceCustomer.id);
    const mergedTargetLedger = await ledgerForCustomer(mergeTargetCustomer.id);
    assert.equal(mergedTargetLedger.reduce((sum, row) => sum + number(row.earnedAmount), 0), 0,
      "客户合并前后的订单佣金与完整退货冲销统一查看后必须归零");
    assert.deepEqual(mergedSourceLedger.map((row) => row.id), mergedTargetLedger.map((row) => row.id),
      "按来源客户查询账本时必须解析到与最终目标客户相同的统一视图");
    const mergedMobilePeriod = mergedTargetLedger[0]?.period;
    const mergedMobileSource = await queryDatabaseList({
      module: "mobileCommission",
      page: 1,
      pageSize: 100,
      actor: {
        type: "customer",
        id: mergeSourceCustomer.id,
        name: mergeSourceCustomer.name,
        capabilities: { canViewCommission: true }
      },
      filters: { period: mergedMobilePeriod }
    });
    const mergedMobileTarget = await queryDatabaseList({
      module: "mobileCommission",
      page: 1,
      pageSize: 100,
      actor: {
        type: "customer",
        id: mergeTargetCustomer.id,
        name: mergeTargetCustomer.name,
        capabilities: { canViewCommission: true }
      },
      filters: { period: mergedMobilePeriod }
    });
    assert.ok(mergedMobileSource.total > 0, "已合并来源客户的移动端会话仍应看到统一后的历史佣金账本");
    assert.deepEqual(mergedMobileSource.rows.map((row) => row.id), mergedMobileTarget.rows.map((row) => row.id),
      "来源客户和目标客户的移动端佣金账本必须解析为同一组不可变事件");
    assert.ok(mergedMobileSource.rows.every((row) => number(row.customerId) === number(mergeTargetCustomer.id)),
      "客户合并后移动端佣金行必须统一返回最终目标客户 ID");

    const monthlyMergeSource = await createCustomer("月累计合并来源客户", salesRep);
    const monthlyMergeTarget = await createCustomer("月累计合并目标客户", salesRep);
    await assignCustomerRule(monthlyMergeSource.id, "月累计合并阶梯", {
      type: "monthly_tier",
      effectiveFrom: nextMonthStart,
      customerVisible: true,
      progressVisible: true,
      tiers: [
        { minAmount: 0, maxAmount: 1_000_000, ratePercent: 3 },
        { minAmount: 1_000_000, maxAmount: null, ratePercent: 5 }
      ]
    });
    state = await loadState();
    mutableGoods = state.goods.find((row) => number(row.id) === number(goods.id));
    await mutateActionInDatabase("desktop-goods-save", {
      ...mutableGoods,
      originalPrice: 500_000,
      price: 500_000,
      actor: "commission_test"
    });
    const monthlyMergeOrderA = await createOrder(monthlyMergeSource.name, salesRep, goods.id, 1, nextMonthStart);
    const monthlyMergeFirst = await collect(monthlyMergeOrderA.orderNo, { cashAmount: 500_000 }, { collection: true });
    assert.equal(number(monthlyMergeFirst.commission.calculation.amount), 15_000);
    const monthlyMergeOrderB = await createOrder(monthlyMergeSource.name, salesRep, goods.id, 1, nextMonthStart);
    const monthlyMerge = await mutateCustomerCommissionInDatabase("desktop-commission-customer-merge", {
      sourceCustomerId: monthlyMergeSource.id,
      targetCustomerId: monthlyMergeTarget.id,
      mergeKey: "integration-monthly-bucket-merge",
      reason: "验证月累计桶随客户合并迁移",
      actorUsername: "commission_test"
    });
    assert.equal(number(monthlyMerge.detail.cumulativeBuckets[0]?.baseAmount), 500_000,
      "客户合并必须迁移尚未关闭周期的月累计计佣基数");
    const monthlyMergeSecond = await collect(monthlyMergeOrderB.orderNo, { cashAmount: 500_000 }, { collection: true });
    assert.equal(number(monthlyMergeSecond.commission.customerId), number(monthlyMergeTarget.id));
    assert.equal(number(monthlyMergeSecond.commission.calculation.amount), 35_000,
      "合并后的第二笔 50 万必须承接原客户累计桶，并补足达到 100 万整档 5% 的 3.5 万差额");
    const monthlyMergedSourceLedger = await ledgerForCustomer(monthlyMergeSource.id);
    const monthlyMergedTargetLedger = await ledgerForCustomer(monthlyMergeTarget.id);
    assert.equal(monthlyMergedTargetLedger
      .reduce((sum, row) => sum + number(row.earnedAmount), 0), 50_000,
    "月累计客户合并前后的总已赚取佣金应等于累计 100 万按 5% 的 5 万");
    assert.deepEqual(monthlyMergedSourceLedger.map((row) => row.id), monthlyMergedTargetLedger.map((row) => row.id));

    const monthlyMergePeriod = nextMonthStart.slice(0, 7);
    const monthlyMergedMobileSource = await queryDatabaseList({
      module: "mobileCommission",
      page: 1,
      pageSize: 100,
      actor: {
        type: "customer",
        id: monthlyMergeSource.id,
        name: monthlyMergeSource.name,
        capabilities: { canViewCommission: true }
      },
      filters: { period: monthlyMergePeriod }
    });
    const monthlyMergedMobileTarget = await queryDatabaseList({
      module: "mobileCommission",
      page: 1,
      pageSize: 100,
      actor: {
        type: "customer",
        id: monthlyMergeTarget.id,
        name: monthlyMergeTarget.name,
        capabilities: { canViewCommission: true }
      },
      filters: { period: monthlyMergePeriod }
    });
    assert.deepEqual(monthlyMergedMobileSource.rows.map((row) => row.id), monthlyMergedMobileTarget.rows.map((row) => row.id),
      "月累计客户合并后，来源和目标客户移动端必须看到同一佣金事件");
    assert.equal(number(monthlyMergedMobileSource.summary?.currencies?.[0]?.earnedAmount), 50_000,
      "客户合并后的移动端佣金余额汇总必须包含合并前后的完整已赚取金额");
    assert.equal(number(monthlyMergedMobileSource.summary?.progress?.[0]?.customerId), number(monthlyMergeTarget.id),
      "移动端月累计进度必须绑定最终目标客户 ID");
    assert.equal(number(monthlyMergedMobileSource.summary?.progress?.[0]?.currentBase), 1_000_000,
      "移动端月累计进度必须承接客户合并前的累计基数");
    const [monthlyMergeYear, monthlyMergeMonth] = monthlyMergePeriod.split("-").map(Number);
    const monthlyMergeTestNow = new Date(Date.UTC(
      monthlyMergeYear, monthlyMergeMonth, 2, 12, 0, 0
    )).toISOString();
    await mutateCustomerCommissionInDatabase("desktop-commission-period-generate", {
      period: monthlyMergePeriod,
      testNow: monthlyMergeTestNow,
      actorUsername: "commission_test"
    });
    const mergedTargetPayables = await queryDatabaseList({
      module: "commissionPayables",
      page: 1,
      pageSize: 100,
      filters: { period: monthlyMergePeriod, customerId: monthlyMergeTarget.id }
    });
    const mergedSourcePayables = await queryDatabaseList({
      module: "commissionPayables",
      page: 1,
      pageSize: 100,
      filters: { period: monthlyMergePeriod, customerId: monthlyMergeSource.id }
    });
    assert.equal(mergedTargetPayables.rows.length, 1,
      "客户合并前后的同周期佣金必须只生成一张目标客户应付单");
    assert.equal(number(mergedTargetPayables.rows[0].netPayable), 50_000,
      "合并后的应付单必须汇总来源客户和目标客户的全部月末待付佣金");
    assert.equal(mergedSourcePayables.rows.length, 1,
      "按已合并来源客户查询应付时必须解析到最终目标客户");
    assert.equal(number(mergedSourcePayables.rows[0].sourceCustomerId), number(monthlyMergeTarget.id),
      "应付记录本身必须直接归属于最终目标客户，不能另建来源客户应付单");
    const mergedPayableItems = await queryDatabaseList({
      module: "commissionPayableItems",
      page: 1,
      pageSize: 100,
      filters: { payableId: mergedTargetPayables.rows[0].id }
    });
    assert.equal(mergedPayableItems.rows.reduce((sum, row) => sum + number(row.amount), 0), 50_000,
      "目标客户应付组成必须同时包含合并前后的佣金账本事件");
    const mergedCommissionSummary = await queryDatabaseList({
      module: "commissionCustomerSummary",
      page: 1,
      pageSize: 100,
      filters: { customerId: monthlyMergeTarget.id }
    });
    assert.equal(mergedCommissionSummary.rows.length, 1);
    assert.equal(number(mergedCommissionSummary.rows[0].salesAmount), 1_000_000,
      "客户佣金汇总必须把合并前后订单销售额归入最终客户");
    assert.equal(number(mergedCommissionSummary.rows[0].earnedAmount), 50_000);
    const mergedCommissionStats = await queryDatabaseStats({
      module: "commissionStats",
      page: 1,
      pageSize: 100,
      filters: { customer: monthlyMergeTarget.name }
    });
    assert.equal(mergedCommissionStats.total, 1,
      "客户合并后佣金报表不得按来源客户和目标客户拆成两行");
    assert.equal(number(mergedCommissionStats.rows[0].salesAmount), 1_000_000);
    assert.equal(number(mergedCommissionStats.rows[0].earnedAmount), 50_000);

    console.log("CUSTOMER_COMMISSION_INTEGRATION_TEST_PASS");
  } finally {
    removeDir(testUserData);
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
