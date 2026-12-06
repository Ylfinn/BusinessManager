const HISTORY_SCOPE_KEYS = Object.freeze(["goodsPriceHistory", "stockHistory", "auditLog"]);
const GOODS_SCOPE_KEYS = Object.freeze(["goodsCategories", "goods", "dictionaries"]);
const SALES_CUSTOMER_SCOPE_KEYS = Object.freeze(["customers", "salesReps"]);

function text(value) {
  return String(value ?? "");
}

function mutationScope(arrays = [], groups = [], options = {}) {
  const scopedArrays = new Set([...arrays, ...HISTORY_SCOPE_KEYS]);
  const patchArrays = options.patchArrays
    ? new Set([...options.patchArrays, ...HISTORY_SCOPE_KEYS])
    : new Set(scopedArrays);
  return {
    arrays: scopedArrays,
    patchArrays,
    groups: new Set([...groups, "history_audit"]),
    orderNos: Array.isArray(options.orderNos) ? options.orderNos.map(text).filter(Boolean) : undefined
  };
}

function actionMutationScope(action, payload = {}) {
  const entity = text(payload?.entity).trim();
  const systemArrays = ["configs", "devices", "dictionaries"];
  const systemGroups = ["configs_devices", "dictionaries"];
  const commonGoodsArrays = [...GOODS_SCOPE_KEYS];
  const commonGoodsGroups = ["goods"];
  const orderArrays = [...SALES_CUSTOMER_SCOPE_KEYS, ...GOODS_SCOPE_KEYS, "orders", "returns", "financialAdjustments", ...HISTORY_SCOPE_KEYS];
  const orderGroups = ["sales_customers", "goods", "orders", "financial_adjustments"];
  const returnDeleteArrays = [...SALES_CUSTOMER_SCOPE_KEYS, ...GOODS_SCOPE_KEYS, "returns", ...HISTORY_SCOPE_KEYS];
  const returnDocumentArrays = [...returnDeleteArrays, "orders"];
  const sampleDocumentArrays = [...SALES_CUSTOMER_SCOPE_KEYS, ...GOODS_SCOPE_KEYS, "sampleRecords", ...HISTORY_SCOPE_KEYS];
  const inventoryDocumentArrays = [...GOODS_SCOPE_KEYS, "inventoryMoves", ...HISTORY_SCOPE_KEYS];
  const returnDocumentGroups = ["sales_customers", "goods", "returns"];
  const sampleDocumentGroups = ["sales_customers", "goods", "samples"];
  const inventoryDocumentGroups = ["goods", "inventory"];
  const returnAssociationConfirmsCustomerIdentity = action === "desktop-return-association-confirm"
    && (Array.isArray(payload?.confirmations) ? payload.confirmations : [payload])
      .some((row) => Number(row?.customerId || 0) > 0);
  const scopes = {
    "desktop-onboarding-start": mutationScope([
      "customers", "salesReps", "goodsCategories", "goods", "orders", "returns",
      "sampleRecords", "inventoryMoves", "financialAdjustments", "goodsPriceHistory",
      "stockHistory", "devices", "configs", "dictionaries", "auditLog"
    ], ["sales_customers", "goods", "orders", "returns", "samples", "inventory", "financial_adjustments", "configs_devices", "dictionaries"]),
    "desktop-onboarding-progress": mutationScope([], []),
    "desktop-onboarding-complete": mutationScope(["auditLog"], []),
    "desktop-onboarding-reset-tutorial": mutationScope(["auditLog"], []),
    "desktop-rate-setting": mutationScope([], []),
    "desktop-ai-reminder-settings": mutationScope([], []),
    "desktop-column-visibility": mutationScope([], []),
    "desktop-config-cache-sync": mutationScope(["configs", "devices"], ["configs_devices"]),
    "desktop-user-save": mutationScope(["users", "roles"], ["users"]),
    "desktop-user-reset-password": mutationScope(["users", "roles"], ["users"]),
    "desktop-user-change-password": mutationScope(["users", "roles"], ["users"]),
    "desktop-user-delete": mutationScope(["users", "roles"], ["users"]),
    "desktop-role-save": mutationScope(["users", "roles", "salesReps"], ["users", "roles"]),
    "desktop-role-delete": mutationScope(["users", "roles"], ["roles"]),
    "desktop-system-record-save": mutationScope(systemArrays, systemGroups),
    "desktop-system-record-delete": mutationScope(systemArrays, systemGroups),
    "desktop-dictionary-item-save": mutationScope(["dictionaries", "goods"], ["dictionaries"]),
    "desktop-dictionary-item-delete": mutationScope(["dictionaries", "goods"], ["dictionaries"]),
    "desktop-dictionary-item-move": mutationScope(["dictionaries"], ["dictionaries"]),
    "desktop-dictionary-color-supplement": mutationScope(["dictionaries"], ["dictionaries"]),
    "desktop-customer-save": mutationScope(SALES_CUSTOMER_SCOPE_KEYS, ["sales_customers"]),
    "desktop-customer-delete": mutationScope(SALES_CUSTOMER_SCOPE_KEYS, ["sales_customers"]),
    "desktop-sales-rep-save": mutationScope([...SALES_CUSTOMER_SCOPE_KEYS, "orders", "returns", "sampleRecords", "financialAdjustments", "roles"], ["sales_customers", "orders", "returns", "samples", "financial_adjustments", "roles"]),
    "desktop-sales-rep-delete": mutationScope(SALES_CUSTOMER_SCOPE_KEYS, ["sales_customers"]),
    "desktop-goods-save": mutationScope(commonGoodsArrays, commonGoodsGroups),
    "desktop-goods-delete": mutationScope(commonGoodsArrays, commonGoodsGroups),
    "desktop-goods-category-save": mutationScope(["goodsCategories", "goods"], ["goods"]),
    "desktop-goods-category-delete": mutationScope(["goodsCategories", "goods"], ["goods"]),
    "desktop-goods-category-move": mutationScope(["goodsCategories", "goods"], ["goods"]),
    "desktop-goods-batch-update": mutationScope(["goodsCategories", "goods"], ["goods"]),
    "desktop-goods-batch-add": mutationScope(["goodsCategories", "goods"], ["goods"]),
    "desktop-goods-import": mutationScope(["goodsCategories", "goods"], ["goods"]),
    "desktop-goods-category-apply": mutationScope(["goodsCategories", "goods"], ["goods"]),
    "desktop-goods-order-sync": mutationScope(GOODS_SCOPE_KEYS, ["goods"]),
    "desktop-order-save": mutationScope(orderArrays, orderGroups),
    "desktop-order-pricing-save": mutationScope(orderArrays, orderGroups),
    "desktop-order-delete": mutationScope(orderArrays, orderGroups),
    "desktop-order-restore": mutationScope(orderArrays, orderGroups),
    "desktop-order-void": mutationScope(orderArrays, orderGroups),
    "desktop-return-save": mutationScope(returnDocumentArrays, returnDocumentGroups, { patchArrays: ["customers", "goods", "returns"], orderNos: payload?.sourceOrderNo ? [payload.sourceOrderNo] : [] }),
    "desktop-return-association-confirm": returnAssociationConfirmsCustomerIdentity
      ? mutationScope([...SALES_CUSTOMER_SCOPE_KEYS, "orders", "returns"], ["sales_customers", "orders", "returns"], { patchArrays: ["orders", "returns"] })
      : mutationScope(returnDocumentArrays, returnDocumentGroups, { patchArrays: ["returns"] }),
    "desktop-commission-migration-identity-confirm": mutationScope([...SALES_CUSTOMER_SCOPE_KEYS], ["history_audit"]),
    "desktop-return-delete": mutationScope(returnDeleteArrays, returnDocumentGroups, { patchArrays: ["customers", "goods", "returns"] }),
    "desktop-sample-save": mutationScope(sampleDocumentArrays, sampleDocumentGroups, { patchArrays: ["goods", "sampleRecords"] }),
    "desktop-sample-delete": mutationScope(sampleDocumentArrays, sampleDocumentGroups, { patchArrays: ["goods", "sampleRecords"] }),
    "desktop-inventory-save": mutationScope(inventoryDocumentArrays, inventoryDocumentGroups, { patchArrays: ["goods", "inventoryMoves"] }),
    "desktop-inventory-submit": mutationScope(inventoryDocumentArrays, inventoryDocumentGroups, { patchArrays: ["goods", "inventoryMoves"] }),
    "desktop-inventory-delete": mutationScope(inventoryDocumentArrays, inventoryDocumentGroups, { patchArrays: ["goods", "inventoryMoves"] })
  };
  const scope = Object.hasOwn(scopes, action) ? scopes[action] : null;
  if (!scope) return null;
  if (["desktop-system-record-save", "desktop-system-record-delete"].includes(action)) {
    if (entity === "configs" || entity === "devices") return mutationScope(["configs", "devices"], ["configs_devices"]);
    if (entity === "dictionaries") return mutationScope(["dictionaries"], ["dictionaries"]);
  }
  return scope;
}

module.exports = { HISTORY_SCOPE_KEYS, actionMutationScope, mutationScope };
