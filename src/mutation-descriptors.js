function descriptor(permission, options = {}) {
  return {
    permission,
    permissionsAll: options.permissionsAll ? Object.freeze([...options.permissionsAll]) : null,
    execution: options.execution || "sql",
    response: options.deltaFamily ? "delta" : (options.response || "bootstrap"),
    deltaFamily: options.deltaFamily || "",
    onboardingAction: options.onboardingAction === true,
    onboardingSetupAllowed: options.onboardingSetupAllowed === true,
    permissionResolver: options.permissionResolver || ""
  };
}

const MUTATION_DESCRIPTORS = Object.freeze({
  "desktop-customer-funds-receive": descriptor(null, { permissionsAll: ["customerFundsReceive", "financeEntry"], execution: "customer-funds" }),
  "desktop-customer-funds-allocate": descriptor(null, { permissionsAll: ["customerFundsAllocate", "orderMoney"], execution: "customer-funds" }),
  "desktop-customer-funds-refund-draft": descriptor("customerFundsRefund", { execution: "customer-funds" }),
  "desktop-customer-funds-refund-reserve": descriptor("customerFundsRefund", { execution: "customer-funds" }),
  "desktop-customer-funds-refund-cancel": descriptor("customerFundsRefund", { execution: "customer-funds" }),
  "desktop-customer-funds-refund-pay": descriptor(null, { permissionsAll: ["customerFundsRefund", "financeEntry"], execution: "customer-funds" }),
  "desktop-customer-funds-opening": descriptor("customerFundsOpening", { execution: "customer-funds" }),
  "desktop-customer-funds-offset-recovery": descriptor("customerFundsRefund", { execution: "customer-funds" }),
  "desktop-customer-funds-receipt-reverse": descriptor(null,{permissionsAll:['customerFundsCorrect','financeEntry'],execution:'customer-funds'}),
  "desktop-customer-funds-refund-reverse": descriptor(null,{permissionsAll:['customerFundsCorrect','customerFundsRefund','financeEntry'],execution:'customer-funds'}),
  "desktop-history-repair-preview": descriptor("dataManage", { execution: "history-repair" }),
  "desktop-history-repair-confirm": descriptor("dataManage", { execution: "history-repair" }),
  "desktop-history-repair-batch-preview": descriptor("dataManage", { execution: "history-repair" }),
  "desktop-history-repair-batch-confirm": descriptor("dataManage", { execution: "history-repair" }),
  "mobile-order": descriptor(null, { execution: "mobile", deltaFamily: "order" }),
  "mobile-order-delete": descriptor(null, { execution: "mobile", deltaFamily: "order" }),
  "order-payment": descriptor("orderMoney", { execution: "special", deltaFamily: "order" }),
  "desktop-order-create": descriptor("createOrder", { execution: "special", deltaFamily: "order" }),
  "desktop-order-save": descriptor("orderMoney", { execution: "special", deltaFamily: "order" }),
  "desktop-order-pricing-save": descriptor('orderMoney', { execution: 'order-pricing', deltaFamily: 'order' }),
  "desktop-order-delete": descriptor("orderMoney", { execution: "special", deltaFamily: "order" }),
  "desktop-order-restore": descriptor(null, { permissionsAll: ["orderManage", "orderMoney"], execution: "special", deltaFamily: "order" }),
  "desktop-order-void": descriptor("orderManage", { execution: "deprecated", deltaFamily: "order" }),

  "desktop-customer-save": descriptor("customerManage"),
  "desktop-customer-delete": descriptor("customerManage"),
  "desktop-sales-rep-save": descriptor("salesRepManage", { deltaFamily: "sales-rep" }),
  "desktop-sales-rep-delete": descriptor("salesRepManage"),

  "desktop-goods-save": descriptor(["goodsManage", "goodsMaintain"], { deltaFamily: "goods" }),
  "desktop-goods-delete": descriptor(["goodsManage", "goodsMaintain"], { deltaFamily: "goods" }),
  "desktop-goods-category-save": descriptor("goodsType"),
  "desktop-goods-category-delete": descriptor("goodsType"),
  "desktop-goods-category-move": descriptor("goodsType"),
  "desktop-goods-batch-update": descriptor("goodsMaintain", { deltaFamily: "goods" }),
  "desktop-goods-batch-add": descriptor("goodsManage", { deltaFamily: "goods" }),
  "desktop-goods-import": descriptor("goodsManage", { deltaFamily: "goods" }),
  "desktop-goods-category-apply": descriptor(["goodsType", "goodsMaintain"], { deltaFamily: "goods" }),
  "desktop-goods-order-sync": descriptor(["goodsManage", "goodsMaintain", "goodsType"], { deltaFamily: "goods" }),

  "desktop-commission-rule-save": descriptor("commissionRuleManage", { execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-rule-draft-delete": descriptor("commissionRuleManage", { execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-rule-activate": descriptor("commissionRuleManage", { execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-rule-publish": descriptor("commissionRuleManage", { execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-rule-retire": descriptor("commissionRuleManage", { execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-rule-archive": descriptor("commissionRuleManage", { execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-rule-restore": descriptor("commissionRuleManage", { execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-group-save": descriptor("commissionRuleManage", { execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-group-member-save": descriptor("commissionRuleManage", { execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-group-members-schedule": descriptor("commissionRuleManage", { execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-assignment-save": descriptor("commissionRuleManage", { execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-assignment-end": descriptor("commissionRuleManage", { execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-period-generate": descriptor("commissionPeriodReview", { execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-period-review": descriptor("commissionPeriodReview", { execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-payable-settle": descriptor("commissionPayableSettle", { execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-payment-reverse": descriptor(null, { permissionsAll: ["commissionPayableSettle", "financeEntry"], execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-adjustment-save": descriptor("commissionAdjustmentManage", { execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-customer-merge": descriptor(null, { permissionsAll: ["customerManage", "commissionAdjustmentManage"], execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-period-close": descriptor("commissionPeriodReview", { execution: "commission", deltaFamily: "commission" }),
  "desktop-commission-preset-apply": descriptor("commissionRuleManage", { execution: "commission", deltaFamily: "commission", onboardingSetupAllowed: true }),
  "desktop-commission-setup-confirm": descriptor("commissionRuleManage", { execution: "commission", deltaFamily: "commission", onboardingSetupAllowed: true }),
  "desktop-commission-setup-revise": descriptor("commissionRuleManage", { execution: "commission", deltaFamily: "commission" }),
  "desktop-rate-setting": descriptor("financialRules"),
  "desktop-ai-reminder-settings": descriptor("aiConfig"),
  "desktop-config-cache-sync": descriptor("configManage"),
  "desktop-column-visibility": descriptor(null, { permissionResolver: "column-visibility" }),
  "desktop-user-save": descriptor("userManage"),
  "desktop-user-reset-password": descriptor("userManage"),
  "desktop-user-change-password": descriptor(null, { permissionResolver: "password-change" }),
  "desktop-user-delete": descriptor("userManage"),
  "desktop-role-save": descriptor("roleManage"),
  "desktop-role-delete": descriptor("roleManage"),
  "desktop-system-record-save": descriptor(null, { permissionResolver: "system-record", onboardingSetupAllowed: true }),
  "desktop-system-record-delete": descriptor(null, { permissionResolver: "system-record" }),
  "desktop-dictionary-item-save": descriptor("dictManage"),
  "desktop-dictionary-item-delete": descriptor("dictManage"),
  "desktop-dictionary-item-move": descriptor("dictManage"),
  "desktop-dictionary-color-supplement": descriptor("dictManage"),

  "desktop-finance-account-save": descriptor("financeAccountManage", { execution: "finance", deltaFamily: "finance" }),
  "desktop-finance-account-archive": descriptor("financeAccountManage", { execution: "finance", deltaFamily: "finance" }),
  "desktop-finance-account-restore": descriptor("financeAccountManage", { execution: "finance", deltaFamily: "finance" }),
  "desktop-finance-category-save": descriptor("financeCategoryManage", { execution: "finance", deltaFamily: "finance" }),
  "desktop-finance-category-delete": descriptor("financeCategoryManage", { execution: "finance", deltaFamily: "finance" }),
  "desktop-finance-category-set-status": descriptor("financeCategoryManage", { execution: "finance", deltaFamily: "finance" }),
  "desktop-finance-category-remove": descriptor("financeCategoryManage", { execution: "finance", deltaFamily: "finance" }),
  "desktop-finance-transaction-post": descriptor("financeEntry", { execution: "finance", deltaFamily: "finance" }),
  "desktop-finance-transaction-reverse": descriptor(["financeEntry", "financeReconcile", "financePeriodClose"], { execution: "finance", deltaFamily: "finance" }),
  "desktop-finance-transfer-post": descriptor("financeEntry", { execution: "finance", deltaFamily: "finance" }),
  "desktop-finance-reconcile": descriptor("financeReconcile", { execution: "finance", deltaFamily: "finance" }),
  "desktop-finance-link-toggle": descriptor("financeAccountManage", { execution: "finance", deltaFamily: "finance" }),
  "desktop-finance-opening-adjustment-post": descriptor("financePeriodClose", { execution: "finance", deltaFamily: "finance" }),
  "desktop-finance-period-close-month": descriptor("financePeriodClose", { execution: "finance", deltaFamily: "finance" }),
  "desktop-finance-period-reopen-month": descriptor("financePeriodClose", { execution: "finance", deltaFamily: "finance" }),
  "desktop-finance-period-close-year": descriptor("financePeriodClose", { execution: "finance", deltaFamily: "finance" }),
  "desktop-finance-period-reopen-year": descriptor("financePeriodClose", { execution: "finance", deltaFamily: "finance" }),

  "desktop-return-save": descriptor("returnService", { deltaFamily: "return" }),
  "desktop-return-association-confirm": descriptor("returnService", { deltaFamily: "return" }),
  "desktop-commission-migration-identity-confirm": descriptor("commissionRuleManage", { deltaFamily: "commission" }),
  "desktop-return-delete": descriptor("returnService", { deltaFamily: "return" }),
  "desktop-sample-save": descriptor("sampleRegister", { deltaFamily: "sample" }),
  "desktop-sample-delete": descriptor("sampleRegister", { deltaFamily: "sample" }),
  "desktop-inventory-save": descriptor("inventoryMaintain", { deltaFamily: "inventory" }),
  "desktop-inventory-submit": descriptor("inventoryMaintain", { deltaFamily: "inventory" }),
  "desktop-inventory-delete": descriptor("inventoryMaintain", { deltaFamily: "inventory" }),

  "desktop-onboarding-start": descriptor("dataManage", { onboardingAction: true, onboardingSetupAllowed: true }),
  "desktop-onboarding-progress": descriptor("dataManage", { onboardingAction: true, onboardingSetupAllowed: true }),
  "desktop-onboarding-complete": descriptor("dataManage", { onboardingAction: true, onboardingSetupAllowed: true }),
  "desktop-onboarding-reset-tutorial": descriptor("dataManage", { onboardingAction: true, onboardingSetupAllowed: true }),
  "refresh-relational-cache": descriptor("dataManage", { execution: "special" }),
  "rebuild-period-summaries": descriptor("dataManage", { execution: "special" }),
  "check-period-summaries": descriptor("dataManage", { execution: "special" })
});

for (const [action, value] of Object.entries(MUTATION_DESCRIPTORS)) {
  if (value.response === "delta" && !value.deltaFamily) {
    throw new Error(`Delta mutation descriptor is missing a family: ${action}`);
  }
  if (!value.permission && !value.permissionsAll?.length && !value.permissionResolver && value.execution !== "mobile") {
    throw new Error(`Desktop mutation descriptor is missing a permission: ${action}`);
  }
  if (Array.isArray(value.permission)) Object.freeze(value.permission);
  Object.freeze(value);
}

function mutationDescriptor(action) {
  const key = String(action || "").trim();
  return Object.hasOwn(MUTATION_DESCRIPTORS, key) ? MUTATION_DESCRIPTORS[key] : null;
}

module.exports = { MUTATION_DESCRIPTORS, mutationDescriptor };
