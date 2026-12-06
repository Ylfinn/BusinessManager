const assert = require("assert/strict");
const fs = require("fs");
const path = require("path");
const Module = require("module");
const { uniqueTestDir, removeDir } = require("./test-paths");

const testRoot = uniqueTestDir("tmp-sales-salary-test");
removeDir(testRoot);
fs.mkdirSync(testRoot, { recursive: true });
process.env.APPDATA = testRoot;
process.env.BUSINESS_MANAGER_USER_DATA = testRoot;
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = "1";

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") {
    return { app: { getPath: () => testRoot } };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const seed = require("../src/shared/seed-data");
const { salesSalaryPeriodForData } = require("../src/shared/mobile-order");
const {
  loadState,
  saveState,
  mutateActionInDatabase,
  queryDatabaseStats,
  relationalTableCounts
} = require("../src/store");

function previousPeriod(period) {
  const [year, month] = period.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 2, 1));
  return date.toISOString().slice(0, 7);
}

function baseFixture() {
  const data = structuredClone(seed);
  data.salesReps = [];
  data.customers = [];
  data.goodsCategories = [];
  data.goods = [];
  data.orders = [];
  data.returns = [];
  data.sampleRecords = [];
  data.inventoryMoves = [];
  data.goodsPriceHistory = [];
  data.stockHistory = [];
  data.auditLog = [];
  data.financialAdjustments = [];
  data.configs = [
    { id: 1, code: "currency_code", name: "货币代码", value: "NGN", type: "display", isSystem: true },
    { id: 2, code: "currency_symbol", name: "货币符号", value: "₦", type: "display", isSystem: true },
    { id: 3, code: "island_clock_timezones", name: "时间显示", value: JSON.stringify([{ label: "尼日利亚", timeZone: "Africa/Lagos" }]), type: "display", isSystem: true }
  ];
  return data;
}

async function salaryRow(period) {
  const result = await queryDatabaseStats({
    module: "salesRepStats",
    filters: { period },
    page: 1,
    pageSize: 20
  });
  return { result, row: result.rows.find((item) => item.name === "Salary Rep" || item.name === "Salary Rep Renamed") };
}

