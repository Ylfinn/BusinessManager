const assert = require("assert/strict");
const fs = require("fs");
const path = require("path");
const initSqlJs = require("../vendor/sqljs/node_modules/sql.js");
const { businessDate, businessPeriod, nextNaturalMonth } = require("../src/shared/customer-commission");
const {
  mutateCustomerCommission,
  queryCustomerCommissionList,
  resolveActiveRuleForCustomer
} = require("../src/store/customer-commission");

function tx(db, action, payload = {}) {
  db.run("BEGIN IMMEDIATE TRANSACTION");
  try {
    const result = mutateCustomerCommission(db, action, { actorUsername: "admin", ...payload });
    db.run("COMMIT");
    return result;
  } catch (error) {
    try { db.run("ROLLBACK"); } catch (_rollbackError) {}
    throw error;
  }
}

function rulePayload(name, overrides = {}) {
  return {
    name,
    type: "order_tier",
    currencyCode: "NGN",
    basis: "actual_payment",
    tierAlgorithm: "volume",
    fulfillmentType: "monthly",
    tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 3 }],
    ...overrides
  };
}

async function run() {
  const SQL = await initSqlJs({
    locateFile: (file) => require.resolve(`../vendor/sqljs/node_modules/sql.js/dist/${file}`)
  });
  const presetDb = new SQL.Database();
  presetDb.run(fs.readFileSync(path.join(__dirname, "..", "database", "schema.sql"), "utf8"));
  const preset = tx(presetDb, "desktop-commission-preset-apply", {
    mode: "order_tier_instant",
    currencyCode: "NGN",
    businessTimeZone: "Africa/Lagos",
    reason: "首次引导测试"
  });
  assert.equal(preset.version.status, "draft");
  assert.equal(preset.requiresEditor, true);
  assert.equal(tx(presetDb, "desktop-commission-preset-apply", {
    mode: "order_tier_instant",
    currencyCode: "NGN",
    businessTimeZone: "Africa/Lagos",
    reason: "重复首次引导测试"
  }).idempotent, true, "相同首次引导预设重复提交必须幂等");
  const presetSimulation = queryCustomerCommissionList(presetDb, "commissionRuleSimulation", {
    versionId: preset.versionId,
    baseAmount: 1_000_000,
    quantity: 1
  });
  assert.equal(presetSimulation.calculation.amount, 50_000);
  const advancedPreset = tx(presetDb, "desktop-commission-preset-apply", {
    mode: "advanced",
    currencyCode: "NGN",
    businessTimeZone: "Africa/Lagos",
    reason: "高级自定义测试"
  });
  assert.equal(advancedPreset.status, "draft");
  assert.equal(advancedPreset.requiresEditor, true);
  presetDb.close();

  const lifecycleDb = new SQL.Database();
  lifecycleDb.run(fs.readFileSync(path.join(__dirname, "..", "database", "schema.sql"), "utf8"));
  lifecycleDb.run(`INSERT INTO customer (id, name, name_key, sales_rep, sales_rep_key, payload_json)
    VALUES (1, '生命周期客户甲', '生命周期客户甲', '销售甲', '销售甲', '{}'),
      (2, '生命周期客户乙', '生命周期客户乙', '销售乙', '销售乙', '{}')`);
  const lifecycleToday = businessDate(new Date(), "Africa/Lagos");
  const disposableDraft = tx(lifecycleDb, "desktop-commission-rule-save", rulePayload("可删除草稿"));
  assert.equal(tx(lifecycleDb, "desktop-commission-rule-draft-delete", {
    versionId: disposableDraft.versionId,
    reason: "草稿不再需要"
  }).ruleDeleted, true);
  assert.equal(lifecycleDb.exec("SELECT COUNT(*) FROM commission_rule")[0].values[0][0], 0,
    "删除唯一草稿版本时应一并清理空规则主体");

  const lifecycleCompany = tx(lifecycleDb, "desktop-commission-rule-save", rulePayload("生命周期公司默认"));
  tx(lifecycleDb, "desktop-commission-rule-publish", {
    versionId: lifecycleCompany.versionId, effectiveFrom: lifecycleToday, reason: "发布公司默认"
  });
  const lifecycleCompanyAssignment = tx(lifecycleDb, "desktop-commission-assignment-save", {
    versionId: lifecycleCompany.versionId, scopeType: "company", effectiveFrom: lifecycleToday, reason: "设置公司默认"
  });
  const lifecycleGroup = tx(lifecycleDb, "desktop-commission-group-save", { name: "生命周期分组" });
  lifecycleDb.run(`INSERT INTO customer_commission_group_member (
    group_id, customer_id, customer_name_snapshot, effective_from, effective_to,
    reason, actor, created_at, payload_json
  ) VALUES ($groupId, 1, '生命周期客户甲', $today, NULL, '测试分组', 'admin', $now, '{}')`, {
    $groupId: lifecycleGroup.groupId, $today: lifecycleToday, $now: new Date().toISOString()
  });
  const lifecycleGroupRule = tx(lifecycleDb, "desktop-commission-rule-save", rulePayload("生命周期分组规则", {
    tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 5 }]
  }));
  tx(lifecycleDb, "desktop-commission-rule-publish", {
    versionId: lifecycleGroupRule.versionId, effectiveFrom: lifecycleToday, reason: "发布分组规则"
  });
  const lifecycleGroupAssignment = tx(lifecycleDb, "desktop-commission-assignment-save", {
    versionId: lifecycleGroupRule.versionId, scopeType: "group", groupId: lifecycleGroup.groupId,
    effectiveFrom: lifecycleToday, reason: "应用分组规则"
  });
  const lifecycleCustomerRule = tx(lifecycleDb, "desktop-commission-rule-save", rulePayload("生命周期客户规则", {
    tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 8 }]
  }));
  tx(lifecycleDb, "desktop-commission-rule-publish", {
    versionId: lifecycleCustomerRule.versionId, effectiveFrom: lifecycleToday, reason: "发布客户规则"
  });
  const lifecycleCustomerAssignment = tx(lifecycleDb, "desktop-commission-assignment-save", {
    versionId: lifecycleCustomerRule.versionId, scopeType: "customer", customerId: 1,
    effectiveFrom: lifecycleToday, reason: "应用客户规则"
  });
  tx(lifecycleDb, "desktop-commission-rule-archive", {
    versionId: lifecycleCustomerRule.versionId, reason: "不再用于新应用"
  });
  assert.equal(resolveActiveRuleForCustomer(lifecycleDb, {
    customerId: 1, currencyCode: "NGN", at: lifecycleToday
  }).versionId, lifecycleCustomerRule.versionId,
  "归档版本不得切断已经存在的规则应用");
  assert.throws(() => tx(lifecycleDb, "desktop-commission-assignment-save", {
    versionId: lifecycleCustomerRule.versionId, scopeType: "customer", customerId: 2,
    effectiveFrom: lifecycleToday, reason: "归档版本不得新用"
  }), (error) => error.code === "COMMISSION_RULE_STATUS_INVALID");
  tx(lifecycleDb, "desktop-commission-assignment-end", {
    assignmentId: lifecycleCustomerAssignment.assignmentId, effectiveTo: lifecycleToday, reason: "结束客户覆盖"
  });
  assert.equal(resolveActiveRuleForCustomer(lifecycleDb, {
    customerId: 1, currencyCode: "NGN", at: lifecycleToday
  }).versionId, lifecycleGroupRule.versionId,
  "单客户应用终止后应自动回退到当前分组规则");
  tx(lifecycleDb, "desktop-commission-assignment-end", {
    assignmentId: lifecycleGroupAssignment.assignmentId, effectiveTo: lifecycleToday, reason: "结束分组应用"
  });
  assert.equal(resolveActiveRuleForCustomer(lifecycleDb, {
    customerId: 1, currencyCode: "NGN", at: lifecycleToday
  }).versionId, lifecycleCompany.versionId,
  "分组应用终止后应自动回退到公司默认规则");
  assert.throws(() => tx(lifecycleDb, "desktop-commission-assignment-end", {
    assignmentId: lifecycleCompanyAssignment.assignmentId, effectiveTo: lifecycleToday, reason: "不得制造默认空档"
  }), (error) => error.code === "COMMISSION_COMPANY_ASSIGNMENT_REQUIRED");
  const lifecycleHistory = queryCustomerCommissionList(lifecycleDb, "commissionAssignments", {
    page: 1, pageSize: 20, filters: { status: "terminated" }
  });
  assert.equal(lifecycleHistory.total, 2);
  assert.ok(lifecycleHistory.rows.every((row) => row.applicationStatus === "terminated"));
  assert.equal(lifecycleHistory.summary.terminatedCount, 2);
  assert.equal(tx(lifecycleDb, "desktop-commission-rule-restore", {
    versionId: lifecycleCustomerRule.versionId, reason: "恢复给后续应用选择"
  }).status, "active");
  assert.throws(() => tx(lifecycleDb, "desktop-commission-rule-draft-delete", {
    versionId: lifecycleCustomerRule.versionId, reason: "已发布版本不可删除"
  }), (error) => error.code === "COMMISSION_RULE_VERSION_IMMUTABLE");
  lifecycleDb.close();

  const db = new SQL.Database();
  db.run(fs.readFileSync(path.join(__dirname, "..", "database", "schema.sql"), "utf8"));
  db.run(`INSERT INTO customer (id, name, name_key, sales_rep, sales_rep_key, payload_json)
    VALUES (1, '客户甲', '客户甲', '销售甲', '销售甲', '{}'),
      (2, '客户乙', '客户乙', '销售乙', '销售乙', '{}'),
      (3, '客户丙', '客户丙', '销售甲', '销售甲', '{}')`);

  const today = businessDate(new Date(), "Africa/Lagos");
  const nextMonth = `${nextNaturalMonth(businessPeriod(new Date(), "Africa/Lagos"))}-01`;
  const companyDraft = tx(db, "desktop-commission-rule-save", rulePayload("公司默认"));
  tx(db, "desktop-commission-rule-activate", {
    versionId: companyDraft.versionId, effectiveFrom: today, reason: "公司默认规则"
  });
  tx(db, "desktop-commission-assignment-save", {
    versionId: companyDraft.versionId, scopeType: "company", effectiveFrom: today, reason: "公司默认"
  });
  assert.equal(resolveActiveRuleForCustomer(db, {
    customerId: 1, currencyCode: "NGN", at: today
  }).versionId, companyDraft.versionId);

  assert.throws(() => tx(db, "desktop-commission-rule-save", {
    versionId: companyDraft.versionId, ...rulePayload("不得编辑")
  }), (error) => error.code === "COMMISSION_RULE_VERSION_IMMUTABLE");

  const group = tx(db, "desktop-commission-group-save", { name: "重点客户" });
  tx(db, "desktop-commission-group-member-save", {
    groupId: group.groupId, customerId: 1, effectiveFrom: nextMonth, reason: "下月进入重点组"
  });
  const scopedCustomers = queryCustomerCommissionList(db, "commissionCustomers", {
    page: 1, pageSize: 20, filters: { search: "客户", __scopeSalesReps: ["销售甲"] }
  });
  assert.deepEqual(scopedCustomers.rows.map((row) => row.id).sort((left, right) => left - right), [1, 3],
    "佣金客户远程查询必须服从可信销售范围并返回分页客户编号");
  const pendingMembers = queryCustomerCommissionList(db, "commissionGroupMembers", {
    page: 1, pageSize: 20, filters: { groupId: group.groupId, mode: "pending" }
  });
  assert.equal(pendingMembers.rows.length, 1);
  assert.equal(pendingMembers.rows[0].transitionType, "assign");
  const groupCounts = queryCustomerCommissionList(db, "commissionGroups", {
    page: 1, pageSize: 20
  }).rows.find((row) => Number(row.id) === Number(group.groupId));
  assert.equal(groupCounts.memberCount, 0, "未来预约不能计入当前成员数");
  assert.equal(groupCounts.pendingJoinCount, 1);

  const priorMonth = `${businessPeriod(new Date(), "Africa/Lagos").slice(0, 4)}-01-01`;
  db.run(`INSERT INTO customer_commission_group_member (
    group_id, customer_id, customer_name_snapshot, effective_from, effective_to,
    reason, actor, created_at, payload_json
  ) VALUES ($groupId, 3, '客户丙', $effectiveFrom, NULL, '测试当前成员', 'admin', $createdAt, '{}')`, {
    $groupId: group.groupId, $effectiveFrom: priorMonth, $createdAt: new Date().toISOString()
  });
  const batchRemoval = tx(db, "desktop-commission-group-members-schedule", {
    operation: "remove", groupId: group.groupId, customerIds: [3],
    effectiveFrom: nextMonth, reason: "批量移除测试"
  });
  assert.equal(batchRemoval.count, 1);
  const removalRows = queryCustomerCommissionList(db, "commissionGroupMembers", {
    page: 1, pageSize: 20, filters: { groupId: group.groupId, mode: "pending" }
  }).rows;
  assert.ok(removalRows.some((row) => Number(row.customerId) === 3 && row.transitionType === "remove"));

  const beforeConflictCount = Number(db.exec("SELECT COUNT(*) FROM customer_commission_group_member")[0].values[0][0]);
  assert.throws(() => tx(db, "desktop-commission-group-members-schedule", {
    operation: "assign", groupId: group.groupId, customerIds: [2, 1],
    effectiveFrom: nextMonth, reason: "验证整批回滚"
  }), (error) => error.code === "COMMISSION_ASSIGNMENT_CONFLICT");
  const afterConflictCount = Number(db.exec("SELECT COUNT(*) FROM customer_commission_group_member")[0].values[0][0]);
  assert.equal(afterConflictCount, beforeConflictCount, "批量成员安排任一客户冲突时必须整批回滚");
  assert.throws(() => tx(db, "desktop-commission-group-members-schedule", {
    operation: "assign", groupId: group.groupId, customerIds: [2],
    effectiveFrom: `${Number(nextMonth.slice(0, 4)) + (nextMonth.slice(5, 7) === "12" ? 1 : 0)}-${nextMonth.slice(5, 7) === "12" ? "01" : String(Number(nextMonth.slice(5, 7)) + 1).padStart(2, "0")}-01`,
    reason: "不得跳到更晚月份"
  }), (error) => error.code === "COMMISSION_EFFECTIVE_DATE_INVALID",
  "批量成员安排只能从紧接着的下一自然月首日生效");
  const groupDraft = tx(db, "desktop-commission-rule-save", rulePayload("重点客户月阶梯", {
    type: "monthly_tier",
    tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 5 }]
  }));
  tx(db, "desktop-commission-rule-activate", {
    versionId: groupDraft.versionId, effectiveFrom: nextMonth, reason: "下月启用"
  });
  tx(db, "desktop-commission-assignment-save", {
    versionId: groupDraft.versionId, scopeType: "group", groupId: group.groupId,
    effectiveFrom: nextMonth, reason: "重点组规则"
  });
  assert.equal(resolveActiveRuleForCustomer(db, {
    customerId: 1, currencyCode: "NGN", at: nextMonth
  }).versionId, groupDraft.versionId);

  const customerDraft = tx(db, "desktop-commission-rule-save", rulePayload("客户专属", {
    tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 8 }]
  }));
  tx(db, "desktop-commission-rule-activate", {
    versionId: customerDraft.versionId, effectiveFrom: today, reason: "客户专属启用"
  });
  tx(db, "desktop-commission-assignment-save", {
    versionId: customerDraft.versionId, scopeType: "customer", customerId: 1,
    effectiveFrom: today, reason: "客户专属分配"
  });
  assert.equal(resolveActiveRuleForCustomer(db, {
    customerId: 1, currencyCode: "NGN", at: nextMonth
  }).versionId, customerDraft.versionId);
  assert.throws(() => tx(db, "desktop-commission-assignment-save", {
    versionId: customerDraft.versionId, scopeType: "customer", customerId: 1,
    effectiveFrom: today, reason: "重复分配"
  }), (error) => error.code === "COMMISSION_ASSIGNMENT_CONFLICT");
  const futureCustomerDraft = tx(db, "desktop-commission-rule-save", rulePayload("客户下月专属", {
    tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 9 }]
  }));
  tx(db, "desktop-commission-rule-activate", {
    versionId: futureCustomerDraft.versionId, effectiveFrom: nextMonth, reason: "客户下月专属启用"
  });
  tx(db, "desktop-commission-assignment-save", {
    versionId: futureCustomerDraft.versionId, scopeType: "customer", customerId: 1,
    effectiveFrom: nextMonth, reason: "客户下月专属预约"
  });
  assert.equal(resolveActiveRuleForCustomer(db, {
    customerId: 1, currencyCode: "NGN", at: nextMonth
  }).versionId, futureCustomerDraft.versionId,
  "客户未来预约规则必须在生效日覆盖此前规则");

  db.run(`INSERT INTO customer_commission_ledger (
    event_key, customer_id, customer_name_snapshot, period, event_type, occurred_at,
    currency_code, base_amount, earned_amount, deferred_amount, status,
    source_type, source_id, actor, created_at, payload_json
  ) VALUES ('test-ledger-a', 1, '客户甲', '2026-07', 'earn', '2026-07-20T00:00:00Z',
    'NGN', 100000, 5000, 5000, 'posted', 'test', '1', 'admin', '2026-07-20T00:00:00Z', '{}'),
    ('test-ledger-b', 2, '客户乙', '2026-07', 'earn', '2026-07-20T00:00:00Z',
    'NGN', 200000, 6000, 6000, 'posted', 'test', '2', 'admin', '2026-07-20T00:00:00Z', '{}')`);
  db.run(`INSERT INTO customer_commission_ledger (
    event_key, customer_id, customer_name_snapshot, period, event_type, occurred_at,
    currency_code, base_amount, earned_amount, deferred_amount, status,
    source_type, source_id, actor, created_at, payload_json
  ) VALUES ('test-ledger-usd', 1, '客户甲', '2026-07', 'earn', '2026-07-21T00:00:00Z',
    'USD', 1000, 150, 150, 'posted', 'test', 'usd-1', 'admin', '2026-07-21T00:00:00Z', '{}')`);
  assert.equal(queryCustomerCommissionList(db, "commissionLedger", {
    page: 1, pageSize: 20, filters: { __scopeSalesReps: [] }
  }).total, 0);
  assert.equal(queryCustomerCommissionList(db, "commissionLedger", {
    page: 1, pageSize: 20, filters: { __scopeSalesReps: ["销售甲"] }
  }).total, 2);

  const currentPeriod = businessPeriod(new Date(), "Africa/Lagos");
  assert.throws(() => tx(db, "desktop-commission-period-generate", { period: currentPeriod }),
    (error) => error.code === "COMMISSION_PERIOD_NOT_ENDED");
  assert.throws(() => tx(db, "desktop-commission-period-review", { period: "2026-06", reason: "错误复核" }),
    (error) => error.code === "COMMISSION_PERIOD_STATUS_INVALID");

  assert.equal(tx(db, "desktop-commission-period-generate", { period: "2026-07" }).payableCount, 3);
  const generatedCounts = () => ({
    payables: db.exec("SELECT COUNT(*) FROM customer_commission_payable WHERE period = '2026-07'")[0].values[0][0],
    items: db.exec(`SELECT COUNT(*) FROM customer_commission_payable_item i
      JOIN customer_commission_payable p ON p.id = i.payable_id
      WHERE p.period = '2026-07'`)[0].values[0][0]
  });
  const firstGeneratedCounts = generatedCounts();
  assert.deepEqual(firstGeneratedCounts, { payables: 3, items: 3 });
  assert.equal(tx(db, "desktop-commission-period-generate", { period: "2026-07" }).payableCount, 3,
    "复核前的草稿应付必须允许安全重算");
  assert.deepEqual(generatedCounts(), firstGeneratedCounts,
    "草稿应付重算不得重复生成应付单或组成项");
  tx(db, "desktop-commission-period-review", { period: "2026-07", reason: "财务复核" });
  const reviewedCounts = generatedCounts();
  assert.throws(() => tx(db, "desktop-commission-period-generate", { period: "2026-07" }),
    (error) => error.code === "COMMISSION_PERIOD_CLOSED");
  assert.deepEqual(generatedCounts(), reviewedCounts,
    "复核后被拒绝的重算不得改变应付单或组成项");
  const payables = queryCustomerCommissionList(db, "commissionPayables", {
    page: 1, pageSize: 20, filters: { customerId: 1 }
  }).rows;
  assert.equal(payables.length, 2, "同一客户同一周期必须分别生成 NGN 和 USD 应付单");
  const payable = payables.find((row) => row.currencyCode === "NGN");
  const usdPayable = payables.find((row) => row.currencyCode === "USD");
  tx(db, "desktop-commission-payable-settle", {
    payableId: payable.id, settlementType: "wallet_credited", reason: "转入客户佣金账户"
  });
  tx(db, "desktop-commission-payable-settle", {
    payableId: usdPayable.id, settlementType: "wallet_credited", reason: "转入美元佣金账户"
  });
  assert.throws(() => tx(db, "desktop-commission-period-close", {
    period: "2026-07", reason: "仍有未结应付时错误关闭"
  }), (error) => error.code === "COMMISSION_PAYABLE_UNSETTLED");
  assert.equal(db.exec("SELECT status FROM customer_commission_period WHERE period = '2026-07'")[0].values[0][0], "reviewed",
    "关闭失败后周期必须保持已复核状态");
  const customerTwoPayable = queryCustomerCommissionList(db, "commissionPayables", {
    page: 1, pageSize: 20, filters: { customerId: 2 }
  }).rows[0];
  tx(db, "desktop-commission-payable-settle", {
    payableId: customerTwoPayable.id,
    settlementType: "offline_paid",
    paymentChannel: "external",
    externalPaymentReference: "EXT-TEST-001",
    reason: "外部线下支付"
  });
  assert.throws(() => tx(db, "desktop-commission-payable-settle", {
    payableId: payable.id, settlementType: "wallet_credited", reason: "重复结算"
  }), (error) => error.code === "COMMISSION_PAYABLE_STATUS_INVALID");
  const balance = db.exec("SELECT commission_balance FROM customer WHERE id = 1")[0].values[0][0];
  assert.equal(balance, 5000);
  const accountRows = queryCustomerCommissionList(db, "commissionAccounts", {
    page: 1, pageSize: 20, filters: { customerId: 1 }
  }).rows;
  assert.deepEqual(accountRows.map((row) => [row.currencyCode, row.availableBalance]), [
    ["NGN", 5000],
    ["USD", 150]
  ]);
  assert.equal(db.exec(`SELECT COUNT(*) FROM customer_commission_ledger
    WHERE event_type = 'settlement'`)[0].values[0][0], 3,
  "钱包充值、外部支付和资金账户支付都必须留下结算账本事件");
  assert.equal(db.exec(`SELECT offline_amount FROM customer_commission_ledger
    WHERE source_id = '${customerTwoPayable.id}'`)[0].values[0][0], 6000);
  tx(db, "desktop-commission-period-close", { period: "2026-07", reason: "全部完成" });

  assert.throws(() => tx(db, "desktop-commission-adjustment-save", {
    customerId: 1,
    currencyCode: "NGN",
    amount: -1000,
    period: "2026-08",
    reason: "越权调整",
    scopeSalesReps: ["销售乙"]
  }), (error) => error.code === "COMMISSION_DATA_SCOPE_FORBIDDEN");
  tx(db, "desktop-commission-adjustment-save", {
    customerId: 1,
    currencyCode: "NGN",
    amount: -6000,
    period: "2026-08",
    reason: "测试减佣"
  });
  const adjustedAccount = queryCustomerCommissionList(db, "commissionAccounts", {
    page: 1, pageSize: 20, filters: { customerId: 1, currencyCode: "NGN" }
  }).rows[0];
  assert.equal(adjustedAccount.availableBalance, 0);
  assert.equal(adjustedAccount.recoveryBalance, 1000);

  const merge = tx(db, "desktop-commission-customer-merge", {
    sourceCustomerId: 1,
    targetCustomerId: 2,
    mergeKey: "test-merge-1-to-2",
    reason: "重复客户合并"
  });
  assert.equal(merge.idempotent, false);
  assert.equal(tx(db, "desktop-commission-customer-merge", {
    sourceCustomerId: 1,
    targetCustomerId: 2,
    mergeKey: "test-merge-1-to-2",
    reason: "重复客户合并"
  }).idempotent, true);
  const mergedAccounts = queryCustomerCommissionList(db, "commissionAccounts", {
    page: 1, pageSize: 20, filters: {}
  }).rows;
  const sourceNgn = mergedAccounts.find((row) => row.customerId === 1 && row.currencyCode === "NGN");
  const targetNgn = mergedAccounts.find((row) => row.customerId === 2 && row.currencyCode === "NGN");
  const targetUsd = mergedAccounts.find((row) => row.customerId === 2 && row.currencyCode === "USD");
  assert.equal(sourceNgn, undefined, "客户合并后账户列表不得继续显示已失效的来源账户");
  assert.equal(targetNgn.recoveryBalance, 1000);
  assert.equal(targetUsd.availableBalance, 150);
  const canonicalSourceLookup = queryCustomerCommissionList(db, "commissionAccounts", {
    page: 1, pageSize: 20, filters: { customerId: 1, currencyCode: "NGN" }
  }).rows;
  assert.equal(canonicalSourceLookup.length, 1);
  assert.equal(canonicalSourceLookup[0].customerId, 2,
    "按已合并来源客户查询时必须解析到最终目标客户账户");
  assert.equal(resolveActiveRuleForCustomer(db, {
    customerId: 2, currencyCode: "NGN", at: today
  }).versionId, customerDraft.versionId,
  "客户合并必须从合并业务日期开始继承当前专属规则");
  assert.equal(resolveActiveRuleForCustomer(db, {
    customerId: 2, currencyCode: "NGN", at: nextMonth
  }).versionId, futureCustomerDraft.versionId,
  "客户合并必须迁移未来已预约的专属规则，不能只继承当前规则");
  const migratedFutureMember = db.exec(`SELECT group_id, effective_from, effective_to
    FROM customer_commission_group_member
    WHERE customer_id = 2 AND effective_from = '${nextMonth}'`)[0]?.values?.[0];
  assert.deepEqual(migratedFutureMember?.slice(0, 2), [group.groupId, nextMonth],
    "客户合并必须把未来已预约的分组关系迁移到目标客户");
  const sourceFutureAssignment = db.exec(`SELECT effective_from, effective_to
    FROM commission_rule_assignment
    WHERE scope_type = 'customer' AND customer_id = 1 AND effective_from = '${nextMonth}'`)[0]?.values?.[0];
  assert.deepEqual(sourceFutureAssignment, [nextMonth, nextMonth],
    "被合并客户的未来规则应保留审计记录但成为零长度失效区间");
  assert.throws(() => tx(db, "desktop-commission-assignment-save", {
    versionId: futureCustomerDraft.versionId, scopeType: "customer", customerId: 1,
    effectiveFrom: nextMonth, reason: "不得向已合并客户继续分配"
  }), (error) => error.code === "COMMISSION_CUSTOMER_MERGED");
  assert.throws(() => tx(db, "desktop-commission-group-member-save", {
    groupId: group.groupId, customerId: 1, effectiveFrom: nextMonth,
    reason: "不得向已合并客户继续安排分组"
  }), (error) => error.code === "COMMISSION_CUSTOMER_MERGED");

  const auditCount = db.exec("SELECT COUNT(*) FROM audit_log")[0].values[0][0];
  assert.ok(auditCount >= 10);
  db.close();
  console.log("CUSTOMER_COMMISSION_STORE_TEST_PASS");
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