(async () => {
  try {
    const data = baseFixture();
    await saveState(data);
    const period = salesSalaryPeriodForData(data);
    const priorPeriod = previousPeriod(period);

    const created = await mutateActionInDatabase("desktop-sales-rep-save", {
      name: "Salary Rep",
      phone: "10001",
      commissionRate: 1,
      baseSalary: 500000,
      mobileEnabled: true,
      actor: "salary_test"
    });
    assert.equal(created.row.baseSalary, 500000);
    assert.equal(created.row.salaryHistory.length, 1);
    assert.equal(created.row.salaryHistory[0].effectivePeriod, period);

    let stats = await salaryRow(period);
    assert(stats.row, "A representative with salary but no sales must remain in monthly statistics.");
    assert.equal(stats.row.baseSalary, 500000);
    assert.equal(stats.row.commissionAmount, 0);
    assert.equal(stats.row.totalSalary, 500000);
    assert.equal(stats.result.summary.baseSalary, 500000);
    assert.equal(stats.result.summary.totalSalary, 500000);

    const updated = await mutateActionInDatabase("desktop-sales-rep-save", {
      id: created.row.id,
      name: "Salary Rep",
      phone: "10002",
      commissionRate: 1,
      baseSalary: 600000,
      mobileEnabled: true,
      actor: "salary_test"
    });
    assert.equal(updated.row.salaryHistory.length, 1, "A same-month salary edit must replace the monthly history row.");
    assert.equal(updated.row.salaryHistory[0].baseSalary, 600000);

    const legacyPayload = await mutateActionInDatabase("desktop-sales-rep-save", {
      id: created.row.id,
      name: "Salary Rep",
      phone: "10003",
      commissionRate: 1,
      mobileEnabled: true,
      actor: "salary_test"
    });
    assert.equal(legacyPayload.row.baseSalary, 600000, "An old save payload without baseSalary must preserve the existing salary.");

    await assert.rejects(() => mutateActionInDatabase("desktop-sales-rep-save", {
      id: created.row.id,
      name: "Salary Rep",
      commissionRate: 1,
      baseSalary: -100,
      mobileEnabled: true,
      actor: "salary_test"
    }), /基础工资/);
    await assert.rejects(() => mutateActionInDatabase("desktop-sales-rep-save", {
      id: created.row.id,
      name: "Salary Rep",
      commissionRate: 1,
      baseSalary: 500001,
      mobileEnabled: true,
      actor: "salary_test"
    }), /整数步长/);

    const state = await loadState();
    const rep = state.salesReps.find((item) => Number(item.id) === Number(created.row.id));
    rep.baseSalary = 600000;
    rep.salaryHistory = [
      { effectivePeriod: priorPeriod, baseSalary: 500000, changedAt: `${priorPeriod}-01T00:00:00.000Z`, changedBy: "salary_test" },
      { effectivePeriod: period, baseSalary: 600000, changedAt: `${period}-01T00:00:00.000Z`, changedBy: "salary_test" }
    ];
    state.customers = [{ id: 1, name: "Salary Customer", phone: "", address: "", salesRep: "Salary Rep", returnBalance: 0, commissionBalance: 0 }];
    state.orders = [{
      id: 1,
      orderNo: `SALARY-${period.replace("-", "")}-001`,
      date: `${period}-15 10:00:00`,
      accountingDate: `${period}-15`,
      customer: "Salary Customer",
      salesRep: "Salary Rep",
      quantity: 1,
      orderAmount: 100000,
      payableAmount: 100000,
      paidAmount: 100000,
      arrearsAmount: 0,
      status: "已结清",
      items: [],
      paymentRecords: [{
        id: 1,
        time: `${period}-15 10:00:00`,
        amount: 100000,
        cashAmount: 100000,
        commissionDeduction: 0,
        returnDeduction: 0,
        remaining: 0,
        recordedAction: true,
        salesCommissionRate: 1
      }]
    }];
    state.returns = [];
    await saveState(state);

    stats = await salaryRow(period);
    assert.equal(stats.row.baseSalary, 600000);
    assert.equal(stats.row.commissionAmount, 100000);
    assert.equal(stats.row.totalSalary, 700000);

    let historical = await salaryRow(priorPeriod);
    assert.equal(historical.row.baseSalary, 500000);
    assert.equal(historical.row.totalSalary, 500000, "A current-month salary edit must not rewrite prior months.");

    state.returns = [{
      id: 1,
      returnNo: `SALARY-RETURN-${period.replace("-", "")}-001`,
      date: `${period}-20 10:00:00`,
      returnDate: `${period}-20 10:00:00`,
      customer: "Salary Customer",
      salesRep: "Salary Rep",
      quantity: 1,
      deductionAmount: 200000,
      salesCommissionRate: 1,
      items: []
    }];
    await saveState(state);
    stats = await salaryRow(period);
    assert.equal(stats.row.commissionAmount, 100000);
    assert.equal(stats.row.totalSalary, 700000, "An unlinked return without original earned rights cannot reverse sales commission.");
    const priorSale = structuredClone(state.orders[0]);
    Object.assign(priorSale, { id: 2, orderNo: 'SALARY-PRIOR-EARNED', date: `${priorPeriod}-15 10:00:00`, accountingDate: `${priorPeriod}-15`,
      orderAmount: 200000, payableAmount: 200000, paidAmount: 200000 });
    priorSale.paymentRecords = [{ ...priorSale.paymentRecords[0], id: 2, time: `${priorPeriod}-15 10:00:00`, amount: 200000, cashAmount: 200000 }];
    state.orders.push(priorSale);
    Object.assign(state.returns[0], { sourceOrderNo: priorSale.orderNo, salesCommissionSettlement: {
      baseAmount: 200000, raw: { numerator: '200000', denominator: '1' }
    } });
    await saveState(state);
    stats = await salaryRow(period);
    assert.equal(stats.row.commissionAmount, -100000, 'An evidenced prior-period earned reversal may produce a negative current-month commission.');
    assert.equal(stats.row.totalSalary, 500000);
    state.orders.pop();
    state.returns[0].sourceOrderNo = '';
    delete state.returns[0].salesCommissionSettlement;
    await saveState(state);

    const renamed = await mutateActionInDatabase("desktop-sales-rep-save", {
      id: created.row.id,
      name: "Salary Rep Renamed",
      phone: "10003",
      commissionRate: 1,
      mobileEnabled: true,
      actor: "salary_test"
    });
    assert.equal(renamed.row.id, created.row.id);
    assert.equal(renamed.row.salaryHistory.length, 2);
    historical = await salaryRow(priorPeriod);
    assert.equal(historical.row.name, "Salary Rep Renamed");
    assert.equal(historical.row.baseSalary, 500000, "Renaming must preserve salary history through the stable representative ID.");

    const restored = await loadState();
    const restoredRep = restored.salesReps.find((item) => Number(item.id) === Number(created.row.id));
    assert.equal(restoredRep.baseSalary, 600000);
    assert.equal(restoredRep.salaryHistory.length, 2, "Compatibility JSON state must preserve salary history.");
    const counts = await relationalTableCounts();
    assert.equal(counts.schemaVersion, 17);
    assert.equal(counts.sales_rep_salary_history, 2);

    console.log("SALES_SALARY_TEST_PASS");
  } finally {
    removeDir(testRoot);
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
